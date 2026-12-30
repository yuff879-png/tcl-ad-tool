'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('../src/engine');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/config');
const { config, address, FakeChain } = require('./fixtures');

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-engine-fault-'));
  const c = config({ maxPerRun: 0, unfinishedPolicy: 'resend', ...overrides });
  const store = new Store(dir), chain = new FakeChain(c);
  const engine = new Engine(store, () => c, () => chain, { executionWaitMs: 0, retryDelayMs: 0 });
  const events = [], faults = [];
  engine.onFault = (error, phase) => faults.push({ error, phase });
  engine.onRunState = (running, detail) => events.push([running, detail?.manualBatch]);
  t.after(async () => {
    store.db.exec('PRAGMA query_only=OFF');
    await engine.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cursor = 'cursor:' + fingerprint(c, 'live');
  function offer(n = 3) {
    store.offer('live', { to: address(n), txid: n.toString(16).padStart(64, '0'), asset: 'TRX', amount: '150' }, c, 6);
    return store.next('live');
  }
  return { c, engine, store, chain, cursor, events, faults, offer };
}
const crash = { crashResume: true };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a read-only database in the failure handler does not reject the run or hide the original error', async t => {
  const { engine, store, c, chain, events, faults } = fixture(t);
  const primary = new Error('scan fault ' + c.privateKey);
  engine.scanLoop = async () => {
    store.db.exec('PRAGMA query_only=ON');
    throw primary;
  };
  engine.onFault = (error, phase) => {
    faults.push({ error, phase });
    if (phase === 'cleanup') throw new Error('diagnostic disk full');
    return Promise.reject(new Error('async diagnostics unavailable'));
  };
  await engine.start('live');
  await engine.loopPromise;
  await tick();
  assert.equal(engine.state, 'fault');
  assert.equal(engine.failure, primary);
  assert.match(engine.lastError, /scan fault/);
  assert.ok(!engine.lastError.includes(c.privateKey));
  assert.deepEqual([engine.busy, engine.running, chain.signed, chain.broadcasts], [false, false, 0, 0]);
  assert.deepEqual(events, [[true, false], [false, undefined]]);
  assert.deepEqual(faults.map(f => f.phase), ['scan', 'cleanup', 'log']);
  assert.equal(faults[0].error, primary);
  assert.equal(faults[1].error.code, 'ERR_SQLITE_ERROR');
  await engine.close();
  assert.equal(engine.failure, primary);
});

test('failed scan commit stops at the committed cursor and does not consume the next block', async t => {
  const { engine, chain, store, cursor, faults } = fixture(t);
  const block = chain.block.bind(chain);
  chain.block = async h => { store.db.exec('PRAGMA query_only=ON'); return block(h); };
  await engine.start('live');
  await engine.loopPromise;
  assert.equal(engine.state, 'fault');
  assert.equal(store.getMeta(cursor), 10);
  assert.equal(store.records().items.length, 0);
  assert.deepEqual([chain.signed, chain.broadcasts], [0, 0]);
  assert.equal(faults[0].phase, 'scan');
  assert.equal(faults[0].error.code, 'ERR_SQLITE_ERROR');
});

test('scanner fault waits for a real in-flight fake broadcast, then closes without a second send', async t => {
  const { engine, store, chain, events, offer } = fixture(t);
  const first = offer(); offer(4);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const broadcast = chain.broadcast.bind(chain);
  chain.broadcast = async signed => {
    entered.resolve(); await release.promise;
    return broadcast(signed);
  };
  const original = new Error('scan unavailable');
  engine.scanLoop = async () => { await entered.promise; throw original; };
  await engine.start('live');
  await entered.promise;
  await tick();
  assert.equal(engine.running, false);
  assert.equal(engine.state, 'stopping');
  assert.equal(engine.busy, true);
  assert.equal(engine.activeDeliveryId, first.id);
  assert.deepEqual(events, [[true, false], [false, undefined]]);
  await assert.rejects(engine.start('live'), /停止中/);
  release.resolve();
  await engine.loopPromise;
  assert.equal(engine.failure, original);
  assert.equal(engine.state, 'fault');
  assert.equal(engine.busy, false);
  assert.equal(store.get(first.id).status, 'confirmed');
  assert.equal(store.queued('live', engine.config).length, 1);
  assert.deepEqual([chain.signed, chain.broadcasts], [1, 1]);
});

test('loss of SQLite write access after broadcast leaves the original signature for receipt checks', async t => {
  const { engine, store, chain, offer, faults } = fixture(t);
  const first = offer();
  engine.scanLoop = async () => {};
  const broadcast = chain.broadcast.bind(chain);
  chain.broadcast = async signed => {
    const accepted = await broadcast(signed);
    store.db.exec('PRAGMA query_only=ON');
    return accepted;
  };
  await engine.start('live');
  await engine.loopPromise;
  assert.equal(engine.state, 'fault');
  assert.equal(faults[0].phase, 'send');
  assert.equal(faults[0].error.code, 'ERR_SQLITE_ERROR');
  assert.equal(store.get(first.id).status, 'prepared');
  assert.equal(store.deliveryAttempts(first.id).length, 1);
  assert.deepEqual([chain.signed, chain.broadcasts], [1, 1]);
  store.db.exec('PRAGMA query_only=OFF');
  await engine.reconcile();
  assert.equal(store.get(first.id).status, 'confirmed');
  assert.deepEqual([chain.signed, chain.broadcasts], [1, 1]);
});

test('manual stop still wakes all workers and retries a failed batch pause before the next start', async t => {
  const { engine, store, events, chain } = fixture(t);
  engine.scanLoop = engine.sendLoop = async () => engine.wait(null);
  await engine.start('live');
  store.db.exec('PRAGMA query_only=ON');
  await engine.stopAndWait();
  assert.equal(engine.running, false);
  assert.equal(engine.waiters.size, 0);
  assert.equal(engine.state, 'fault');
  assert.deepEqual(events, [[true, false], [false, undefined]]);
  store.db.exec('PRAGMA query_only=OFF');
  const hold = t.mock.method(engine.manualBatches, 'holdUnsent');
  await engine.start('live');
  assert.equal(hold.mock.callCount(), 1);
  await engine.stopAndWait();
  assert.equal(engine.state, 'stopped');
  assert.deepEqual([chain.signed, chain.broadcasts], [0, 0]);
});

test('storage failures during energy fault cleanup disarm the energy restart', async t => {
  const { engine, store, chain } = fixture(t, { autoResumeEnergy: true });
  const primary = Object.assign(new Error('low energy'), { code: 'INSUFFICIENT_ENERGY' });
  engine.sendLoop = async () => { store.db.exec('PRAGMA query_only=ON'); throw primary; };
  await engine.start('live');
  await engine.loopPromise;
  assert.equal(engine.failure, primary);
  assert.equal(engine.state, 'fault');
  assert.equal(engine.energyRecovery, null);
  assert.equal(chain.broadcasts, 0);
});

test('starting with read-only storage never publishes a running state', async t => {
  const { engine, store, chain, events, faults } = fixture(t);
  store.db.exec('PRAGMA query_only=ON');
  await assert.rejects(engine.start('live'), { code: 'ERR_SQLITE_ERROR' });
  assert.equal(engine.state, 'fault');
  assert.deepEqual([engine.busy, engine.running, chain.broadcasts], [false, false, 0]);
  assert.equal(faults[0].phase, 'start');
  assert.deepEqual(events, []);
});

test('a synchronous timer failure and a failed SQLite log are contained', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { engine, store, faults } = fixture(t);
  engine.startBackgroundConfirmation();
  const err = new Error('confirmation stopped');
  engine.confirmExecuted = () => { throw err; };
  store.db.exec('PRAGMA query_only=ON');
  t.mock.timers.tick(5000); await tick();
  assert.equal(engine.state, 'fault');
  assert.equal(engine.failure, err);
  assert.deepEqual(faults.map(f => f.phase), ['confirm', 'cleanup', 'log']);
});

test('crash continuation requires the original cursor and preserves unsigned jobs despite latest/skip settings', async t => {
  const { engine, chain, store, offer, cursor, events, c } = fixture(t, { restartScanMode: 'latest', unfinishedPolicy: 'skip' });
  const row = offer();
  store.setMeta(cursor, 7);
  engine.scanLoop = engine.sendLoop = async () => engine.wait(null);
  const preflight = t.mock.method(chain, 'preflight');
  await engine.start('live', { stale: true }, null, crash);
  assert.equal(preflight.mock.callCount(), 1);
  assert.equal(engine.height, 7);
  assert.equal(store.getMeta(cursor), 7);
  assert.equal(store.get(row.id).status, 'queued');
  assert.deepEqual([c.restartScanMode, c.unfinishedPolicy], ['latest', 'skip']);
  assert.deepEqual(events, [[true, false]]);
  await engine.stopAndWait();
  assert.deepEqual(events, [[true, false], [false, undefined]]);
});

test('crash continuation rejects invalid cursors, excessive backlog, capped runs, locked wallets and manual batches', async t => {
  const { engine, store, cursor, c, chain } = fixture(t, { maxCatchUpBlocks: 2 });
  for (const bad of [null, -1, '9']) {
    store.setMeta(cursor, bad);
    await assert.rejects(engine.start('live', undefined, null, crash), /扫描断点/);
  }
  store.setMeta(cursor, 3);
  await assert.rejects(engine.start('live', undefined, null, crash), /补扫上限/);
  await assert.rejects(engine.start('live', undefined, null, { ...crash, beforeRun() {} }), /手动批次/);
  c.maxPerRun = 2;
  await assert.rejects(engine.start('live', undefined, null, crash), /上限/);
  const pool = fixture(t, { assetType: 'TRC10', tokenId: '1000016' });
  await assert.rejects(pool.engine.start('live', undefined, null, crash), /钱包池未解锁/);
  assert.equal(store.getMeta(cursor), 3);
  assert.deepEqual([chain.signed, chain.broadcasts], [0, 0]);
});

test('a pending transaction or platform order blocks continuation even when it appears during preflight', async t => {
  const { engine, chain, store, cursor, events, offer } = fixture(t);
  store.setMeta(cursor, 8);
  const row = offer();
  chain.head = async () => {
    store.prepareAttempt(row, await chain.buildAndSign(row, 18));
    return 10;
  };
  await assert.rejects(engine.start('live', undefined, null, crash), /待确认交易/);
  assert.equal(store.get(row.id).status, 'prepared');
  assert.equal(store.getMeta(cursor), 8);
  assert.equal(chain.broadcasts, 0);
  chain.head = async () => 11;
  await engine.reconcile();
  assert.equal(store.pending().length, 0);
  t.mock.method(store, 'unresolvedEnergyOrders', () => [{ delivery_id: row.id }]);
  await assert.rejects(engine.start('live', undefined, null, crash), /待确认交易/);
  assert.equal(store.getMeta(cursor), 8);
  assert.equal(chain.broadcasts, 0);
  assert.deepEqual(events, []);
});

test('run, manual batch, streak and automatic run limit notifications follow state changes', async t => {
  const { engine, events } = fixture(t, { maxPerRun: 1 });
  const streaks = [];
  engine.onStreak = n => streaks.push(n);
  engine.scanLoop = async () => engine.wait(null);
  engine.sendNext = async () => {
    engine.noteOutcome({ id: 'a' }, false);
    engine.noteOutcome({ id: 'a' }, false);
    engine.noteOutcome({ id: 'b' }, true);
    return true;
  };
  await engine.start('live', undefined, null, { beforeRun() {} });
  await engine.loopPromise;
  assert.deepEqual(events, [[true, true], [false, undefined]]);
  assert.deepEqual(streaks, [1, 0]);
  assert.equal(engine.state, 'stopped');
});

test('crash continuation pauses any newly queued manual row before the first sender iteration', async t => {
  const { engine, store, cursor, offer, chain } = fixture(t);
  const manual = offer();
  store.setMeta(cursor, 8);
  store.db.exec(`INSERT INTO manual_batches(id,confirmation_hash,mode,asset_type,token,amount,rpc,total,summary_json,created_at)
    SELECT 'batch', 'hash', mode,asset_type,token,amount,rpc,1,'{}',created_at FROM deliveries;
    UPDATE deliveries SET source_kind='manual',manual_batch_id='batch'`);
  assert.equal(store.next('live').id, manual.id);
  engine.scanLoop = async () => engine.wait(null);
  await engine.start('live', undefined, null, crash);
  assert.equal(store.next('live'), undefined);
  assert.equal(store.get(manual.id).status, 'queued');
  await engine.stopAndWait();
  assert.equal(chain.signed, 0);
});

test('cancelling recovery during a receipt lookup skips subsequent transactions', async t => {
  const { engine, store, chain, offer } = fixture(t);
  for (const n of [3, 4]) {
    const row = offer(n);
    store.prepareAttempt(row, await chain.buildAndSign(row, 18));
  }
  let calls = 0;
  chain.receipt = async () => { calls++; return {}; };
  await assert.rejects(engine.reconcile({ assertCurrent() { if (calls) throw new Error('cancelled'); } }), /cancelled/);
  assert.deepEqual([calls, engine.busy, engine.reconciling], [1, false, false]);
  assert.equal(store.pending().length, 2);
  assert.equal(chain.broadcasts, 0);
});

test('cancelling recovery during a platform lookup skips subsequent orders', async t => {
  const { engine, c, store, chain } = fixture(t);
  let calls = 0;
  engine.energyPolicy = { linked: () => true, client: () => ({
    byIntent: async () => { calls++; throw new Error('unavailable'); },
  }) };
  t.mock.method(store, 'unresolvedEnergyOrders', () => [1, 2].map(n => ({
    platform_origin: c.platformUrl, device_id: c.platformDeviceId, delivery_id: String(n), intent_id: String(n),
  })));
  await assert.rejects(engine.reconcile({ assertCurrent() { if (calls) throw new Error('cancelled'); } }), /cancelled/);
  assert.deepEqual([calls, engine.busy, engine.reconciling], [1, false, false]);
  assert.deepEqual([chain.signed, chain.broadcasts], [0, 0]);
});
