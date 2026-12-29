'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { RuntimeControl } = require('../src/runtime-control');
const { Store } = require('../src/store');
const { Engine } = require('../src/engine');
const { createApp } = require('../src/server');
const { atomicJson, fingerprint, effectiveConfig } = require('../src/config');
const { config, address, FakeChain } = require('./fixtures');
const currentVersion = require('../package.json').version;
const targetVersion = '99.0.0';
const linked = extra => config({ energyTransport: 'platform', platformUrl: 'https://energy.example', platformToken: 'runtime-device-secret',
  platformDeviceId: 'runtime-device', platformWallet: address(1), maxPerRun: 0, ...extra });
const policy = () => ({ device_id: 'runtime-device', wallet_address: address(1), revision: 7, desired_mode: 'local', effective_mode: 'local',
  transition_state: 'stable', valid_until: new Date(Date.now() + 60000).toISOString(), enabled: true,
  price_sun: 950000, max_fee_limit_sun: 10000000, min_trx_sun: 15000000, trx_stop_sun: 15000000, trx_resume_sun: 20000000,
  auto_resume: true, low_trx_latched: false });
function command(report, extra = {}) {
  const now = new Date().toISOString();
  return { id: crypto.randomUUID(), action: 'start_live', status: 'queued', instance_id: report.instance_id,
    config_fingerprint: report.config_fingerprint, policy_revision: 7, created_at: now,
    expires_at: new Date(Date.parse(now) + 60000).toISOString(), detail: '', ...extra };
}
function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-runtime-')), store = new Store(dir), c = linked(extra);
  const calls = { reports: [], claims: [], results: [], starts: 0, pauses: 0 }, state = { command: null, clock: 0 };
  const engine = { state: 'stopped', mode: null, running: false, busy: false, headHeight: null, lastError: '',
    energyPolicy: { value: { revision: 7 }, requireMode: () => 'local' }, scanProgress: () => null, log: () => {} };
  const client = {
    runtime: async report => { calls.reports.push(structuredClone(report)); return { server_time: new Date().toISOString(), command: state.command }; },
    claimCommand: async (id, input) => { calls.claims.push({ id, ...input }); return { execute: true, command: state.command, server_time: new Date().toISOString() }; },
    commandResult: async (id, input) => { calls.results.push({ id, ...input }); return { id, ...input }; },
  };
  const control = new RuntimeControl(store, () => c, engine, { factory: () => client, monotonic: () => state.clock,
    startLive: async guard => { calls.starts++; guard(); engine.state = 'running'; engine.mode = 'live'; engine.running = true; },
    pause: async guard => { guard(); calls.pauses++; engine.state = 'stopped'; engine.running = false; engine.busy = false; engine.energyRecovery = null; } });
  const offer = (extra = {}) => { state.command = command({ instance_id: control.instanceId, config_fingerprint: control.configFingerprint() }, extra); return state.command; };
  const tick = async () => { await control.sync(); await control.execution; };
  t.after(async () => { await control.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, c, calls, state, engine, client, control, offer, tick };
}

test('runtime reports current version and explicit state without exposing secrets or inventing a scan', async t => {
  const f = fixture(t); await f.tick(); await f.tick();
  const report = f.calls.reports[0];
  assert.equal(report.client_version, require('../package.json').version); assert.equal(report.sequence, 1);
  assert.equal(report.protocol_version, 1); assert.equal(report.supported_actions, undefined);
  assert.deepEqual(f.calls.reports[1].supported_actions, ['start_live', 'pause']);
  assert.equal(report.state, 'stopped'); assert.equal(report.last_scan_at, null); assert.equal(report.scan_height, null);
  assert.equal(report.start_block_reason, ''); assert.equal(report.start_config.token, f.c.tokenContract);
  assert.equal(report.start_config.amount, f.c.sendAmount);
  assert.match(report.config_fingerprint, /^[a-f0-9]{64}$/);
  const text = JSON.stringify(report);
  for (const secret of [f.c.privateKey, f.c.platformToken, f.c.watchedAddresses[0], f.c.rpcUrl]) assert.ok(!text.includes(secret));
});

test('standalone installations make no runtime or command requests', async t => {
  const f = fixture(t, { energyTransport: 'local' }); f.offer(); await f.tick();
  assert.equal(f.calls.reports.length, 0); assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0);
});

test('one successful claim starts exactly once and duplicate delivery only republishes the result', async t => {
  const f = fixture(t); f.offer(); await f.tick(); await f.tick();
  assert.equal(f.calls.claims.length, 1); assert.equal(f.calls.starts, 1);
  assert.equal(f.calls.results[0].status, 'succeeded'); assert.equal(f.engine.state, 'running');
});

test('lost claim response burns the command and never retries a start', async t => {
  const f = fixture(t); f.offer();
  f.client.claimCommand = async () => { f.calls.claims.push({}); throw new Error('connection lost'); };
  await f.tick(); await f.tick();
  assert.equal(f.calls.claims.length, 1); assert.equal(f.calls.starts, 0); assert.equal(f.calls.results[0].status, 'failed');
  const independent = new Store(f.dir);
  assert.equal(independent.getMeta(f.control.commandKey(f.control.binding(), f.state.command)).result.status, 'failed'); independent.close();
});

test('claim refusal or a mismatched permission never starts', async t => {
  for (const changed of [{ execute: false }, { command: { id: crypto.randomUUID() } }]) {
    const f = fixture(t); f.offer(); f.client.claimCommand = async () => ({ execute: true, command: f.state.command, server_time: new Date().toISOString(), ...changed });
    await f.tick(); assert.equal(f.calls.starts, 0); assert.equal(f.calls.results[0].status, 'failed');
  }
});

test('stale process, configuration, policy and expired commands are never claimed', async t => {
  for (const changed of [{ instance_id: crypto.randomUUID() }, { config_fingerprint: 'a'.repeat(64) }, { policy_revision: 8 },
    { created_at: new Date(Date.now() - 120000).toISOString(), expires_at: new Date(Date.now() - 60000).toISOString() }]) {
    const f = fixture(t); f.offer(changed); await f.tick(); assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0);
  }
});

test('local pause or configuration change while claiming cancels an otherwise valid command', async t => {
  for (const change of [f => f.control.invalidate(), f => { f.c.sendAmount = '123'; }, f => { f.c.platformToken = 'rebound'; }]) {
    const f = fixture(t); f.offer(); f.client.claimCommand = async () => { change(f); return { execute: true, command: f.state.command, server_time: new Date().toISOString() }; };
    await f.tick(); assert.equal(f.calls.starts, 0);
  }
});

test('command lifetime includes slow claim and preflight work', async t => {
  const f = fixture(t); f.offer(); f.client.claimCommand = async () => {
    f.state.clock = 61000; return { execute: true, command: f.state.command, server_time: new Date().toISOString() };
  };
  await f.tick(); assert.equal(f.calls.starts, 0); assert.match(f.calls.results[0].detail, /过期/);
  const g = fixture(t); g.offer(); g.control.startLive = async guard => { g.state.clock = 61000; guard(); g.calls.starts++; };
  await g.tick(); assert.equal(g.calls.starts, 0); assert.match(g.calls.results[0].detail, /过期/);
});

test('preflight failure is reported safely and cannot be mistaken for accepted execution', async t => {
  const f = fixture(t); f.offer(); f.control.startLive = async () => { throw new Error('余额不足 ' + f.c.privateKey + ' ' + f.c.platformToken); };
  await f.tick(); const result = f.calls.results[0];
  assert.equal(result.status, 'failed'); assert.match(result.detail, /余额不足/);
  assert.ok(!result.detail.includes(f.c.privateKey)); assert.ok(!result.detail.includes(f.c.platformToken));
});

test('start acknowledgement requires an actually running live engine', async t => {
  const f = fixture(t); f.offer(); f.control.startLive = async () => {};
  await f.tick(); assert.equal(f.calls.results[0].status, 'failed'); assert.match(f.calls.results[0].detail, /未处于正式/);
});

test('lost result responses are retried without another claim or start', async t => {
  const f = fixture(t); f.offer(); const original = f.client.commandResult; let failed = false;
  f.client.commandResult = async (...args) => { const result = await original(...args); if (!failed) { failed = true; throw new Error('lost result'); } return result; };
  await f.tick(); f.state.command = null; await f.tick();
  assert.equal(f.calls.starts, 1); assert.equal(f.calls.claims.length, 1); assert.equal(f.calls.results.length, 2);
  assert.deepEqual(f.calls.results[0], f.calls.results[1]);
});

test('first heartbeat lost before or after persistence retries sequence 1 with the exact body', async t => {
  const f = fixture(t); const original = f.client.runtime; let failed = false;
  f.client.runtime = async input => { const result = await original(input); if (!failed) { failed = true; throw new Error('lost heartbeat'); } return result; };
  await f.tick(); f.c.sendAmount = '177'; await f.tick(); await f.tick();
  assert.deepEqual(f.calls.reports[0], f.calls.reports[1]); assert.equal(f.calls.reports[2].sequence, 2);
  assert.equal(f.calls.reports[2].start_config.amount, '177');
});

test('restart with retained metadata cannot replay an old process command', async t => {
  const f = fixture(t); const old = f.offer();
  const replacement = new RuntimeControl(f.store, () => f.c, f.engine, { factory: () => f.client, startLive: async () => f.calls.starts++ });
  await replacement.sync(); await replacement.execution; await replacement.close();
  assert.notEqual(replacement.instanceId, old.instance_id); assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0);
});

test('pending transactions, automatic recovery and local activity block remote start before claim', async t => {
  for (const block of [f => { f.engine.busy = true; }, f => { f.engine.energyRecovery = {}; }, f => { f.control.idleReason = () => '正在备份'; },
    f => { f.store.offer('live', { to: address(3), txid: 'a'.repeat(64), asset: 'TRX', amount: '150' }, f.c, 10);
      const row = f.store.next('live'); f.store.update(row.id, 'uncertain', { txid: 'b'.repeat(64) }); }]) {
    const f = fixture(t); f.offer(); block(f); await f.tick(); assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0);
  }
});

test('last scan time is persisted only with a successfully committed block and scoped to current scan settings', async t => {
  const f = fixture(t, { energyTransport: 'local' }), chain = new FakeChain(f.c), engine = new Engine(f.store, () => f.c, () => chain);
  engine.config = effectiveConfig(f.c); engine.chain = chain; engine.mode = 'simulate'; engine.running = true;
  engine.cursorKey = 'cursor:' + fingerprint(engine.config, 'simulate');
  assert.equal(engine.scanProgress(), null);
  await engine.preflight(); assert.equal(engine.scanProgress(), null);
  await engine.scanOne(11); const scan = engine.scanProgress();
  assert.equal(scan.height, 11); assert.ok(Date.parse(scan.at));
  const independent = new Store(f.dir), restored = new Engine(independent, () => f.c, () => chain);
  assert.deepEqual(restored.scanProgress(), scan);
  chain.block = async () => { throw new Error('node timeout'); };
  await assert.rejects(engine.scanOne(12), /timeout/); assert.deepEqual(engine.scanProgress(), scan);
  f.c.watchedAddresses = [address(22)]; assert.equal(engine.scanProgress(), null);
  engine.running = false; await engine.close(); await restored.close(); independent.close();
});

async function appFixture(t, { makeUpdater, remoteUpgrade = false, remoteWatch = false, settings } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-runtime-api-')), dir = path.join(root, 'data'), c = linked(settings), requests = [], results = [];
  atomicJson(path.join(dir, 'config.json'), c);
  let pending;
  const client = { policy: async () => policy(), ack: async () => ({ policy: policy() }),
    runtime: async report => { requests.push(structuredClone(report)); return { command: pending, server_time: new Date().toISOString(),
      remote_upgrade_supported: remoteUpgrade, remote_add_watch_supported: remoteWatch }; },
    claimCommand: async () => ({ execute: true, command: pending, server_time: new Date().toISOString() }),
    commandResult: async (id, result) => { results.push({ id, ...result }); return result; } };
  const chains = [];
  const app = await createApp({ dataDir: dir, chainFactory: conf => { const chain = new FakeChain(conf); chains.push(chain); return chain; },
    rentalFactory: () => client, automaticUpdates: false, automaticRuntime: false, updater: makeUpdater?.(root) });
  await app.energyPolicy.sync();
  // Exercise actual startup/preflight and its guards, with the scan/send loop
  // replaced so even the synthetic chain cannot send a test transfer.
  app.engine.loop = async () => {
    while (app.engine.running) await app.engine.wait(60000);
    app.engine.state = app.engine.failure ? 'fault' : 'stopped';
  };
  const origin = `http://127.0.0.1:${app.port}`;
  const request = (route, body) => fetch(origin + route, { method: 'POST', headers: { Cookie: 'tcl_session=' + app.token,
    Origin: origin, 'X-TCL-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const offer = async (extra = {}) => { pending = null; await app.runtimeControl.sync(); pending = command(requests.at(-1), extra); await app.runtimeControl.sync(); };
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const state = async () => (await fetch(origin + '/api/state', { headers: { Cookie: 'tcl_session=' + app.token } })).json();
  return { app, client, request, requests, results, chains, offer, state, saved: () => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) };
}

test('remote watch persists while stopped without starting, leaking the list or duplicating intake', async t => {
  const f = await appFixture(t, { remoteWatch: true });
  const { runtimeControl: control, engine, store } = f.app;
  const old = f.saved(), before = (await f.state()).config;
  const prepare = await (await f.request('/api/prepare', {})).json();
  assert.ok(prepare.confirmationToken);
  const watch = { action: 'add_watch', watch_address: address(5) };
  await f.offer(watch); await control.execution; await engine.watchPreview;
  const updated = (await f.state()).config, after = f.saved();
  assert.equal(f.requests[0].supported_actions, undefined);
  assert.deepEqual(f.requests[1].supported_actions, ['start_live', 'pause', 'add_watch']);
  assert.equal(f.results.at(-1).status, 'succeeded');
  assert.deepEqual(after, { ...old, watchedAddresses: [...old.watchedAddresses, address(5)] });
  assert.deepEqual(updated.watchedAddresses, after.watchedAddresses);
  assert.equal(updated.watchRevision, before.watchRevision + 1);
  assert.notEqual(control.configFingerprint(), f.requests.at(-1).config_fingerprint);
  assert.equal((await f.request('/api/start', { mode: 'live', confirmationToken: prepare.confirmationToken })).status, 400);
  assert.equal(engine.state, 'stopped');
  assert.deepEqual(store.pendingWatch('live', after), [address(5)]);
  store.finishWatch('live', after, address(5), false);
  await f.offer(watch); await control.execution;
  assert.equal(f.results.at(-1).status, 'succeeded'); assert.match(f.results.at(-1).detail, /已在/);
  assert.deepEqual(store.pendingWatch('live', after), []);
  assert.equal((await f.state()).config.watchRevision, updated.watchRevision);
  assert.equal(store.records().total, 0);
  assert.equal(f.chains.reduce((n, item) => n + item.signed + item.broadcasts, 0), 0);
  for (const address of after.watchedAddresses) assert.ok(!JSON.stringify([f.requests, f.results]).includes(address));
});

test('a stale local form cannot erase remote additions, but a reviewed edit can', async t => {
  const f = await appFixture(t, { remoteWatch: true });
  const { watchRevision, watchedAddresses } = (await f.state()).config;
  await f.offer({ action: 'add_watch', watch_address: address(7) }); await f.app.runtimeControl.execution;
  for (const input of [{ watchRevision, watchedAddresses }, { watchedAddresses }]) {
    assert.equal((await f.request('/api/config', { ...input, sendAmount: '999' })).status, 409);
    assert.equal(f.saved().sendAmount, '168');
    assert.deepEqual(f.saved().watchedAddresses, [...watchedAddresses, address(7)]);
  }
  const latest = (await f.state()).config;
  const response = await f.request('/api/config', { watchRevision: latest.watchRevision, watchedAddresses });
  assert.equal(response.status, 200);
  assert.deepEqual(f.saved().watchedAddresses, watchedAddresses);
  assert.equal((await response.json()).watchRevision, latest.watchRevision + 1);
});

test('remote watch updates the active run without restart, including with a pending transaction', async t => {
  const f = await appFixture(t, { remoteWatch: true });
  const { engine, runtimeControl: control, store } = f.app;
  await engine.start('live');
  const run = engine.runId, loop = engine.loopPromise;
  store.offer('live', { to: address(3), txid: 'a'.repeat(64), asset: 'TRX', amount: '150' }, f.saved(), 10);
  store.update(store.next('live').id, 'uncertain', { txid: 'b'.repeat(64) });
  await f.offer({ action: 'add_watch', watch_address: address(4) }); await control.execution;
  assert.equal(f.requests.at(-1).pending_count, 1);
  assert.equal(f.results.at(-1).status, 'succeeded');
  assert.equal(engine.state, 'running'); assert.equal(engine.runId, run); assert.equal(engine.loopPromise, loop);
  assert.deepEqual(engine.config.watchedAddresses, [address(2), address(4)]);
  assert.equal(store.pending().length, 1);
});

test('watch claim enforces target equality, checksum, exclusions and local configuration priority', async t => {
  const f = await appFixture(t, { remoteWatch: true, settings: { blacklist: [address(8)] } });
  const control = f.app.runtimeControl, original = f.client.claimCommand, before = f.saved();
  for (const [target, reason] of [[address(1), /自有/], [address(8), /黑名单/], ['T'.repeat(34), /校验码/]]) {
    await f.offer({ action: 'add_watch', watch_address: target }); await control.execution;
    assert.equal(f.results.at(-1).status, 'failed'); assert.match(f.results.at(-1).detail, reason);
  }
  const watch = { action: 'add_watch', watch_address: address(6) };
  for (const change of [{ watch_address: address(7) }, { action: 'start_live' }, { policy_revision: 9 }]) {
    f.client.claimCommand = async () => {
      const response = await original();
      return { ...response, command: { ...response.command, ...change } };
    };
    await f.offer(watch); await control.execution;
    assert.match(f.results.at(-1).detail, /原指令不一致/);
  }
  f.client.claimCommand = async () => { control.invalidate(); return original(); };
  await f.offer(watch); await control.execution;
  assert.equal(f.results.at(-1).status, 'failed');
  assert.deepEqual(f.saved(), before); assert.equal(f.app.engine.state, 'stopped');
});

test('watch capability rollback preserves upgrades and rejects an old action interpreted as a start', async t => {
  const f = fixture(t); enableUpgrade(f);
  f.control.addWatch = () => assert.fail('unexpected watch');
  const runtime = f.client.runtime;
  f.client.runtime = async report => ({ ...await runtime(report), remote_add_watch_supported: true });
  await f.tick(); await f.tick();
  assert.deepEqual(f.calls.reports.at(-1).supported_actions, ['start_live', 'pause', 'upgrade', 'add_watch']);
  const old = f.offer({ action: 'add_watch', watch_address: address(4) });
  f.client.runtime = async report => {
    if (report.supported_actions.includes('add_watch')) throw Object.assign(new Error('old schema'), { status: 422 });
    return { ...await runtime(report), command: { ...old, action: 'start_live' } };
  };
  await f.tick();
  assert.deepEqual(f.calls.reports.at(-1).supported_actions, ['start_live', 'pause', 'upgrade']);
  assert.notEqual(f.calls.reports.at(-1).config_fingerprint, old.config_fingerprint);
  f.client.runtime = runtime; f.offer({ action: 'add_watch', watch_address: address(4) }); await f.tick();
  f.offer({ action: 'start_live', watch_address: address(4) }); await f.tick();
  assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0);
});

test('server remote start uses the real live preflight and refuses configuration edits while it runs', async t => {
  const f = await appFixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const chain = f.app.engine.getChain(linked()), original = chain.preflight.bind(chain);
  chain.preflight = async () => { enter(); await gate; return original(); };
  await f.offer(); await entered;
  assert.equal(f.app.engine.state, 'starting');
  assert.equal((await f.request('/api/config', { sendAmount: '777' })).status, 400);
  release(); await f.app.runtimeControl.execution;
  // The local attempt to change parameters invalidates the earlier consent.
  assert.equal(f.app.engine.running, false); assert.equal(f.results[0].status, 'failed');
  assert.equal(f.chains.reduce((n, chain) => n + chain.signed + chain.broadcasts, 0), 0);
});

function enableUpgrade(f) {
  const runtime = f.client.runtime;
  f.client.runtime = async report => ({ ...await runtime(report), remote_upgrade_supported: true });
  f.control.upgrade = async () => assert.fail('unexpected upgrade');
}

test('upgrade advertises support on a compatible server and hands off only once after claim', async t => {
  const f = fixture(t); enableUpgrade(f); await f.tick(); await f.tick();
  assert.equal(f.calls.reports[0].supported_actions, undefined);
  assert.deepEqual(f.calls.reports[1].supported_actions, ['start_live', 'pause', 'upgrade']);
  const installs = [];
  f.control.upgrade = async (version, guard) => { f.state.clock = 61000; guard(); installs.push(version); };
  f.offer({ action: 'upgrade', target_version: targetVersion });
  await f.tick(); await f.tick();
  assert.deepEqual(installs, [targetVersion]);
  assert.equal(f.calls.claims.length, 1);
  assert.equal(f.calls.results.length, 0);
  assert.equal(f.calls.starts, 0);
});

test('legacy upgrade rejects a stale process, invalid or nonnewer target, and live or unresolved work', async t => {
  for (const change of [
    f => { f.state.command.instance_id = crypto.randomUUID(); },
    f => { f.state.command.target_version = currentVersion; },
    f => { f.state.command.target_version = '0.0.1'; },
    f => { f.state.command.target_version = 'https://example.org/installer.zip'; },
    f => { f.engine.state = 'running'; },
    f => { f.engine.energyRecovery = {}; },
    f => { f.control.pendingCount = () => 1; }
  ]) {
    const f = fixture(t); enableUpgrade(f); await f.tick();
    f.offer({ action: 'upgrade', target_version: targetVersion }); change(f); await f.tick();
    assert.equal(f.calls.claims.length, 0);
    assert.equal(f.calls.results[0].status, 'failed');
    assert.equal(f.calls.starts, 0);
  }
});

test('upgrade rejects a changed target from the claim and a stale installer deadline', async t => {
  const f = fixture(t); enableUpgrade(f); await f.tick();
  f.offer({ action: 'upgrade', target_version: targetVersion });
  const claim = f.client.claimCommand;
  f.client.claimCommand = async (...args) => {
    const result = await claim(...args);
    return { ...result, command: { ...result.command, target_version: '100.0.0' } };
  };
  await f.tick(); assert.match(f.calls.results.at(-1).detail, /原指令不一致/);
  f.client.claimCommand = claim;
  f.control.upgrade = async (version, guard) => { f.state.clock = 900000; guard(); };
  f.offer({ action: 'upgrade', target_version: targetVersion });
  await f.tick(); assert.match(f.calls.results.at(-1).detail, /已过期/);
});

test('rolling back the upgrade protocol preserves pause capability and invalidates old permissions', async t => {
  const f = fixture(t); enableUpgrade(f); await f.tick(); await f.tick();
  const stale = f.offer({ action: 'upgrade', target_version: targetVersion });
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    if (report.supported_actions.includes('upgrade')) throw Object.assign(new Error('old schema'), { status: 422 });
    return { server_time: new Date().toISOString(), command: stale };
  };
  await f.tick();
  assert.deepEqual(f.calls.reports.at(-1).supported_actions, ['start_live', 'pause']);
  assert.notEqual(stale.config_fingerprint, f.calls.reports.at(-1).config_fingerprint);
  assert.equal(f.calls.claims.length, 0);
  f.offer({ action: 'pause' });
  f.client.runtime = async () => ({ server_time: new Date().toISOString(), command: f.state.command });
  await f.tick(); assert.equal(f.calls.pauses, 1);
});

test('server upgrade checks the exact signed channel target, prepares it and uses the existing installer', async t => {
  const stages = [];
  const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
    check: async () => { stages.push('check'); return { available: true, latestVersion: targetVersion }; },
    prepare: async version => { assert.equal(version, targetVersion); stages.push('prepare'); },
    readyDirectory: async version => { assert.equal(version, targetVersion); stages.push('verify'); return 'verified-fixture'; },
    launch: async (directory, dataDir) => { assert.equal(directory, 'verified-fixture'); assert.equal(dataDir, path.join(root, 'data')); stages.push('launch'); }
  }) });
  await f.offer({ action: 'upgrade', target_version: targetVersion }); await f.app.runtimeControl.execution;
  assert.deepEqual(stages, ['check', 'prepare', 'verify', 'launch']);
  assert.equal(f.results.length, 0);
  assert.equal(f.app.engine.running, false);
  assert.equal(f.chains.reduce((n, item) => n + item.signed + item.broadcasts, 0), 0);
});

function permitRunningUpgrade(f) {
  const { runtime, claimCommand } = f.client;
  let id;
  f.client.runtime = async report => ({ ...await runtime(report), upgrade_while_running_supported: true, active_upgrade_id: id });
  f.client.claimCommand = async (...args) => {
    const claimed = await claimCommand(...args); id = claimed.command.id;
    return { ...claimed, upgrade_while_running_supported: true, remote_upgrade_download_seconds: 86400 };
  };
}
test('running upgrade keeps live work going until verification, drains the current send and hands off paused', async t => {
  let entered, release, settle, draining;
  const downloading = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  const stopped = new Promise(r => { draining = r; }), send = new Promise(r => { settle = r; });
  const stages = [], checks = [];
  const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
    check: async () => ({ available: true, latestVersion: targetVersion }),
    prepare: async () => { entered(); await gate; },
    readyDirectory: async () => { checks.push(f.app.engine.running); return 'verified'; },
    launch: async (directory, data, pid, desktop, guard) => {
      guard(); assert.equal(directory, 'verified'); checks.push(f.app.engine.running);
      assert.equal(f.app.engine.busy, false); assert.equal(f.app.engine.activeDeliveryId, null);
      assert.equal(f.app.engine.energyRecovery, null); assert.equal(f.app.engine.state, 'stopped');
    }
  }) });
  permitRunningUpgrade(f);
  const e = f.app.engine;
  e.loop = async () => {
    e.activeDeliveryId = 'in-flight';
    while (e.running) await e.wait(60000);
    draining(); await send; e.activeDeliveryId = null; e.state = 'stopped';
  };
  await e.start('live');
  const c = linked();
  f.app.store.offer('live', { to: address(12), txid: '7'.repeat(64), asset: 'TRX', amount: '150' }, c, 10);
  const row = f.app.store.next('live');
  f.app.store.update(row.id, 'pending', { txid: '8'.repeat(64) });
  f.client.commandProgress = async (id, body) => { stages.push(body.stage); };
  try {
    await f.offer({ action: 'upgrade', target_version: targetVersion }); await downloading;
    assert.equal(e.running, true); assert.equal(e.mode, 'live'); assert.equal(e.installPending, false);
    await f.app.runtimeControl.sync();
    assert.equal(f.requests.at(-1).state, 'running');
    release(); await stopped;
    assert.deepEqual(stages, ['downloading', 'draining']); assert.equal(e.busy, true);
    assert.equal(e.installPending, true); assert.deepEqual(checks, [true]);
  } finally { release(); settle(); await f.app.runtimeControl.execution; }
  assert.deepEqual(stages, ['downloading', 'draining', 'installing']);
  assert.deepEqual(checks, [true, false]); assert.deepEqual(f.results, []);
  assert.equal(f.app.store.get(row.id).status, 'pending');
  assert.equal(f.chains.reduce((n, c) => n + c.signed + c.broadcasts, 0), 0);
});
test('download errors, bad package or revoked claim leave the running campaign alone', async t => {
  for (const cause of ['download', 'verification', 'revoked', 'unsupported']) {
    let launches = 0;
    const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
      check: async () => ({ available: true, latestVersion: targetVersion }),
      prepare: async () => {
        if (cause === 'download') throw new Error('下载超时');
        if (cause === 'revoked') f.app.runtimeControl.invalidate();
      },
      readyDirectory: async () => { if (cause === 'verification') throw new Error('校验失败'); return 'verified'; },
      launch: async () => { launches++; }
    }) });
    const original = f.client.claimCommand;
    permitRunningUpgrade(f);
    if (cause === 'unsupported') f.client.claimCommand = original;
    await f.app.engine.start('live');
    await f.offer({ action: 'upgrade', target_version: targetVersion }); await f.app.runtimeControl.execution;
    assert.equal(f.results[0].status, 'failed'); assert.equal(launches, 0);
    assert.equal(f.app.engine.running, true); assert.equal(f.app.engine.installPending, false);
  }
});
test('local pause takes priority during a background update and cancels its installer', async t => {
  let enter, release;
  const entered = new Promise(r => { enter = r; }), gate = new Promise(r => { release = r; });
  let launches = 0;
  const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
    check: async () => ({ available: true, latestVersion: targetVersion }),
    prepare: async () => { enter(); await gate; }, stopDownload: async () => release(),
    readyDirectory: async () => 'verified', launch: async () => { launches++; }
  }) });
  permitRunningUpgrade(f);
  await f.app.engine.start('simulate');
  await f.offer({ action: 'upgrade', target_version: targetVersion }); await entered;
  assert.equal((await f.request('/api/stop', {})).status, 200); await f.app.runtimeControl.execution;
  assert.equal(launches, 0); assert.equal(f.app.engine.running, false); assert.equal(f.results[0].status, 'failed');
});
test('running upgrade cancels automatic recovery and releases the installation lock on launch failure', async t => {
  const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
    check: async () => ({ available: true, latestVersion: targetVersion }), prepare: async () => {},
    readyDirectory: async () => 'verified', launch: async () => { throw new Error('进度窗口启动失败'); }
  }) });
  permitRunningUpgrade(f);
  const e = f.app.engine; e.state = 'energy_wait'; e.energyRecovery = { status: {} }; e.energyRecoveryAllowed = true;
  await f.offer({ action: 'upgrade', target_version: targetVersion }); await f.app.runtimeControl.execution;
  assert.match(f.results[0].detail, /进度窗口启动失败/);
  assert.equal(e.energyRecovery, null); assert.equal(e.energyRecoveryAllowed, false);
  assert.equal(e.installPending, false); assert.equal(e.running, false);
  assert.equal((await f.request('/api/config', { sendAmount: '999' })).status, 200);
});
test('server remote upgrade reports download snapshots and installing only once the package is verified', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let enter, release, percent = 0, verified = false;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const updates = [];
  const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
    check: async () => ({ available: true, latestVersion: targetVersion }),
    snapshot: () => ({ download: { percent } }),
    prepare: async () => { enter(); await gate; },
    readyDirectory: async () => { verified = true; return 'verified-fixture'; },
    launch: async () => { assert.equal(updates.at(-1).stage, 'installing'); }
  }) });
  f.client.commandProgress = async (id, body) => {
    assert.ok(id);
    if (body.stage === 'installing') assert.equal(verified, true);
    updates.push(body);
  };
  await f.offer({ action: 'upgrade', target_version: targetVersion }); await entered;
  const execution = f.app.runtimeControl.execution;
  const instanceId = f.app.runtimeControl.instanceId;
  try {
    await f.app.runtimeControl.sync();
    percent = 38; t.mock.timers.tick(2000); await new Promise(resolve => setImmediate(resolve));
    percent = 10; t.mock.timers.tick(2000); await new Promise(resolve => setImmediate(resolve));
    percent = 100; t.mock.timers.tick(2000); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.app.engine.running, false);
  } finally { release(); await execution; }
  assert.deepEqual(updates, [0, 38, 99].map(percent => ({ instance_id: instanceId, stage: 'downloading', percent }))
    .concat({ instance_id: instanceId, stage: 'installing' }));
  assert.equal(f.results.length, 0);
});

test('a missing remote progress endpoint leaves the existing installer operational', async t => {
  let launched = 0, calls = 0;
  const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
    check: async () => ({ available: true, latestVersion: targetVersion }),
    prepare: () => new Promise(resolve => setImmediate(resolve)), readyDirectory: async () => 'verified-fixture', launch: async () => launched++
  }) });
  f.client.commandProgress = async () => { calls++; throw Object.assign(new Error('route not found'), { status: 404 }); };
  await f.offer({ action: 'upgrade', target_version: targetVersion }); await f.app.runtimeControl.execution;
  assert.equal(calls, 1); assert.equal(launched, 1); assert.equal(f.results.length, 0);
});

test('a stuck installation progress request is aborted and cannot prevent upgrade handoff', async t => {
  const f = fixture(t); enableUpgrade(f); await f.tick();
  let signal, handedOff = false;
  const pending = f.offer({ action: 'upgrade', target_version: targetVersion });
  f.client.commandProgress = (id, body, cancel) => {
    assert.equal(id, pending.id); assert.deepEqual(body, { instance_id: pending.instance_id, stage: 'installing' });
    signal = cancel; return new Promise(() => {});
  };
  f.control.upgrade = async (version, guard, progress) => { await progress('installing'); guard(); handedOff = true; };
  await f.tick();
  assert.equal(signal.aborted, true); assert.equal(handedOff, true);
  assert.equal(f.calls.results.length, 0);
});

test('superseded, expired, and rebound upgrade commands cannot send new progress', async t => {
  for (const invalidate of [f => f.control.invalidate(), f => { f.state.clock = 15 * 60 * 1000; }, f => { f.c.platformToken = 'other-binding'; }]) {
    const f = fixture(t); enableUpgrade(f); await f.tick();
    f.offer({ action: 'upgrade', target_version: targetVersion });
    let attempted = false;
    f.client.commandProgress = async () => { attempted = true; };
    f.control.upgrade = async (version, guard, progress) => {
      invalidate(f);
      await progress('downloading', 20); await progress('installing'); guard();
    };
    await f.tick();
    assert.equal(attempted, false);
    if (f.calls.results.length) assert.equal(f.calls.results.at(-1).status, 'failed');
  }
});

test('long remote upgrades keep their permission past 15 minutes only with active heartbeats', async t => {
  for (const scenario of ['active', 'revoked', 'offline', 'legacy']) {
    const f = fixture(t); enableUpgrade(f); await f.tick();
    const offered = f.offer({ action: 'upgrade', target_version: targetVersion });
    const claim = f.client.claimCommand;
    f.client.claimCommand = async (...args) => ({
      ...await claim(...args), ...(scenario === 'legacy' ? {} : { remote_upgrade_download_seconds: 86400 })
    });
    const runtime = f.client.runtime;
    f.client.runtime = async input => ({
      ...await runtime(input), ...(f.state.command === null ? { active_upgrade_id: scenario === 'revoked' ? null : offered.id } : {})
    });
    let handedOff = false;
    f.control.upgrade = async (version, guard, progress) => {
      f.state.command = null;
      if (scenario !== 'offline') {
        f.state.clock = 10 * 60 * 1000; await f.control.sync();
      }
      f.state.clock = 16 * 60 * 1000;
      guard();
      await progress('installing');
      guard(); handedOff = true;
    };
    await f.tick();
    assert.equal(handedOff, scenario === 'active', scenario);
    if (!handedOff) assert.match(f.calls.results[0].detail, /过期|失效/, scenario);
  }
});

test('the long claim has a hard cap, and installation shortens its deadline once', async t => {
  for (const [downloadMinutes, expiresAt] of [[130, 145], [1430, 1440]]) {
    const f = fixture(t); enableUpgrade(f); await f.tick();
    const offered = f.offer({ action: 'upgrade', target_version: targetVersion });
    const claim = f.client.claimCommand;
    f.client.claimCommand = async (...args) => ({ ...await claim(...args), remote_upgrade_download_seconds: 86400 });
    const runtime = f.client.runtime;
    f.client.runtime = async input => ({ ...await runtime(input), active_upgrade_id: offered.id });
    f.control.upgrade = async (version, guard, progress) => {
      f.state.command = null;
      const minute = 60000;
      for (let elapsed = 10; elapsed <= downloadMinutes; elapsed += 10) {
        f.state.clock = elapsed * minute; await f.control.sync(); guard();
      }
      await progress('installing');
      f.state.clock = (downloadMinutes + 5) * minute; await f.control.sync(); guard();
      await progress('installing');
      f.state.clock = expiresAt * minute; guard();
    };
    await f.tick();
    assert.match(f.calls.results[0].detail, /过期/);
  }
});

test('server upgrade fails safely on a channel mismatch or a rejected package', async t => {
  for (const mismatch of [true, false]) {
    let prepared = 0;
    const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
      check: async () => ({ available: true, latestVersion: mismatch ? '98.0.0' : targetVersion }),
      prepare: async () => { prepared++; throw new Error('更新签名校验失败'); },
      launch: async () => assert.fail('unverified package launched')
    }) });
    const updates = [];
    f.client.commandProgress = async (id, result) => { updates.push(result.stage); };
    await f.offer({ action: 'upgrade', target_version: targetVersion }); await f.app.runtimeControl.execution;
    assert.equal(prepared, mismatch ? 0 : 1);
    assert.equal(f.results.at(-1).status, 'failed');
    assert.match(f.results.at(-1).detail, mismatch ? /未提供所选版本/ : /签名校验失败/);
    assert.deepEqual(updates, mismatch ? [] : ['downloading']);
  }
});

test('local start cannot race an in-progress remote update and invalidates the stale installer', async t => {
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const f = await appFixture(t, { remoteUpgrade: true, makeUpdater: root => ({ root,
    check: async () => ({ available: true, latestVersion: targetVersion }),
    prepare: async () => { enter(); await gate; },
    readyDirectory: async () => 'verified-fixture',
    launch: async () => assert.fail('stale upgrade launched')
  }) });
  const stages = [];
  f.client.commandProgress = async (id, result) => { stages.push(result.stage); };
  await f.offer({ action: 'upgrade', target_version: targetVersion }); await entered;
  try { assert.equal((await f.request('/api/start', { mode: 'simulate' })).status, 400); }
  finally { release(); await f.app.runtimeControl.execution; }
  assert.equal(f.app.engine.running, false);
  assert.match(f.results.at(-1).detail, /本机操作已变化/);
  assert.deepEqual(stages, ['downloading']);
});

test('local pause during remote preflight prevents subsequent running and sending', async t => {
  const f = await appFixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const chain = f.app.engine.getChain(linked()), original = chain.preflight.bind(chain);
  chain.preflight = async () => { enter(); await gate; return original(); };
  await f.offer(); await entered;
  await f.app.runtimeControl.sync();
  assert.equal(f.requests.at(-1).state, 'starting');
  const response = await f.request('/api/stop', {}); assert.equal(response.status, 200);
  release(); await f.app.runtimeControl.execution;
  assert.equal(f.app.engine.running, false); assert.equal(f.results[0].status, 'failed');
  assert.equal(f.chains.reduce((n, chain) => n + chain.signed + chain.broadcasts, 0), 0);
});

test('closing during remote preflight waits safely and cannot start after the pending node read returns', async t => {
  const f = await appFixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const chain = f.app.engine.getChain(linked()), original = chain.preflight.bind(chain);
  chain.preflight = async () => { enter(); await gate; return original(); };
  await f.offer(); await entered;
  const closing = f.app.close(); release(); await closing;
  assert.equal(f.app.engine.running, false);
  assert.equal(f.chains.reduce((n, chain) => n + chain.signed + chain.broadcasts, 0), 0);
});

test('a policy change during preflight invalidates the original remote permission', async t => {
  const f = await appFixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const chain = f.app.engine.getChain(linked()), original = chain.preflight.bind(chain);
  chain.preflight = async () => { enter(); await gate; return original(); };
  await f.offer(); await entered;
  f.app.energyPolicy.value = { ...f.app.energyPolicy.value, revision: 8 };
  release(); await f.app.runtimeControl.execution;
  assert.equal(f.app.engine.running, false); assert.equal(f.results[0].status, 'failed'); assert.match(f.results[0].detail, /策略已变化/);
});

test('fresh remote consent uses existing startup policy and returns success only after running', async t => {
  const f = await appFixture(t); await f.offer(); await f.app.runtimeControl.execution;
  assert.equal(f.app.engine.running, true); assert.equal(f.app.engine.mode, 'live');
  assert.equal(f.app.engine.config.restartScanMode, 'latest'); assert.equal(f.app.engine.config.unfinishedPolicy, 'skip');
  assert.equal(f.results[0].status, 'succeeded');
  assert.equal(f.chains.reduce((n, chain) => n + chain.signed + chain.broadcasts, 0), 0);
});

for (const mode of ['simulate', 'live']) test(`remote pause stops ${mode} once, without starting live`, async t => {
  const f = fixture(t); Object.assign(f.engine, { mode, state: 'running', running: true, busy: true });
  f.offer({ action: 'pause', policy_revision: null }); await f.tick(); await f.tick();
  assert.equal(f.calls.pauses, 1); assert.equal(f.calls.claims.length, 1); assert.equal(f.calls.starts, 0);
  assert.equal(f.calls.results[0].status, 'succeeded'); assert.equal(f.engine.state, 'stopped'); assert.equal(f.engine.mode, mode);
});

test('pause ignores unavailable policy, invalid live settings, pending transactions and energy recovery', async t => {
  const f = fixture(t, { watchedAddresses: [] });
  f.store.offer('live', { to: address(3), txid: 'a'.repeat(64), asset: 'TRX', amount: '150' }, f.c, 10);
  const row = f.store.next('live'); f.store.update(row.id, 'uncertain', { txid: 'b'.repeat(64) });
  Object.assign(f.engine, { state: 'energy_wait', energyRecovery: {}, energyPolicy: { requireMode: () => { throw new Error('低余额且策略过期'); } } });
  f.offer({ action: 'pause' }); delete f.state.command.policy_revision;
  await f.tick();
  assert.equal(f.calls.pauses, 1); assert.equal(f.calls.starts, 0); assert.equal(f.engine.energyRecovery, null);
  assert.equal(f.calls.results[0].status, 'succeeded'); assert.equal(f.store.pending()[0].txid, 'b'.repeat(64));
});

test('pause does not compare policy revisions in claim responses', async t => {
  const f = fixture(t); f.offer({ action: 'pause', policy_revision: 3 });
  const claim = f.client.claimCommand;
  f.client.claimCommand = async (...args) => ({ ...await claim(...args), command: { ...f.state.command, policy_revision: 99 } });
  await f.tick(); assert.equal(f.calls.pauses, 1); assert.equal(f.calls.results[0].status, 'succeeded');
});

test('pause refuses expired, oversized, stale instance and stale configuration commands', async t => {
  for (const extra of [{ instance_id: crypto.randomUUID() }, { config_fingerprint: 'a'.repeat(64) },
    { created_at: new Date(Date.now() - 120000).toISOString(), expires_at: new Date(Date.now() - 60000).toISOString() },
    { expires_at: new Date(Date.now() + 120000).toISOString() }]) {
    const f = fixture(t); f.offer({ action: 'pause', ...extra }); await f.tick();
    assert.equal(f.calls.pauses, 0); assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.results[0].status, 'failed');
  }
});

test('pause cannot be replayed after a process restart with retained metadata', async t => {
  const f = fixture(t); f.offer({ action: 'pause' });
  const replacement = new RuntimeControl(f.store, () => f.c, f.engine, { factory: () => f.client, pause: async () => f.calls.pauses++ });
  await replacement.sync(); await replacement.execution; await replacement.close();
  assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.pauses, 0);
});

test('pause never contacts the platform without a valid current binding', async t => {
  for (const extra of [{ energyTransport: 'local' }, { platformWallet: address(7) }, { platformToken: '' }]) {
    const f = fixture(t, extra); f.offer({ action: 'pause' }); await f.tick();
    assert.equal(f.calls.reports.length, 0); assert.equal(f.calls.pauses, 0);
  }
});

test('local activity, shutdown and installation blockers prevent pause before claim', async t => {
  for (const reason of ['本机操作正在进行', '程序正在退出', '正在安装更新']) {
    const f = fixture(t); f.control.pauseReason = () => reason; f.offer({ action: 'pause' }); await f.tick();
    assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.pauses, 0); assert.equal(f.calls.results[0].detail, reason);
  }
});

test('lost pause claim is durably consumed and never retries the action', async t => {
  const f = fixture(t); const pending = f.offer({ action: 'pause' });
  f.client.claimCommand = async () => {
    f.calls.claims.push({});
    const independent = new Store(f.dir);
    assert.equal(independent.getMeta(f.control.commandKey(f.control.binding(), pending)).state, 'claiming'); independent.close();
    throw new Error('lost claim');
  };
  await f.tick(); await f.tick();
  assert.equal(f.calls.claims.length, 1); assert.equal(f.calls.pauses, 0); assert.equal(f.calls.results[0].status, 'failed');
});

test('lost pause result is retried without another claim or stop', async t => {
  const f = fixture(t); f.offer({ action: 'pause' }); const original = f.client.commandResult; let failed = false;
  f.client.commandResult = async (...args) => { const result = await original(...args); if (!failed) { failed = true; throw new Error('lost result'); } return result; };
  await f.tick(); f.state.command = null; await f.tick();
  assert.equal(f.calls.pauses, 1); assert.equal(f.calls.claims.length, 1); assert.equal(f.calls.results.length, 2);
  assert.deepEqual(f.calls.results[0], f.calls.results[1]);
});

test('in-flight pause keeps reporting but cannot execute a competing start', async t => {
  const f = fixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const pause = f.control.pause;
  f.control.pause = async guard => { enter(); await gate; await pause(guard); };
  f.offer({ action: 'pause' }); await f.control.sync(); await entered;
  const execution = f.control.execution;
  f.offer(); await f.control.sync();
  assert.equal(f.calls.reports.length, 2); assert.equal(f.calls.claims.length, 1);
  assert.equal(f.calls.starts, 0); assert.equal(f.calls.results.length, 0);
  f.state.command = null; release(); await execution;
  assert.equal(f.calls.pauses, 1); assert.equal(f.calls.results[0].status, 'succeeded');
});

test('pause rejects local operations and changed binding while claiming', async t => {
  for (const change of [f => f.control.invalidate(), f => { f.c.sendAmount = '123'; }, f => { f.c.platformToken = 'changed'; }]) {
    const f = fixture(t); f.offer({ action: 'pause' }); const claim = f.client.claimCommand;
    f.client.claimCommand = async (...args) => { const result = await claim(...args); change(f); return result; };
    await f.tick(); assert.equal(f.calls.pauses, 0); assert.equal(f.calls.starts, 0);
  }
});

test('pause enforces the original monotonic deadline during claim and stop completion', async t => {
  const f = fixture(t); f.offer({ action: 'pause' }); const claim = f.client.claimCommand;
  f.client.claimCommand = async (...args) => { const result = await claim(...args); f.state.clock = 61000; return result; };
  await f.tick(); assert.equal(f.calls.pauses, 0); assert.match(f.calls.results[0].detail, /过期/);
  const g = fixture(t); g.offer({ action: 'pause' }); const pause = g.control.pause;
  g.control.pause = async guard => { await pause(guard); g.state.clock = 61000; };
  await g.tick(); assert.equal(g.calls.pauses, 1); assert.equal(g.calls.results[0].status, 'failed'); assert.match(g.calls.results[0].detail, /过期/);
});

test('pause only succeeds after the callback leaves the engine fully idle', async t => {
  for (const state of [{ state: 'stopping' }, { state: 'stopped', running: true }, { state: 'fault', busy: true }, { state: 'stopped', energyRecovery: {} }]) {
    const f = fixture(t); f.offer({ action: 'pause' }); f.control.pause = async () => Object.assign(f.engine, state);
    await f.tick(); assert.equal(f.calls.results[0].status, 'failed'); assert.match(f.calls.results[0].detail, /尚未完全暂停/);
  }
});

for (const mode of ['simulate', 'live']) test(`server gracefully pauses ${mode} and keeps background confirmation available`, async t => {
  const f = await appFixture(t);
  await f.app.engine.start(mode);
  const confirmationTimer = f.app.engine.confirmationTimer;
  await f.offer({ action: 'pause' }); await f.app.runtimeControl.execution;
  assert.equal(f.results.at(-1).status, 'succeeded'); assert.equal(f.app.engine.state, 'stopped');
  assert.equal(f.app.engine.running, false); assert.equal(f.app.engine.busy, false); assert.equal(f.app.engine.mode, mode);
  assert.equal(f.app.engine.confirmationTimer, confirmationTimer);
  assert.equal(f.chains.reduce((n, chain) => n + chain.signed + chain.broadcasts, 0), 0);
});

for (const state of ['stopped', 'fault']) test(`server pause is idempotent when already ${state}`, async t => {
  const f = await appFixture(t); f.app.engine.state = state;
  await f.offer({ action: 'pause' }); await f.app.runtimeControl.execution;
  assert.equal(f.results.at(-1).status, 'succeeded'); assert.equal(f.app.engine.state, state);
});

test('server pause cancels energy recovery despite a paused policy and retains pending transactions', async t => {
  const f = await appFixture(t), e = f.app.engine;
  e.state = 'energy_wait'; e.mode = 'live'; e.energyRecoveryAllowed = true; e.energyRecovery = {};
  e.energyRecoveryTimer = setTimeout(() => assert.fail('recovery must be cancelled'), 60000);
  const blocked = { ...policy(), enabled: false, low_trx_latched: true, paused_reason: '余额保护' };
  f.client.policy = async () => blocked; f.client.ack = async () => ({ policy: blocked }); await f.app.energyPolicy.sync();
  f.app.store.offer('live', { to: address(3), txid: 'a'.repeat(64), asset: 'TRX', amount: '150' }, linked(), 10);
  const row = f.app.store.next('live'); f.app.store.update(row.id, 'uncertain', { txid: 'b'.repeat(64) });
  await f.offer({ action: 'pause', policy_revision: null }); await f.app.runtimeControl.execution;
  assert.equal(f.results.at(-1).status, 'succeeded'); assert.equal(e.energyRecovery, null); assert.equal(e.energyRecoveryTimer, null);
  assert.equal(e.energyRecoveryAllowed, false); assert.equal(f.app.store.pending()[0].txid, 'b'.repeat(64));
  assert.ok(e.confirmationTimer);
});

test('server remote pause interrupts local startup and waits for its preflight before reporting success', async t => {
  const f = await appFixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const chain = f.app.engine.getChain(linked()), original = chain.preflight.bind(chain);
  chain.preflight = async () => { enter(); await gate; return original(); };
  const start = f.request('/api/start', { mode: 'simulate' }); await entered;
  await f.offer({ action: 'pause' });
  assert.equal(f.results.length, 0); assert.equal(f.app.engine.running, false);
  release(); assert.equal((await start).status, 400); await f.app.runtimeControl.execution;
  assert.equal(f.results.at(-1).status, 'succeeded'); assert.equal(f.app.engine.running, false); assert.equal(f.app.engine.busy, false);
  assert.equal(f.chains.reduce((n, item) => n + item.signed + item.broadcasts, 0), 0);
});

test('HTTP start cannot race a remote pause while its final stop is still settling', async t => {
  const f = await appFixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const stop = f.app.engine.stopAndWait.bind(f.app.engine);
  f.app.engine.stopAndWait = async () => { await stop(); enter(); await gate; };
  await f.offer({ action: 'pause' }); await entered;
  assert.equal(f.app.engine.state, 'stopped'); assert.equal(f.results.length, 0);
  const response = await f.request('/api/start', { mode: 'simulate' });
  assert.equal(response.status, 400); assert.match((await response.json()).error, /等待当前处理/);
  release(); await f.app.runtimeControl.execution;
  assert.equal(f.app.engine.running, false); assert.equal(f.results.at(-1).status, 'failed');
  assert.match(f.results.at(-1).detail, /本机操作已变化/);
});

test('closing while remote pause settles cannot acknowledge a stale success or restart', async t => {
  const f = await appFixture(t); let enter, release;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const stop = f.app.engine.stopAndWait.bind(f.app.engine); let calls = 0;
  f.app.engine.stopAndWait = async () => { await stop(); if (++calls === 1) { enter(); await gate; } };
  await f.offer({ action: 'pause' }); await entered;
  const closing = f.app.close(); release(); await closing;
  assert.equal(f.app.engine.running, false); assert.equal(f.results.at(-1).status, 'failed');
});

test('old runtime servers accept the legacy handshake and one same-sequence fallback, then bounded probes recover capabilities', async t => {
  const f = fixture(t); let modern = false;
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    if (!modern && Object.hasOwn(report, 'supported_actions')) throw Object.assign(new Error('unknown field'), { status: 422 });
    return { server_time: new Date().toISOString() };
  };
  await f.tick(); await f.tick(); await f.tick();
  assert.deepEqual(f.calls.reports.map(r => [r.sequence, Boolean(r.supported_actions)]), [[1, false], [2, true], [2, false], [3, false]]);
  assert.equal(f.control.error, '');
  const probe = f.calls.reports[1], fallback = { ...probe, config_fingerprint: f.calls.reports[2].config_fingerprint }; delete fallback.supported_actions;
  assert.notEqual(probe.config_fingerprint, fallback.config_fingerprint);
  assert.deepEqual(f.calls.reports[2], fallback);
  const legacyFingerprint = fallback.config_fingerprint;
  f.state.clock = 60000; await f.tick();
  assert.deepEqual(f.calls.reports.slice(-2).map(r => [r.sequence, Boolean(r.supported_actions)]), [[4, true], [4, false]]);
  assert.equal(f.calls.reports.at(-1).config_fingerprint, legacyFingerprint);
  modern = true; f.state.clock = 120000; await f.tick(); await f.tick();
  assert.deepEqual(f.calls.reports.slice(-2).map(r => [r.sequence, Boolean(r.supported_actions)]), [[5, true], [6, true]]);
});

test('lost capability acceptance retries identical reports and never falls back on network failure', async t => {
  const f = fixture(t); await f.tick(); let lost = true;
  const original = f.client.runtime;
  f.client.runtime = async report => {
    const result = await original(report);
    if (lost) { lost = false; throw new Error('response lost after acceptance'); }
    return result;
  };
  await f.tick(); f.c.sendAmount = '177'; await f.tick();
  assert.deepEqual(f.calls.reports[1], f.calls.reports[2]);
  assert.deepEqual(f.calls.reports[2].supported_actions, ['start_live', 'pause']);
  assert.equal(f.calls.reports[2].sequence, 2); assert.equal(f.control.error, '');
});

test('rollback after a lost capability response uses a fresh legacy sequence instead of rewriting the accepted report', async t => {
  const f = fixture(t); await f.tick(); let phase = 'lost';
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    if (phase === 'lost') { phase = 'rollback'; throw new Error('response lost after acceptance'); }
    if (report.supported_actions) throw Object.assign(new Error('unknown field'), { status: 422 });
    return { server_time: new Date().toISOString() };
  };
  await f.tick(); await f.tick();
  assert.deepEqual(f.calls.reports[1], f.calls.reports[2]);
  assert.equal(f.calls.reports[3].sequence, 3); assert.equal(f.calls.reports[3].supported_actions, undefined);
  assert.equal(f.control.error, '');
});

test('lost legacy fallback response retries its exact body even when capabilities become available', async t => {
  const f = fixture(t); await f.tick(); let lost = true;
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    if (report.supported_actions) throw Object.assign(new Error('unknown field'), { status: 422 });
    if (lost) { lost = false; throw new Error('legacy accepted but response lost'); }
    return { server_time: new Date().toISOString() };
  };
  await f.tick(); f.state.clock = 60000; f.c.sendAmount = '178'; await f.tick();
  assert.deepEqual(f.calls.reports[2], f.calls.reports[3]);
  assert.equal(f.calls.reports[3].sequence, 2); assert.equal(f.calls.reports[3].supported_actions, undefined);
  assert.equal(f.control.error, '');
});

test('unrelated validation failures never loop and never repeatedly change a legacy report', async t => {
  const f = fixture(t); await f.tick();
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    throw Object.assign(new Error('invalid sequence'), { status: 422 });
  };
  await f.tick(); assert.equal(f.calls.reports.length, 3); assert.match(f.control.error, /invalid sequence/);
  await f.tick(); assert.equal(f.calls.reports.length, 4); assert.deepEqual(f.calls.reports[2], f.calls.reports[3]);
});

test('changing a binding resets legacy negotiation and begins again with sequence one', async t => {
  const f = fixture(t); await f.tick(); await f.tick();
  f.c.platformToken = 'new-binding-token'; await f.tick(); await f.tick();
  assert.deepEqual(f.calls.reports.slice(-2).map(r => [r.sequence, Boolean(r.supported_actions)]), [[1, false], [2, true]]);
  assert.notEqual(f.calls.reports[0].instance_id, f.calls.reports[2].instance_id);
});

test('server rollback cannot reinterpret a queued pause as live start after the device naturally stops', async t => {
  const f = fixture(t); Object.assign(f.engine, { state: 'running', running: true, busy: true, mode: 'simulate' });
  await f.tick(); await f.tick();
  const oldReport = f.calls.reports.at(-1);
  let row = command(oldReport, { action: 'pause' });
  let cancelled = 0;
  // v1.1.9 cancels mismatched fingerprints before selecting queued commands,
  // but its command_json hardcodes start_live regardless of the stored action.
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    if (report.supported_actions) throw Object.assign(new Error('old schema'), { status: 422 });
    if (row.status === 'queued' && row.config_fingerprint !== report.config_fingerprint) { row.status = 'cancelled'; cancelled++; }
    return { server_time: new Date().toISOString(), command: row.status === 'queued' ? { ...row, action: 'start_live' } : null };
  };
  f.client.claimCommand = async () => {
    f.calls.claims.push({}); row.status = 'claimed';
    return { execute: true, command: { ...row, action: 'start_live' }, server_time: new Date().toISOString() };
  };
  // A run limit or normal completion does not invalidate the config fingerprint.
  Object.assign(f.engine, { state: 'stopped', running: false, busy: false });
  assert.equal(f.control.configFingerprint(), oldReport.config_fingerprint);
  await f.tick();
  assert.equal(cancelled, 1); assert.equal(row.status, 'cancelled');
  assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0); assert.equal(f.calls.pauses, 0);
  assert.notEqual(f.control.configFingerprint(), oldReport.config_fingerprint);
  // Only a new user confirmation against the post-downgrade report can start.
  row = command(f.calls.reports.at(-1));
  await f.tick();
  assert.equal(f.calls.starts, 1); assert.equal(f.calls.claims.length, 1); assert.equal(f.calls.results.at(-1).status, 'succeeded');
});

test('a lost capability probe on a legacy connection also invalidates old pause permissions before rollback fallback', async t => {
  const f = fixture(t); let upgraded = false, row = null, acceptedFingerprint;
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    if (report.supported_actions) {
      if (upgraded) {
        upgraded = false; acceptedFingerprint = report.config_fingerprint;
        row = command(report, { action: 'pause' });
        throw new Error('new server accepted capability but response was lost before rollback');
      }
      throw Object.assign(new Error('old schema'), { status: 422 });
    }
    if (row?.status === 'queued' && row.config_fingerprint !== report.config_fingerprint) row.status = 'cancelled';
    return { server_time: new Date().toISOString(), command: row?.status === 'queued' ? { ...row, action: 'start_live' } : null };
  };
  await f.tick(); await f.tick();
  const legacyFingerprint = f.control.configFingerprint();
  upgraded = true; f.state.clock = 60000; await f.tick();
  const uncertainReport = f.calls.reports.at(-1);
  assert.equal(acceptedFingerprint, legacyFingerprint);
  await f.tick();
  assert.deepEqual(f.calls.reports.at(-2), uncertainReport);
  assert.equal(f.calls.reports.at(-1).sequence, uncertainReport.sequence + 1);
  assert.notEqual(f.control.configFingerprint(), legacyFingerprint);
  assert.equal(row.status, 'cancelled'); assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0);
});

test('a downgraded server returning an uncancelled old pause as start_live is rejected by the client too', async t => {
  const f = fixture(t); await f.tick(); await f.tick();
  const stale = command(f.calls.reports.at(-1), { action: 'start_live' });
  f.client.runtime = async report => {
    f.calls.reports.push(structuredClone(report));
    if (report.supported_actions) throw Object.assign(new Error('old schema'), { status: 422 });
    return { server_time: new Date().toISOString(), command: stale };
  };
  await f.tick();
  assert.equal(f.calls.claims.length, 0); assert.equal(f.calls.starts, 0); assert.equal(f.calls.results.at(-1).status, 'failed');
});
