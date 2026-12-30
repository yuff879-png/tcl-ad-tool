'use strict';
// This path also runs inside uncaughtExceptionMonitor. Use only bounded,
// synchronous file I/O, never the store, the network or an application logger.
const fs = require('node:fs');
const path = require('node:path');
const { version: VERSION } = require('../package.json');

const CURRENT = 'faults.jsonl', PREVIOUS = 'faults.1.jsonl';
const LIMIT = 32768;
const PHASES = {
  'backend-exit': '后台异常退出', 'backend-error': '后台进程错误', startup: '后台启动',
  recovery: '后台恢复', desktop: '桌面进程', fatal: '未捕获异常', engine: '投放引擎',
  scan: '区块扫描', send: '发送任务', watch: '监听入库', confirm: '交易核查',
  'energy-recovery': '能量恢复', cleanup: '任务清理', log: '保存日志', start: '投放启动',
};
const REASONS = {
  retry: '准备重启', exhausted: '达到重启上限', resumed: '已恢复投放', blocked: '恢复被阻止',
  pending: '待核查交易', changed: '配置已变化', cancelled: '已取消恢复', timeout: '等待超时',
  storage: '本地存储异常', unavailable: '服务不可用',
  uncaughtException: '同步或回调异常', unhandledRejection: '未处理的异步错误',
};
const SIGNALS = new Set(['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV', 'SIGINT', 'SIGHUP', 'SIGBREAK', 'SIGILL', 'SIGBUS']);
const SQLITE = {
  5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 7: 'SQLITE_NOMEM', 8: 'SQLITE_READONLY',
  10: 'SQLITE_IOERR', 11: 'SQLITE_CORRUPT', 13: 'SQLITE_FULL', 14: 'SQLITE_CANTOPEN',
  19: 'SQLITE_CONSTRAINT', 26: 'SQLITE_NOTADB',
};
const ERRORS = new Set([...Object.values(SQLITE), 'ERR_SQLITE_ERROR', 'ERR_SQLITE_NOT_OPEN',
  'ERR_SQLITE_MISUSE', 'ERR_WORKER_OUT_OF_MEMORY', 'ERR_OUT_OF_RANGE', 'ERR_INVALID_ARG_TYPE',
  'ENOMEM', 'ENOSPC', 'EPERM', 'EACCES', 'EBUSY', 'EIO', 'EROFS', 'EMFILE', 'ENOENT',
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE',
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AbortError', 'TimeoutError']);
const SOURCES = new Set([
  'server.js', 'engine.js', 'store.js', 'chain.js', 'trc10.js', 'manual-batches.js', 'manual-retry.js',
  'config.js', 'pool.js', 'pool-vault.js', 'node-access.js', 'energy-policy.js', 'dispatch-queue.js',
  'delivery-retry.js', 'delivery-reporter.js', 'rental-client.js', 'runtime-control.js', 'statistics.js',
  'statistics-service.js', 'statistics-worker.js', 'instance.js', 'diagnostics.js', 'updater.js',
  'desktop-control.js', 'desktop/main.js', 'desktop/responsiveness.js', 'desktop-launch.js',
  'crash-recovery.js', 'desktop/backend-restart.js',
]);

function errorClass(error) {
  if (!error) return;
  // node:sqlite uses ERR_SQLITE_ERROR for several failures. The low byte
  // of the extended result code identifies the primary SQLite failure.
  if (error.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode)) return SQLITE[error.errcode & 255] || error.code;
  if (ERRORS.has(error.code)) return error.code;
  if (ERRORS.has(error.cause?.code)) return error.cause.code;
  return ERRORS.has(error.name) ? error.name : 'Error';
}

function location(error) {
  // Retain only a known source filename and a line number, never the
  // exception text, surrounding directory, stack frame or function name.
  if (typeof error?.stack !== 'string') return;
  const prefix = __dirname.replaceAll('\\', '/') + '/';
  for (const frame of error.stack.slice(0, 8192).replaceAll('\\', '/').split('\n')) {
    const start = frame.lastIndexOf(prefix);
    if (start < 0 || !/^\s+at /.test(frame)) continue;
    const match = /^([a-z/-]+\.js):([1-9]\d{0,4}):\d{1,5}\)?$/.exec(frame.slice(start + prefix.length));
    if (match && SOURCES.has(match[1])) return { file: match[1], line: Number(match[2]) };
  }
}

function known(table, name) { return typeof name === 'string' && Object.hasOwn(table, name); }
function exitCode(code) { return Number.isInteger(code) && code >= -2147483648 && code <= 4294967295; }
function attemptNumber(n) { return Number.isInteger(n) && n >= 1 && n <= 99; }
function regularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('故障日志文件无效');
  return stat;
}
function verifiedFile(file, flags, before, action) {
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (before && (stat.dev !== before.dev || stat.ino !== before.ino))) return;
    return action(fd, stat);
  } finally { fs.closeSync(fd); }
}

function recordFault(dataDir, event) {
  try {
    const { phase, reason, code, signal, attempt, error } = event;
    const row = { time: new Date().toISOString(), version: VERSION, phase: known(PHASES, phase) ? phase : 'engine' };
    if (known(REASONS, reason)) row.reason = reason;
    if (exitCode(code)) row.code = code;
    if (SIGNALS.has(signal)) row.signal = signal;
    if (attemptNumber(attempt)) row.attempt = attempt;
    // User-defined error properties may themselves throw. Keep the lifecycle
    // record even when no details can be obtained safely.
    try { row.error = errorClass(error); } catch {}
    try { Object.assign(row, location(error)); } catch {}
    const bytes = Buffer.from(JSON.stringify(row) + '\n');
    const file = path.join(dataDir, CURRENT), archive = path.join(dataDir, PREVIOUS);
    fs.mkdirSync(dataDir, { recursive: true });
    let before = regularFile(file);
    if (before && before.size + bytes.length > LIMIT) {
      regularFile(archive);
      fs.renameSync(file, archive);
      before = undefined;
    }
    return verifiedFile(file, before ? 'a' : 'ax', before, (fd, stat) =>
      stat.size + bytes.length <= LIMIT && fs.writeSync(fd, bytes) === bytes.length) === true;
  } catch { return false; }
}

function installFaultMonitor(dataDir) {
  // Unlike uncaughtException/unhandledRejection listeners, this never
  // suppresses Node's default termination of an unsafe process.
  const monitor = (error, origin) => recordFault(dataDir, { phase: 'fatal', error, reason: origin });
  process.on('uncaughtExceptionMonitor', monitor);
  return () => process.off('uncaughtExceptionMonitor', monitor);
}

function describe(row) {
  // Files can be replaced after writing. Validate every field a second time
  // before including it in an administrator-requested upload.
  if (!row || !known(PHASES, row.phase) || typeof row.time !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.time)
    || !Number.isFinite(Date.parse(row.time))) return;
  const parts = [row.time];
  if (typeof row.version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(row.version)) parts.push('TCL ' + row.version);
  parts.push(PHASES[row.phase]);
  if (known(REASONS, row.reason)) parts.push(REASONS[row.reason]);
  if (attemptNumber(row.attempt)) parts.push('第 ' + row.attempt + ' 次');
  if (exitCode(row.code)) parts.push('退出码 ' + row.code + (row.code < 0 || row.code > 255 ? ' (0x' + (row.code >>> 0).toString(16) + ')' : ''));
  if (SIGNALS.has(row.signal)) parts.push('信号 ' + row.signal);
  if (ERRORS.has(row.error)) parts.push(row.error);
  if (SOURCES.has(row.file) && Number.isInteger(row.line) && row.line > 0 && row.line <= 99999) parts.push(row.file + ':' + row.line);
  return parts.join(' ');
}

function readFaultSummary(dataDir) {
  const rows = [];
  for (const name of [PREVIOUS, CURRENT]) {
    try {
      const file = path.join(dataDir, name), before = regularFile(file);
      if (!before || before.size > LIMIT) continue;
      verifiedFile(file, 'r', before, (fd, stat) => {
        if (stat.size > LIMIT) return;
        const bytes = Buffer.alloc(stat.size), size = fs.readSync(fd, bytes, 0, bytes.length, 0);
        for (const line of bytes.toString('utf8', 0, size).split('\n')) {
          if (!line || line.length > 512) continue;
          try {
            const row = JSON.parse(line), text = describe(row);
            if (text) rows.push({ phase: row.phase, text });
          } catch { /* Skip an incomplete append without losing other records. */ }
        }
      });
    } catch { /* A missing or locked file must not suppress other diagnostics. */ }
  }
  // Repeated engine errors should not hide the last exit and its restart outcome.
  const recent = new Set(rows.slice(-16));
  for (const phase of ['fatal', 'backend-exit', 'backend-error', 'recovery']) {
    for (const row of rows.filter(entry => entry.phase === phase).slice(-3)) recent.add(row);
  }
  return rows.filter(row => recent.has(row)).map(row => row.text);
}

module.exports = { recordFault, installFaultMonitor, readFaultSummary };
