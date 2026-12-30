'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CrashRecovery } = require('../src/crash-recovery');
const { BackendRestart } = require('../src/desktop/backend-restart');
const { RuntimeControl } = require('../src/runtime-control');
const { Store } = require('../src/store');
const { Engine } = require('../src/engine');
const { config, FakeChain, address } = require('./fixtures');
const { atomicJson, effectiveConfig, fingerprint } = require('../src/config');
const { createApp } = require('../src/server');

test('a second interruption during recovery keeps the mode but never replays the key', () => {
  const parent = new BackendRestart();
  parent.opened = true;
  parent.observe('b'.repeat(64), 'simulate');
  assert.equal(parent.next().restore, true);
  assert.ok(parent.take());
  assert.equal(parent.next().restore, true);
  assert.equal(parent.take(), null);
  assert.equal(parent.mode, 'simulate');
  parent.observe(null);
  assert.equal(parent.next().restore, false);
});

test('desktop retries after a ready window, consumes one run key and stops a rapid crash loop', () => {
  let now = 0;
  const parent = new BackendRestart(() => now);
  assert.equal(parent.next(), null);
  parent.opened = true;
  const key = 'a'.repeat(64);
  parent.observe(key);
  assert.deepEqual(parent.next(), { attempt: 1, delayMs: 1500, restore: true });
  assert.equal(parent.take(), key);
  assert.equal(parent.take(), null);
  parent.observe(key); parent.observe(null);
  assert.deepEqual(parent.next(), { attempt: 2, delayMs: 5000, restore: false });
  parent.observe('invalid');
  assert.deepEqual(parent.next(), { attempt: 3, delayMs: 12000, restore: false });
  parent.observe(key);
  assert.equal(parent.next(), null);
  now = 600001;
  assert.equal(parent.next().restore, false);
});

function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-crash-'));
  const store = new Store(dir), cfg = config({ maxPerRun: 0, ...extra });
  const chain = new FakeChain(cfg); chain.headValue = 10;
  const engine = new Engine(store, () => cfg, () => chain);
  engine.mode = 'live';
  store.setMeta('cursor:' + fingerprint(effectiveConfig(cfg), 'live'), 10);
  let key;
  const desktop = { onRun: value => { key = value; } };
  const args = { store, engine, dataDir: dir, desktop, closing: () => false };
  const original = new CrashRecovery(args);
  original.runState(true);
  const savedKey = key;
  const recovery = new CrashRecovery({ ...args, desktop: { ...desktop, restoreExpected: true }, pollMs: 5 });
  t.after(async () => {
    recovery.cancel(); await recovery.task; await engine.close(); store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { cfg, engine, store, chain, dir, original, recovery, savedKey };
}

test('one live session can continue once, without changing the next manual start settings', async t => {
  const { cfg, engine, recovery, savedKey } = fixture(t);
  await recovery.resume(savedKey);
  assert.equal(engine.running, true);
  assert.equal(cfg.restartScanMode, 'latest'); assert.equal(cfg.unfinishedPolicy, 'skip');
  await engine.stopAndWait();
  await recovery.resume(savedKey);
  assert.equal(engine.running, false);
});
for (const cause of ['changed-config', 'wrong-key', 'manual-stop', 'manual-batch', 'failed-streak', 'limit']) {
  test('no restart on ' + cause, async t => {
    const { cfg, engine, original, recovery, chain, savedKey } = fixture(t, { maxPerRun: cause === 'limit' ? 1 : 0 });
    if (cause === 'changed-config') cfg.sendAmount = '999';
    if (cause === 'manual-stop') original.runState(false);
    if (cause === 'manual-batch') original.runState(true, { manualBatch: true });
    if (cause === 'failed-streak') { engine.outcomes.set('old', false); original.updateProof(); }
    await recovery.resume(cause === 'wrong-key' ? 'b'.repeat(64) : savedKey);
    assert.equal(engine.state, 'fault'); assert.match(engine.lastError, /^TCL 异常暂停：/);
    assert.equal(chain.headCalls, 0); assert.equal(chain.signed, 0); assert.equal(chain.broadcasts, 0);
  });
}

test('an outstanding platform order is checked without allowing an automatic resend on timeout', async t => {
  const { recovery, engine, store, chain, savedKey } = fixture(t);
  let checks = 0;
  engine.reconcile = async () => { checks++; };
  store.unresolvedEnergyOrders = () => [{ delivery_id: 'existing' }];
  recovery.waitMs = 50;
  await recovery.resume(savedKey);
  assert.ok(checks > 0); assert.equal(chain.signed, 0); assert.equal(engine.state, 'fault');
  assert.equal(engine.desktopFault, true);
});

test('local stop while waiting on recovery preflight wins before starting any new workers', async t => {
  const { recovery, engine, chain, savedKey } = fixture(t);
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  chain.head = () => { started.resolve(); return gate.promise; };
  const resume = recovery.resume(savedKey);
  await started.promise;
  recovery.cancel(); gate.resolve(12);
  await resume;
  assert.equal(engine.running, false); assert.equal(engine.state, 'stopped');
  assert.equal(chain.signed, 0); assert.equal(chain.broadcasts, 0);
});

test('an ordinary launch ignores a recovery key, while a replacement waits and allows HTTP cancellation', async t => {
  const { dir, cfg, savedKey } = fixture(t);
  atomicJson(path.join(dir, 'config.json'), cfg);
  for (const restoreExpected of [false, true]) {
    const app = await createApp({ dataDir: dir, desktop: { restoreExpected }, chainFactory: c => new FakeChain(c),
      automaticUpdates: false, automaticRuntime: false });
    try {
      const origin = new URL(app.url).origin;
      const post = route => fetch(origin + '/api/' + route, { method: 'POST', body: '{}',
        headers: { origin, cookie: 'tcl_session=' + app.token, 'content-type': 'application/json', 'x-tcl-request': '1' } });
      if (restoreExpected) {
        assert.equal((await post('prepare')).status, 409);
        assert.equal((await post('stop')).status, 200);
      }
      await app.resumeInterrupted(savedKey);
      assert.equal(app.engine.running, false); assert.equal(app.engine.state, 'stopped');
    } finally { await app.close(); }
  }
});

test('runtime distinguishes a live recovery and a real fault, then reports an intentional shutdown once', async t => {
  const { store, cfg, engine } = fixture(t, { energyTransport: 'platform', platformToken: 'test-device',
    platformDeviceId: 'fake', platformWallet: address(1), platformUrl: 'https://test.example' });
  const reports = [];
  const runtime = new RuntimeControl(store, () => cfg, engine, { factory: () => ({
    runtime: async report => { reports.push(report); return {}; }
  }) });
  engine.recoveringBackend = () => true;
  await runtime.sync();
  assert.equal(reports[0].state, 'starting'); assert.equal(reports[0].last_error, 'TCL 正在恢复中断任务');
  engine.recoveringBackend = () => false;
  engine.desktopFault = true; engine.state = 'fault'; engine.lastError = 'private fault details';
  await runtime.sync(); assert.equal(reports[1].last_error, 'TCL 异常暂停：请查看本机故障摘要');
  await runtime.close(); await runtime.reportStopped();
  assert.equal(reports[2].sequence, 3); assert.equal(reports[2].state, 'stopped'); assert.equal(reports[2].last_error, '');
});
