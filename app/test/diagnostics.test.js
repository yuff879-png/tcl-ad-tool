'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { collectDiagnostics } = require('../src/diagnostics');
const { RentalClient } = require('../src/rental-client');
const { RuntimeControl } = require('../src/runtime-control');
const { Store } = require('../src/store');
const { address, config } = require('./fixtures');

const SERVER_TIME = '2026-12-11T05:27:00.520124Z';
function files() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-diagnostics-')), dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  return { root, dataDir };
}
function cleanup(t, root, store, control) {
  t.after(async () => {
    await control?.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
}

test('diagnostics extracts only safe events and structured install facts from explicit sources', async t => {
  const { root, dataDir } = files(), store = new Store(dataDir);
  cleanup(t, root, store);
  const secrets = ['never-forward-raw-http-body', 'C:\\Users\\RealCustomer\\Downloads', 'https://private.example/path?token=value',
    'session-value', 'Bearer unknown-token', 'BASIC_auth_value', 'a'.repeat(64), 'unrelated-file-marker', 'preserved-wallet-marker', address(1)];
  const unsafe = `HTTP data ${secrets.join(' | ')}`;
  store.log('warn', '远程升级未完成：EPERM ' + unsafe);
  store.log('info', '已验证更新包，即将退出并安装；更新后保持暂停 ' + unsafe);
  store.log('error', unsafe);
  store.log('malicious-level-' + secrets[0], '桌面窗口启动超时');
  fs.writeFileSync(path.join(root, 'startup-error.log'), `${SERVER_TIME} 桌面窗口启动超时 ${unsafe}\n${SERVER_TIME} ${unsafe}\n`);
  fs.writeFileSync(path.join(dataDir, 'desktop-error.log'), `${SERVER_TIME} Renderer exited: crashed\n    at ${unsafe}\n`);
  fs.writeFileSync(path.join(dataDir, 'config.json'), unsafe);
  fs.writeFileSync(path.join(dataDir, 'pool-vault.json'), unsafe);
  fs.writeFileSync(path.join(root, 'unrelated.log'), `${SERVER_TIME} 另一个更新仍在进行 ${unsafe}`);
  fs.writeFileSync(path.join(dataDir, 'update-result.json'), JSON.stringify({ ok: false, version: '1.3.17', runningVersion: unsafe,
    reopened: false, rollback: 'restored', time: SERVER_TIME, changedFiles: 12, backupDir: unsafe, runId: unsafe,
    message: '旧程序尚未退出，本次更新未安装，请退出后重试 ' + unsafe, progressError: unsafe,
    privateKey: unsafe, payload: { wallet: unsafe } }));
  const report = await collectDiagnostics({ store, root, dataDir });
  for (const marker of ['远程升级未完成', 'EPERM', '已验证更新包', '桌面或后台启动超时', '桌面渲染进程无响应或退出',
    '安装未完成', '目标版本 1.3.17', '回滚 restored', '记录时间 2026-12-11T05:27:00.520Z', '变更文件 12 个', '安装进度显示存在异常']) {
    assert.ok(report.includes(marker), marker);
  }
  for (const secret of [...secrets, 'HTTP data', '其他更新占用安装锁', 'runId', 'backupDir', 'privateKey']) assert.ok(!report.includes(secret), secret);
});

test('diagnostics limits SQLite messages, stored rows, and local file source reads', async t => {
  const { root, dataDir } = files(), store = new Store(dataDir);
  cleanup(t, root, store);
  store.log('warn', '拒绝重复安装或降级');
  for (let i = 0; i < 150; i++) store.log('warn', '远程升级未完成：' + 'x'.repeat(3200) + 'EACCES');
  fs.writeFileSync(path.join(root, 'startup-error.log'), `${SERVER_TIME} 更新签名校验失败\n` + 'x'.repeat(17000) + `\n${SERVER_TIME} 旧版窗口仍在运行\n`);
  fs.writeFileSync(path.join(dataDir, 'update-result.json'), JSON.stringify({ ok: false, message: '语法检查失败', payload: 'y'.repeat(17000) }));
  const report = await collectDiagnostics({ store, root, dataDir });
  assert.match(report, /未读到安装结果/);
  assert.match(report, /旧程序未退出或旧版窗口仍在运行/);
  assert.doesNotMatch(report, /更新签名或清单校验失败|拒绝重复安装或降级|安装后的运行环境或语法检查失败|EACCES/);
  assert.equal(report.match(/远程升级未完成/g)?.length, 150);
});

test('a linked file cannot substitute for an installation diagnostic source', async t => {
  const { root, dataDir } = files(), store = new Store(dataDir);
  cleanup(t, root, store);
  const unrelated = path.join(root, 'unrelated.json');
  fs.writeFileSync(unrelated, JSON.stringify({ ok: false, message: '另一个更新仍在进行' }));
  fs.linkSync(unrelated, path.join(dataDir, 'update-result.json'));
  const report = await collectDiagnostics({ store, root, dataDir });
  assert.match(report, /未读到安装结果/);
  assert.doesNotMatch(report, /其他更新占用安装锁/);
});

function controlFixture(t, collect) {
  const { root, dataDir } = files(), store = new Store(dataDir);
  const settings = config({ energyTransport: 'platform', platformUrl: 'https://energy.example', platformWallet: address(1),
    platformDeviceId: 'bound-device', platformToken: 'fixture-token' });
  const engine = { state: 'running', mode: 'live', running: true, busy: true, log() {}, energyPolicy: { requireMode: () => 'local' } };
  const calls = { reports: [], results: [], stop: 0, start: 0 };
  const state = { clock: 0, offer: null, command: null, failures: [] };
  const client = {
    async runtime(report) {
      calls.reports.push(report);
      state.clock += state.slowHeartbeat || 0;
      return { server_time: SERVER_TIME, diagnostic_request: state.offer, command: state.command };
    },
    async diagnosticResult(id, payload, signal) {
      calls.results.push({ id, payload, signal });
      const failure = state.failures.shift();
      if (failure) throw failure;
      return { id };
    },
    async claimCommand() { return { command: state.command, server_time: SERVER_TIME, execute: true }; },
    async commandResult() {},
  };
  const control = new RuntimeControl(store, () => settings, engine, { factory: () => client, monotonic: () => state.clock,
    collectDiagnostics: collect,
    pause: async guard => { guard(); calls.stop++; Object.assign(engine, { state: 'stopped', busy: false, running: false }); },
    startLive: async () => calls.start++ });
  const offer = (extra = {}) => state.offer = { id: crypto.randomUUID(), instance_id: control.instanceId,
    expires_at: '2026-12-11T05:29:00.520124Z', ...extra };
  const tick = async () => { await control.sync(); await control.diagnostics.upload; };
  cleanup(t, root, store, control);
  return { control, settings, client, engine, calls, state, offer, tick };
}

test('absent, expired, malformed, or foreign diagnostic requests have no side effects', async t => {
  let collections = 0;
  const f = controlFixture(t, () => { collections++; return 'should not collect'; });
  await f.tick();
  for (const offer of [{ id: '../../runtime' }, { instance_id: crypto.randomUUID() }, { expires_at: '2026-12-11T05:27:00.520124Z' },
    { expires_at: '2026-12-11T05:29:01Z' }, { expires_at: 'Tomorrow' }]) {
    f.offer(offer); await f.tick();
  }
  f.offer(); f.state.slowHeartbeat = 120000;
  await f.tick();
  assert.equal(collections, 0); assert.equal(f.calls.results.length, 0);
  assert.equal(f.engine.running, true);
  assert.equal(f.calls.stop, 0); assert.equal(f.calls.start, 0);
  assert.ok(f.calls.reports.every(report => !Object.hasOwn(report, 'diagnostic_request')));
});

test('diagnostics retries a transient loss with an immutable capped UTF-8 result, then dedupes', async t => {
  let collections = 0;
  const f = controlFixture(t, () => { collections++; return '中'.repeat(23000) + collections; });
  const request = f.offer();
  f.state.failures = [new Error('reply lost'), Object.assign(new Error('temporarily unavailable'), { status: 503 })];
  await f.tick(); await f.tick(); await f.tick(); await f.tick();
  assert.equal(collections, 1); assert.equal(f.calls.results.length, 3);
  assert.ok(f.calls.results.every(call => call.id === request.id && call.payload === f.calls.results[0].payload));
  const payload = f.calls.results[0].payload;
  assert.equal(payload.status, 'succeeded'); assert.equal(payload.instance_id, f.control.instanceId);
  assert.equal(Buffer.byteLength(payload.content, 'utf8'), 65535);
  assert.match(payload.content, /^中+$/u);
  assert.equal(f.engine.state, 'running'); assert.equal(f.calls.stop, 0); assert.equal(f.calls.start, 0);
});

test('expiry and final HTTP rejection stop upload retries and failed collection leaks no exception', async t => {
  const f = controlFixture(t, () => { throw new Error('authorization secret not for server'); });
  f.offer(); f.state.failures = [Object.assign(new Error('rejected'), { status: 409 })];
  await f.tick(); await f.tick();
  assert.equal(f.calls.results.length, 1);
  assert.deepEqual(f.calls.results[0].payload, { status: 'failed', instance_id: f.control.instanceId });
  f.offer(); f.state.failures = [new Error('offline')];
  await f.tick(); f.state.clock = 120000;
  f.state.slowHeartbeat = 120000;
  await f.tick();
  assert.equal(f.calls.results.length, 2);
});

test('diagnostic upload cannot hold a heartbeat or control command', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = controlFixture(t, () => gate);
  f.offer();
  f.state.command = { id: crypto.randomUUID(), action: 'pause', instance_id: f.control.instanceId,
    config_fingerprint: f.control.configFingerprint(), created_at: '2026-12-11T05:26:59Z', expires_at: '2026-12-11T05:27:50Z' };
  try {
    await f.control.sync(); await f.control.execution;
    assert.equal(f.engine.running, false); assert.equal(f.calls.stop, 1);
    f.state.command = null;
    await f.control.sync();
    assert.equal(f.calls.reports.length, 2);
    assert.equal(f.calls.results.length, 0);
  } finally { release('safe summary'); await f.control.diagnostics.upload; }
  assert.equal(f.calls.results.length, 1); assert.equal(f.calls.start, 0);
});

test('binding and process changes invalidate a diagnostic still being assembled', async t => {
  let release;
  const f = controlFixture(t, () => new Promise(resolve => { release = resolve; }));
  const oldInstance = f.offer().instance_id;
  await f.control.sync();
  const oldUpload = f.control.diagnostics.upload;
  f.settings.platformToken = 'new-bound-token';
  await f.control.sync();
  assert.notEqual(f.control.instanceId, oldInstance);
  release('old binding summary');
  await oldUpload;
  assert.equal(f.calls.results.length, 0);
});

test('diagnostic POST is authenticated and checks the provided signal and non-JSON rejection', async () => {
  const controller = new AbortController();
  const client = new RentalClient('https://energy.example', 'fixture-token', { fetch: async (url, request) => {
    assert.match(url, /^https:\/\/energy\.example\/api\/energy\/device\/diagnostics\//);
    assert.equal(request.method, 'POST'); assert.equal(request.headers.Authorization, 'Bearer fixture-token');
    assert.equal(request.redirect, 'error'); assert.equal(request.signal.aborted, false);
    controller.abort(); assert.equal(request.signal.aborted, true);
    return new Response('reject', { status: 403 });
  } });
  await assert.rejects(client.diagnosticResult(crypto.randomUUID(), { instance_id: crypto.randomUUID(), status: 'failed' }, controller.signal),
    error => error.status === 403);
});
