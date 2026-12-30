'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { readFaultSummary } = require('./fault-log');
const { version: VERSION } = require('../package.json');

const MAX_BYTES = 65536;
const REQUEST_TTL_MS = 120000;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const LEVELS = new Set(['info', 'success', 'warn', 'error']);
const ROLLBACKS = new Set(['restored', 'not-needed', 'failed']);
const EVENTS = [
  ['已验证更新包，即将退出并安装', '已验证更新包，旧程序正在退出'],
  ['投放工作台已就绪', '投放后台已启动'],
  ['正式投放已启动', '正式投放已启动'],
  ['模拟监听已启动', '模拟监听已启动'],
  ['正在暂停', '正在暂停投放'],
  ['任务已暂停', '投放已暂停'],
  ['能量不足，已暂停', '能量不足，已暂停'],
  ['能量已恢复至', '能量已恢复'],
  ['后台最终确认暂不可用', '后台交易确认暂不可用'],
  ['平台提交结果未确定', '平台提交待核查'],
  ['扫描暂不可用', '扫描暂不可用'],
  ['资源刷新失败', '资源刷新失败'],
  ['已按平台确认暂停任务', '远程暂停已完成'],
  ['已按平台确认启动正式投放', '远程启动已完成'],
];

// This is an allowlist of descriptions, not a scrub-and-forward filter. Logs
// can contain arbitrary errors, headers, bodies, credentials and wallet data.
const REASONS = [
  [/旧程序尚未退出|旧版窗口仍在运行/u, '旧程序未退出或旧版窗口仍在运行'],
  [/另一个更新仍在进行/u, '其他更新占用安装锁'],
  [/签名更新通道当前未提供所选版本/u, '签名更新通道未提供所选版本'],
  [/更新签名校验失败|清单格式无效|清单内容无效/u, '更新签名或清单校验失败'],
  [/更新包(?:再次)?校验失败|已下载文件缺失或校验失败|包内版本不符/u, '更新包完整性或版本校验失败'],
  [/更新下载(?:地址不受信任|重定向无效|重定向过多)|更新文件超过允许大小/u, '更新下载目标或文件大小不符合限制'],
  [/更新下载(?:已停滞|连接中断|数据中断)|更新文件长度校验未完成/u, '更新下载停滞或断线，已保留下载缓存'],
  [/更新响应(?:范围|长度)校验失败|更新下载编码校验失败/u, '更新下载服务器返回的文件范围或格式不正确'],
  [/更新下载已取消|下载已取消/u, '更新下载已取消'],
  [/无法显示更新进度|更新进度窗口(?:未能打开|启动超时)|更新进度显示异常/u, '更新进度窗口启动或显示失败'],
  [/更新进程未能启动|更新进程未确认接管/u, '安装器未启动或未确认接管'],
  [/自动打开未完成/u, '程序文件已安装，自动打开未完成'],
  [/运行中的版本与已安装版本不一致|后台版本与桌面不一致/u, '运行版本与包内版本不一致'],
  [/桌面窗口启动超时|投放后台启动超时|工作台启动超时/u, '新版桌面或后台启动超时'],
  [/桌面窗口启动失败|桌面界面加载失败|工作台启动失败|投放后台未能启动/u, '桌面窗口或后台启动失败'],
  [/找不到.*Electron|Electron (?:桌面环境不完整|版本不匹配)|桌面运行环境缺失/u, 'Electron 运行环境缺失或版本不匹配'],
  [/Node\.js 24 或以上|无法启动自带 Node\.js 后台/u, 'Node.js 运行环境检查失败'],
  [/配置完整性检查失败/u, '安装后配置完整性检查失败'],
  [/拒绝重复安装或降级/u, '拒绝重复安装或降级'],
  [/更新目标不是有效的工具目录/u, '更新目标目录校验失败'],
  [/Command failed:[^\r\n]*unpack-update\.ps1|Unsafe or duplicate archive path|Package includes non-application files|Private or linked archive entry|Unexpected package root|Unpacked archive too large|Archive escapes destination/u, '安装包解压或内容校验失败'],
  [/Command failed:[^\r\n]*scripts[\\/]check\.js|SyntaxError|语法检查失败/u, '安装后的运行环境或语法检查失败'],
  [/设备、参数或本机操作已变化|远程指令已过期/u, '远程指令已失效或本机操作发生变化'],
  [/存在待确认交易|请先暂停 TCL 并取消自动恢复/u, '仍在投放、等待自动恢复或存在待确认交易'],
  [/Renderer remained unresponsive|Renderer exited:/u, '桌面渲染进程无响应或退出'],
];
const ERROR_CODES = /\b(?:EPERM|EACCES|EBUSY|ENOSPC|ENOENT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|SQLITE_BUSY|SQLITE_LOCKED|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ERR_DLOPEN_FAILED)\b/g;

function diagnosticReason(value) {
  if (typeof value !== 'string') return '';
  const message = value.slice(0, 3000);
  const categories = REASONS.filter(([pattern]) => pattern.test(message)).map(([, reason]) => reason);
  const http = /检查或下载更新失败（HTTP ([45]\d\d)）/u.exec(message);
  if (http) categories.push(`更新通道 HTTP ${http[1]}`);
  return [...categories, ...new Set(message.match(ERROR_CODES))].slice(0, 5).join('；');
}

function normalizedTime(value) {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return '';
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : '';
}

function boundedText(text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= MAX_BYTES) return text;
  let end = MAX_BYTES;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}

async function readBoundedFile(directory, name, limit, tail = false) {
  const file = path.join(directory, name);
  let handle;
  try {
    const before = await fs.lstat(file);
    if (!before.isFile() || before.nlink !== 1) return '';
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || (!tail && stat.size > limit)) return '';
    const start = tail ? Math.max(0, stat.size - limit) : 0;
    const buffer = Buffer.alloc(Math.min(limit, stat.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const content = buffer.toString('utf8', 0, bytesRead);
    if (!start) return content;
    const line = content.indexOf('\n');
    return line < 0 ? '' : content.slice(line + 1);
  } catch { return ''; }
  finally { await handle?.close().catch(() => {}); }
}

function updateSummary(content) {
  let result;
  try { result = JSON.parse(content); } catch { return ['未读到安装结果']; }
  if (!result || typeof result.ok !== 'boolean') return ['未读到安装结果'];
  const lines = [result.ok ? '程序文件已安装' : '安装未完成'];
  for (const [key, label] of [['version', '目标版本'], ['runningVersion', '已核实运行版本']]) {
    if (typeof result[key] === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(result[key])) lines.push(`${label} ${result[key]}`);
  }
  const time = normalizedTime(result.time);
  if (time) lines.push(`记录时间 ${time}`);
  if (typeof result.reopened === 'boolean') lines.push(result.reopened ? '新版已自动打开' : '新版未自动打开');
  else if (result.reopening === true) lines.push('等待验证新版打开');
  if (ROLLBACKS.has(result.rollback)) lines.push(`回滚 ${result.rollback}`);
  if (Number.isSafeInteger(result.changedFiles) && result.changedFiles >= 0 && result.changedFiles <= 30000) lines.push(`变更文件 ${result.changedFiles} 个`);
  const reason = diagnosticReason(result.message);
  if (reason) lines.push(reason);
  if (typeof result.progressError === 'string' && result.progressError) lines.push('安装进度显示存在异常');
  return lines;
}

function runtimeSummary(rows) {
  const lines = [];
  for (const row of rows) {
    const time = normalizedTime(row.time);
    if (!time || !LEVELS.has(row.level) || typeof row.message !== 'string') continue;
    const message = row.message;
    const remote = /^远程(升级|暂停|启动)未完成[：:]/u.exec(message);
    const event = remote ? `远程${remote[1]}未完成` : EVENTS.find(([prefix]) => message.startsWith(prefix))?.[1];
    const reason = row.level === 'warn' || row.level === 'error' ? diagnosticReason(message) : '';
    if (event || reason) lines.push(`${time} ${row.level} ${[event, reason].filter(Boolean).join('；')}`);
  }
  return lines;
}

function startupSummary(content) {
  const lines = [];
  for (const line of content.split(/\r?\n/u)) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const time = normalizedTime(line.slice(0, space)), reason = diagnosticReason(line.slice(space + 1));
    if (time && reason) lines.push(`${time} ${reason}`);
  }
  return lines.slice(-20);
}

async function collectDiagnostics({ store, root, dataDir }, signal) {
  const [result, startup, desktop] = await Promise.all([
    readBoundedFile(dataDir, 'update-result.json', 16384),
    readBoundedFile(root, 'startup-error.log', 16384, true),
    readBoundedFile(dataDir, 'desktop-error.log', 16384, true),
  ]);
  signal?.throwIfAborted();
  const faults = readFaultSummary(dataDir);
  let runtime;
  try { runtime = runtimeSummary(store.diagnosticLogs()); }
  catch { runtime = ['本地运行日志暂不可读']; }
  return boundedText([
    `TCL ${VERSION} 运行诊断`,
    '', '最近安装结果', ...updateSummary(result),
    '', '后台故障与恢复摘要（UTC）', ...(faults.length ? faults : ['无可读取的故障记录']),
    '', '最近运行日志摘要', ...(runtime.length ? runtime : ['无可识别的运行事件']),
    '', '启动错误摘要', ...startupSummary(startup), ...startupSummary(desktop),
  ].join('\n'));
}

class DiagnosticUploader {
  constructor(collect, monotonic) {
    this.collect = collect;
    this.monotonic = monotonic;
    this.requests = new Map();
    this.controller = new AbortController();
    this.upload = null;
  }

  cancel() {
    this.controller.abort();
    this.controller = new AbortController();
  }

  reset() {
    this.cancel();
    this.requests.clear();
  }

  receive(request, serverTime, requestedAt, instanceId, client, current) {
    if (!this.collect || !request || typeof request.id !== 'string' || !UUID.test(request.id)
      || request.instance_id !== instanceId || typeof client.diagnosticResult !== 'function' || !current()) return;
    const server = Date.parse(normalizedTime(serverTime)), expires = Date.parse(normalizedTime(request.expires_at));
    if (!Number.isFinite(server) || !Number.isFinite(expires) || expires <= server || expires - server > REQUEST_TTL_MS) return;
    const now = this.monotonic(), deadline = requestedAt + expires - server;
    if (deadline <= now) return;
    for (const [id, record] of this.requests) if (record.deadline <= now) this.requests.delete(id);
    const id = request.id.toLowerCase();
    let record = this.requests.get(id);
    if (!record) {
      if (this.requests.size >= 32) return;
      record = { deadline };
      this.requests.set(id, record);
    }
    record.deadline = Math.min(record.deadline, deadline);
    if (record.done || this.upload) return;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(Math.ceil(record.deadline - now))]);
    const active = () => !signal.aborted && this.monotonic() < record.deadline && current();
    this.upload = this.submit(id, record, instanceId, client, signal, active).catch(() => {}).finally(() => { this.upload = null; });
  }

  async submit(id, record, instanceId, client, signal, active) {
    if (!active()) return;
    if (!record.payload) {
      let content;
      try { content = await this.collect(signal); } catch { /* Report failure without returning the exception. */ }
      record.payload = Object.freeze(typeof content === 'string' && content ? { instance_id: instanceId, status: 'succeeded', content: boundedText(content) }
        : { instance_id: instanceId, status: 'failed' });
    }
    if (!active()) return;
    try {
      await client.diagnosticResult(id, record.payload, signal);
      record.done = true;
    } catch (error) {
      const status = error?.status;
      // Retry a transient failure on the next authenticated offer. The same
      // payload survives a lost reply and can be checked idempotently.
      if (!signal.aborted && status >= 400 && status < 500 && ![408, 425, 429].includes(status)) record.done = true;
    }
    if (record.done) delete record.payload;
  }
}

module.exports = { collectDiagnostics, DiagnosticUploader };
