'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Engine } = require('../src/engine');
const { Store } = require('../src/store');
const { effectiveConfig, fingerprint, normalize, walletAddress } = require('../src/config');
const { config, address, FakeChain, usdtBlock } = require('./fixtures');

const cursor = (c, mode) => 'cursor:' + fingerprint(effectiveConfig(c), mode);
async function until(ready) {
  for (let i = 0; i < 1000; i++) {
    if (ready()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('worker did not reach the expected state');
}
function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-watch-append-'));
  let saved = config({ restartScanMode: 'resume', maxPerRun: 0, ...extra });
  const store = new Store(dir), chain = new FakeChain(saved);
  store.syncWatchList(effectiveConfig(saved));
  chain.head = async () => 10;
  chain.recipientBalance = async () => 1n;
  const engine = new Engine(store, () => saved, () => chain);
  engine.startBackgroundConfirmation = () => {};
  const next = n => normalize({ watchedAddresses: [...saved.watchedAddresses, address(n)] }, saved);
  const append = n => {
    const updated = next(n), apply = engine.prepareWatchAppend(updated);
    saved = updated;
    apply();
  };
  t.after(async () => { await engine.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { engine, store, chain, next, append };
}

test('paused append preserves both committed cursors, backlog and last scan without starting a run', async t => {
  const { engine, store, chain, next, append } = fixture(t);
  const old = engine.getConfig(), updated = next(3);
  const scan = { at: '2026-01-02T00:00:00.000Z', height: 7, mode: 'live',
    scope: fingerprint(old, 'runtime'), wallet: walletAddress(old) };
  store.setMeta('runtime:last-scan', scan);
  store.setMeta(cursor(old, 'live'), 7);
  store.setMeta(cursor(old, 'live') + ':dispatch-backlog', 9);
  store.setMeta(cursor(old, 'simulate'), 5);
  store.setMeta(cursor(updated, 'simulate') + ':dispatch-backlog', 4);
  // A failed file rename never calls apply. The old state must still work.
  engine.prepareWatchAppend(updated);
  assert.deepEqual(engine.scanProgress(), scan);
  assert.equal(engine.getConfig(), old);
  assert.equal(store.getMeta(cursor(updated, 'live')), 7);
  assert.deepEqual(store.pendingWatch('live', updated), []);
  chain.recipientBalance = async () => 0n;
  append(3); await engine.watchPreview;
  for (const c of [old, updated]) {
    assert.equal(store.getMeta(cursor(c, 'live')), 7);
    assert.equal(store.getMeta(cursor(c, 'live') + ':dispatch-backlog'), 9);
    assert.equal(store.getMeta(cursor(c, 'simulate')), 5);
    assert.equal(store.getMeta(cursor(c, 'simulate') + ':dispatch-backlog'), null);
  }
  assert.deepEqual(engine.scanProgress(), { ...scan, scope: fingerprint(updated, 'runtime') });
  assert.equal(engine.state, 'stopped'); assert.equal(chain.broadcasts, 0);
  assert.equal(store.records().total, 0); assert.deepEqual(store.pendingWatch('live', updated), [address(3)]);
  chain.recipientBalance = async () => 1n;
  engine.scanLoop = async () => {};
  await engine.start('simulate');
  assert.equal(engine.height, 5);
  await engine.stopAndWait();
  await engine.start('live');
  assert.equal(engine.height, 7);
});

test('a live append wakes one existing worker and preserves the original run limit', async t => {
  const { engine, chain, store, append } = fixture(t, { maxPerRun: 1 });
  const checked = [];
  chain.recipientBalance = async recipient => { checked.push(recipient); return 0n; };
  await engine.start('live');
  await until(() => engine.watchWaiter && engine.queueWaiter);
  const run = engine.runId, loop = engine.loopPromise;
  append(3);
  await until(() => engine.state === 'stopped');
  await loop;
  assert.equal(engine.runId, run);
  assert.equal(engine.metrics.sent, 1); assert.equal(chain.broadcasts, 1);
  assert.deepEqual(checked, [address(3)]);
  assert.deepEqual(store.records().items.map(row => row.address), [address(3)]);
  assert.equal(engine.waiters.size, 0);
});

test('paused previews reuse the watch RPC client and never carry over scans from another wallet', async t => {
  const { engine, store, append } = fixture(t);
  const old = engine.getConfig();
  const foreign = { at: '2026-01-02T00:00:00.000Z', height: 7, mode: 'live',
    scope: fingerprint(old, 'runtime'), wallet: address(9) };
  store.setMeta('runtime:last-scan', foreign);
  for (const n of [3, 4, 5]) {
    append(n); await engine.watchPreview;
  }
  assert.equal(engine.chains.size, 1);
  assert.equal(engine.scanProgress(), null);
  assert.deepEqual(store.getMeta('runtime:last-scan'), foreign);
  assert.deepEqual(store.pendingWatch('live', engine.getConfig()), []);
  assert.equal(store.records().total, 0);
});

test('an append during an in-flight lookup is processed serially and cannot be lost before the idle wait', async t => {
  const { engine, chain, store, append } = fixture(t);
  const gate = Promise.withResolvers(), checked = [];
  chain.recipientBalance = async recipient => {
    checked.push(recipient);
    if (recipient === address(3)) await gate.promise;
    return 1n;
  };
  await engine.start('simulate');
  append(3);
  try {
    await until(() => checked.length === 1);
    append(4);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(checked, [address(3)]);
  } finally { gate.resolve(); }
  await until(() => checked.length === 2 && engine.watchWaiter);
  assert.deepEqual(checked, [address(3), address(4)]);
  assert.deepEqual(store.pendingWatch('simulate', engine.getConfig()), []);
  assert.deepEqual(store.pendingWatch('live', engine.getConfig()), [address(3), address(4)]);
  assert.equal(store.records().total, 0);
  await engine.stopAndWait();
  assert.equal(engine.waiters.size, 0); assert.equal(engine.watchWaiter, null);
});

test('a failed balance lookup keeps its backoff without delaying new watches or blocking stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1800000000000 });
  const { engine, chain, store, append } = fixture(t);
  const checked = [];
  chain.recipientBalance = async recipient => {
    checked.push(recipient);
    if (recipient === address(3)) throw new Error('offline');
    return 1n;
  };
  await engine.start('live');
  append(3);
  await until(() => engine.watchWaiter && checked.length === 1);
  t.mock.timers.tick(5000);
  append(4);
  await until(() => engine.watchWaiter && checked.length >= 2);
  assert.deepEqual(checked, [address(3), address(4)]);
  t.mock.timers.tick(24999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checked.length, 2);
  t.mock.timers.tick(1);
  await until(() => engine.watchWaiter && checked.length === 3);
  assert.equal(checked[2], address(3)); assert.equal(store.records().total, 0);
  await engine.stopAndWait();
  assert.equal(engine.waiters.size, 0);
  assert.deepEqual(store.pendingWatch('live', engine.getConfig()), [address(3)]);
});

test('a watch change while verifying a USDT receipt retries the whole height with both counterparties', async t => {
  const { engine, chain, store, append } = fixture(t);
  engine.loop = async () => {};
  await engine.start('simulate');
  const oldKey = engine.cursorKey;
  chain.block = async () => usdtBlock(engine.getConfig());
  chain.verifyTrigger = async () => { append(3); return true; };
  assert.equal(await engine.scanOne(11), false);
  assert.equal(engine.height, 10); assert.equal(store.records().total, 0);
  assert.equal(engine.scanProgress(), null);
  assert.equal(store.getMeta(engine.cursorKey), 10);
  chain.verifyTrigger = async () => true;
  assert.equal(await engine.scanOne(11), true);
  assert.deepEqual(new Set(store.queued('simulate').map(row => row.address)), new Set([address(2), address(3)]));
  assert.equal(store.getMeta(oldKey), 10);
  assert.equal(store.getMeta(cursor(engine.getConfig(), 'simulate')), 11);
  assert.equal(engine.scanProgress().height, 11); assert.equal(engine.metrics.scanned, 1);
});

test('waiting for energy keeps the same recovery timer and rejects an append during a check', async t => {
  const { engine, chain, next, append } = fixture(t, { autoResumeEnergy: true });
  engine.loop = async () => engine.fail(Object.assign(new Error('low'), { code: 'INSUFFICIENT_ENERGY' }));
  await engine.start('live'); await engine.loopPromise;
  const recovery = engine.energyRecovery, timer = engine.energyRecoveryTimer, due = recovery.status.nextCheckAt;
  append(3); await engine.watchPreview;
  assert.equal(engine.state, 'energy_wait');
  assert.equal(engine.energyRecoveryTimer, timer); assert.equal(recovery.status.nextCheckAt, due);
  assert.ok(engine.recoveryCurrent(recovery)); assert.deepEqual(engine.config, recovery.config);
  assert.equal(engine.cursorKey, cursor(engine.getConfig(), 'live'));
  const gate = Promise.withResolvers();
  chain.resources = () => gate.promise;
  const checking = engine.checkEnergyRecovery();
  try { assert.throws(() => engine.prepareWatchAppend(next(4)), /检查能量恢复/); }
  finally { gate.resolve({ energy: 0 }); }
  await checking;
  assert.ok(engine.recoveryCurrent(recovery));
  assert.equal(engine.running, false); assert.equal(chain.broadcasts, 0);
});

test('append rejects removal, duplication, unrelated edits, stale run settings and transitions', async t => {
  const { engine, next, append } = fixture(t);
  assert.throws(() => engine.prepareWatchAppend({ ...next(3), watchedAddresses: [address(3)] }), /添加一个/);
  assert.throws(() => append(2), /添加一个/);
  assert.throws(() => engine.prepareWatchAppend({ ...next(3), sendAmount: '100' }), /添加一个/);
  const starting = engine.start('simulate');
  assert.throws(() => append(3), /状态/);
  await starting;
  engine.config.sendAmount = '777';
  assert.throws(() => append(3), /不一致/);
  assert.deepEqual(engine.getConfig().watchedAddresses, [address(2)]);
  engine.stop();
  assert.throws(() => append(3), /状态/);
});
