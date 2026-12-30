'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { recordFault, readFaultSummary, installFaultMonitor } = require('../src/fault-log');
const { collectDiagnostics } = require('../src/diagnostics');

function files(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-fault-')), dataDir = path.join(root, 'data');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, dataDir, file: path.join(dataDir, 'faults.jsonl'), archive: path.join(dataDir, 'faults.1.jsonl') };
}

test('the independent journal can record a real SQLite write failure and an exit while application logs are unavailable', async t => {
  const { root, dataDir, file } = files(t);
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA query_only=ON');
  assert.throws(() => db.exec('CREATE TABLE blocked(x)'), error => {
    assert.equal(recordFault(dataDir, { phase: 'scan', error }), true);
    return error.errcode === 8;
  });
  db.close();
  recordFault(dataDir, { phase: 'backend-exit', code: -1073741819, signal: 'SIGSEGV' });
  recordFault(dataDir, { phase: 'recovery', reason: 'retry', attempt: 1 });
  recordFault(dataDir, { phase: 'recovery', reason: 'resumed', attempt: 1 });
  const store = { diagnosticLogs() { throw new Error('private store error'); } };
  const report = await collectDiagnostics({ root, dataDir, store });
  assert.match(report, /区块扫描 SQLITE_READONLY/);
  assert.match(report, /后台异常退出 退出码 -1073741819 \(0xc0000005\) 信号 SIGSEGV/);
  assert.match(report, /准备重启 第 1 次/);
  assert.match(report, /已恢复投放 第 1 次/);
  assert.match(report, /本地运行日志暂不可读/);
  assert.doesNotMatch(report, /private store error|CREATE TABLE/);
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 4);
});

test('fatal monitor preserves Node termination for a throw and a rejected promise, and never writes raw errors', t => {
  const { dataDir, file } = files(t);
  const before = process.listenerCount('uncaughtExceptionMonitor');
  const uninstall = installFaultMonitor(dataDir);
  assert.equal(process.listenerCount('uncaughtExceptionMonitor'), before + 1);
  uninstall();
  assert.equal(process.listenerCount('uncaughtExceptionMonitor'), before);
  for (const failure of ["throw new RangeError('private-throw')", "Promise.reject(new Error('private-rejection'))"]) {
    const child = spawnSync(process.execPath, ['--unhandled-rejections=throw', '-e',
      "require('./src/fault-log').installFaultMonitor(process.argv[1]);" + failure, dataDir],
    { cwd: path.resolve(__dirname, '..'), stdio: 'ignore', windowsHide: true, timeout: 10000 });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
  }
  const summary = readFaultSummary(dataDir);
  assert.equal(summary.length, 2);
  assert.match(summary[0], /未捕获异常 同步或回调异常 RangeError/);
  assert.match(summary[1], /未捕获异常 未处理的异步错误 Error/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-|node:|\[eval\]/);
});

test('only known error tags and internal source locations reach disk or an uploaded summary', async t => {
  const { root, dataDir, file } = files(t);
  const privateText = 'private-value/?token=user-token';
  const error = { name: privateText, code: privateText, message: privateText, cause: { code: 'ETIMEDOUT' },
    stack: 'Error: ' + privateText + '\n    at ' + privateText + '\n    at work (' + path.resolve(__dirname, '../src/store.js') + ':405:13)' };
  assert.equal(recordFault(dataDir, { phase: 'confirm', error, stderr: privateText, reason: privateText,
    code: privateText, attempt: privateText, signal: privateText }), true);
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /private-|token|\.js[\\/]|Users|Documents|https?:/);
  assert.match(readFaultSummary(dataDir)[0], /交易核查 ETIMEDOUT store.js:405/);
  const compromised = { ...JSON.parse(raw), reason: privateText, file: privateText, version: privateText,
    code: privateText, error: privateText, signal: privateText, attempt: privateText, extra: privateText };
  fs.appendFileSync(file, [compromised, { ...compromised, phase: 'constructor' }, { ...compromised, time: privateText }]
    .map(row => JSON.stringify(row)).join('\n') + '\n{"unfinished":');
  const report = await collectDiagnostics({ root, dataDir, store: { diagnosticLogs: () => [] } });
  assert.match(report, /ETIMEDOUT store.js:405/);
  assert.doesNotMatch(report, /private-|token|constructor|unfinished/);
  assert.equal(readFaultSummary(dataDir).length, 2);
});

test('a full, invalid or linked destination cannot throw into the caller or overwrite unrelated files', t => {
  const { root, dataDir, file, archive } = files(t);
  const unrelated = path.join(root, 'unrelated');
  fs.writeFileSync(unrelated, 'private unrelated file');
  assert.equal(recordFault(unrelated, { phase: 'backend-exit', code: 1 }), false);
  fs.mkdirSync(dataDir);
  fs.linkSync(unrelated, file);
  assert.equal(recordFault(dataDir, { phase: 'fatal', error: new Error('anything') }), false);
  assert.deepEqual(readFaultSummary(dataDir), []);
  fs.unlinkSync(file);
  fs.linkSync(unrelated, archive);
  fs.writeFileSync(file, 'x'.repeat(33000));
  assert.equal(recordFault(dataDir, { phase: 'backend-exit', code: 1 }), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'private unrelated file');
  assert.deepEqual(readFaultSummary(dataDir), []);
});

test('rotation bounds both files and retains the exit and blocked recovery through repeated engine faults', async t => {
  const { root, dataDir, archive, file } = files(t);
  for (let i = 0; i < 3; i++) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(32700));
    assert.equal(recordFault(dataDir, { phase: 'backend-exit', code: 1 }), true);
    assert.ok(fs.existsSync(archive));
  }
  recordFault(dataDir, { phase: 'recovery', reason: 'pending' });
  recordFault(dataDir, { phase: 'recovery', reason: 'blocked' });
  const hostile = { get stack() { throw new Error('hidden'); }, get code() { throw new Error('hidden'); } };
  for (let i = 0; i < 50; i++) assert.equal(recordFault(dataDir, { phase: 'cleanup', error: hostile }), true);
  assert.equal(fs.readdirSync(dataDir).length, 2);
  for (const pathName of [file, archive]) assert.ok(fs.statSync(pathName).size <= 32768);
  const report = await collectDiagnostics({ root, dataDir, store: { diagnosticLogs: () => [] } });
  assert.match(report, /退出码 1/);
  assert.match(report, /待核查交易/);
  assert.match(report, /恢复被阻止/);
  assert.doesNotMatch(report, /hidden|xxxxxx/);
  assert.ok(Buffer.byteLength(report) <= 65536);
});
