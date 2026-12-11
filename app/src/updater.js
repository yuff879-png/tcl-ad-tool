'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { createProgress, readState } = require('./update-progress');
const CHANNEL = require('../update-channel.json');
const VERSION = require('../package.json').version;
const MAX_PACKAGE = 200 * 1024 * 1024;
const ARCHIVE_LIMITS = { overallMs: 24 * 60 * 60 * 1000, idleMs: 60000, attempts: 6, backoffMs: 1000 };
const CACHE_NAME = /^\d{1,5}\.\d{1,5}\.\d{1,5}-[a-f0-9]{64}\.part$/;
const DOWNLOAD_HOSTS = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
const REDIRECTS = [301, 302, 303, 307, 308];
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function compareVersions(a, b) {
  if (![a, b].every(v => /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(v))) throw new Error('更新版本号无效');
  const aa = a.split('.').map(Number), bb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return Math.sign(aa[i] - bb[i]);
  return 0;
}
function verifyManifest(envelope, channel = CHANNEL) {
  if (typeof envelope?.payload !== 'string' || envelope.payload.length > 48000 || typeof envelope.signature !== 'string' || envelope.signature.length > 200) throw new Error('更新清单格式无效');
  const bytes = Buffer.from(envelope.payload, 'base64');
  if (!crypto.verify(null, bytes, channel.publicKey, Buffer.from(envelope.signature, 'base64'))) throw new Error('更新签名校验失败，未安装');
  const release = JSON.parse(bytes.toString('utf8'));
  compareVersions(release.version, VERSION);
  const expected = `https://github.com/${channel.repository}/releases/download/v${release.version}/tcl-ad-tool-${release.version}-win-x64.zip`;
  if (release.url !== expected || !/^[a-f0-9]{64}$/.test(release.sha256) || !Number.isSafeInteger(release.size) || release.size < 1 || release.size > MAX_PACKAGE || typeof release.notes !== 'string' || release.notes.length > 8000) throw new Error('更新清单内容无效');
  return release;
}
async function download(url, limit, fetcher = fetch, timeout = 120000, { onProgress = () => {}, signal: cancelSignal } = {}) {
  const timeoutSignal = AbortSignal.timeout(timeout);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  let target = new URL(url);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (target.protocol !== 'https:' || target.username || target.password || !DOWNLOAD_HOSTS.includes(target.hostname)) throw new Error('更新下载地址不受信任');
    const response = await fetcher(target.href, { redirect: 'manual', signal, headers: { 'User-Agent': 'TCL-Ad-Studio-Updater', 'Cache-Control': 'no-cache' } });
    if (REDIRECTS.includes(response.status)) {
      const location = response.headers.get('location'); await response.body?.cancel();
      if (!location) throw new Error('更新下载重定向无效');
      target = new URL(location, target); continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`检查或下载更新失败（HTTP ${response.status}），请稍后重试`); }
    if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new Error('更新文件超过允许大小'); }
    const chunks = []; let size = 0; onProgress(0);
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      size += chunk.length; if (size > limit) throw new Error('更新文件超过允许大小'); chunks.push(chunk); onProgress(size);
    }
    return Buffer.concat(chunks);
  }
  throw new Error('更新下载重定向过多');
}

class ArchiveResponseError extends Error {
  constructor(message, { retry = false, reset = false } = {}) {
    super(message);
    this.retry = retry;
    this.reset = reset;
  }
}

function withAbort(operation, signal) {
  signal.throwIfAborted();
  let cancel;
  const aborted = new Promise((resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  return Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }), aborted])
    .finally(() => signal.removeEventListener('abort', cancel));
}

async function boundedResponse(operation, signal, controller, timeout) {
  const timer = setTimeout(() => controller.abort(new ArchiveResponseError('更新下载已停滞，等待重新连接', { retry: true })), Math.max(1, timeout));
  try { return await withAbort(operation, signal); }
  finally { clearTimeout(timer); }
}

async function archiveResponse(url, offset, fetcher, signal, controller, idleMs) {
  const headers = { 'User-Agent': 'TCL-Ad-Studio-Updater', 'Cache-Control': 'no-cache', 'Accept-Encoding': 'identity',
    ...(offset ? { Range: `bytes=${offset}-` } : {}) };
  let target = new URL(url);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (target.protocol !== 'https:' || target.username || target.password || !DOWNLOAD_HOSTS.includes(target.hostname))
      throw new ArchiveResponseError('更新下载地址不受信任');
    const response = await boundedResponse(() => fetcher(target.href, { redirect: 'manual', signal, headers }), signal, controller, idleMs);
    if (!REDIRECTS.includes(response.status)) return response;
    const location = response.headers.get('location');
    void response.body?.cancel().catch(() => {});
    if (!location) throw new ArchiveResponseError('更新下载重定向无效');
    try { target = new URL(location, target); }
    catch { throw new ArchiveResponseError('更新下载重定向无效'); }
  }
  throw new ArchiveResponseError('更新下载重定向过多');
}

function archiveBounds(response, offset, size) {
  if (![200, 206].includes(response.status)) {
    if (offset && response.status === 416) throw new ArchiveResponseError('更新缓存范围无效，重新下载', { reset: true });
    const retry = [408, 425, 429].includes(response.status) || response.status >= 500;
    throw new ArchiveResponseError(`检查或下载更新失败（HTTP ${response.status}），请稍后重试`, { retry });
  }
  const encoding = response.headers.get('content-encoding'), range = response.headers.get('content-range');
  const invalid = message => new ArchiveResponseError(message, { reset: offset > 0 });
  if (encoding && encoding.toLowerCase() !== 'identity') throw invalid('更新下载编码校验失败');
  let start = 0, end = size - 1;
  if (response.status === 206) {
    const match = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/.exec(range || '');
    const [begin, finish, total] = match ? match.slice(1).map(Number) : [];
    if (begin !== offset || total !== size || finish < begin || finish >= total) throw invalid('更新响应范围校验失败');
    start = begin; end = finish;
  } else if (range) throw invalid('更新响应范围校验失败');
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d{1,15}$/.test(length) || Number(length) !== end - start + 1)) throw invalid('更新响应长度校验失败');
  return { start, end };
}

async function cacheFile(root, release) {
  const directory = path.join(root, 'data', 'update-download');
  await fs.promises.mkdir(directory, { recursive: true });
  if (!(await fs.promises.lstat(directory)).isDirectory()) throw new Error('更新下载缓存目录不可用');
  const name = `${release.version}-${release.sha256}.part`;
  if (!CACHE_NAME.test(name)) throw new Error('更新缓存标识无效');
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    if (entry.name !== name && CACHE_NAME.test(entry.name) && (entry.isFile() || entry.isSymbolicLink())) {
      // A stale file locked by Windows or another reader must not block a new signed release.
      await fs.promises.unlink(path.join(directory, entry.name)).catch(() => {});
    }
  }
  return path.join(directory, name);
}

async function openCache(file) {
  let previous;
  try { previous = await fs.promises.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous?.isSymbolicLink() || (previous?.isFile() && previous.nlink !== 1)) {
    await fs.promises.unlink(file);
    previous = undefined;
  }
  if (!previous) return fs.promises.open(file, 'wx+', 0o600);
  if (!previous.isFile()) throw new Error('更新下载缓存文件不可用');
  const handle = await fs.promises.open(file, 'r+');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== previous.dev || opened.ino !== previous.ino) throw new Error('更新下载缓存文件已变化');
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function validateArchive(handle, release, signal) {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size !== release.size) return false;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: release.size - 1, signal })) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return bytes === release.size && hash.digest('hex') === release.sha256 && (await handle.stat()).size === release.size;
}

async function verifiedArchiveFile(file, release, signal) {
  const handle = await fs.promises.open(file, 'r');
  try { return await validateArchive(handle, release, signal); }
  finally { await handle.close(); }
}

async function streamArchive(handle, release, fetcher, signal, offset, idleMs, progress) {
  const controller = new AbortController();
  const connection = AbortSignal.any([signal, controller.signal]);
  let response, reader, start, position = offset;
  try {
    try { response = await archiveResponse(release.url, offset, fetcher, connection, controller, idleMs); }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof ArchiveResponseError) throw error;
      throw new ArchiveResponseError('更新下载连接中断，请稍后重试', { retry: true });
    }
    const bounds = archiveBounds(response, offset, release.size);
    start = bounds.start;
    if (start !== offset) {
      // Some hosts ignore Range. Never append a full response to a partial.
      await handle.truncate(0); position = 0; progress(0);
    } else if (start) progress(start, true);
    reader = response.body?.getReader();
    let idleUntil = performance.now() + idleMs;
    while (reader) {
      let frame;
      try { frame = await boundedResponse(() => reader.read(), connection, controller, idleUntil - performance.now()); }
      catch (error) {
        signal.throwIfAborted();
        if (error instanceof ArchiveResponseError) throw error;
        throw new ArchiveResponseError('更新下载数据中断，将保留已下载部分', { retry: true });
      }
      if (frame.done) break;
      const chunk = frame.value;
      if (!chunk.byteLength) {
        if (performance.now() >= idleUntil) throw new ArchiveResponseError('更新下载已停滞，等待重新连接', { retry: true });
        continue;
      }
      if (position + chunk.byteLength > bounds.end + 1) {
        await handle.truncate(start); progress(start);
        throw new ArchiveResponseError('更新文件长度校验失败', { reset: start > 0 });
      }
      let written = 0;
      while (written < chunk.byteLength) {
        signal.throwIfAborted();
        const result = await handle.write(chunk, written, chunk.byteLength - written, position);
        if (!result.bytesWritten) throw new Error('无法保存更新下载缓存');
        written += result.bytesWritten; position += result.bytesWritten;
      }
      progress(position);
      idleUntil = performance.now() + idleMs;
    }
    if (position !== bounds.end + 1) throw new ArchiveResponseError('更新文件长度校验未完成，将保留已下载部分', { retry: true });
    return position;
  } finally {
    if (reader) void reader.cancel().catch(() => {});
    else void response?.body?.cancel().catch(() => {});
    controller.abort();
  }
}

async function downloadArchive(root, release, fetcher, cancelSignal, limits, notify) {
  const overall = AbortSignal.timeout(limits.overallMs);
  const signal = AbortSignal.any([cancelSignal, overall]);
  const file = await cacheFile(root, release);
  const handle = await openCache(file);
  try {
    let received = (await handle.stat()).size;
    if (received > release.size) { await handle.truncate(0); received = 0; }
    notify.progress(received, true);
    let highWater = received, misses = 0, cleanRetry = false, retryAttempt = 0;
    async function rewind() {
      await handle.truncate(0);
      received = 0; highWater = 0; cleanRetry = true;
      notify.progress(0);
    }
    while (true) {
      signal.throwIfAborted();
      if (received === release.size) {
        notify.verifying();
        if (await validateArchive(handle, release, signal)) return file;
        const alreadyRetried = cleanRetry;
        await rewind();
        if (alreadyRetried) throw new Error('更新包校验失败，旧程序保持不变');
      }
      notify.retry(retryAttempt, null);
      try {
        received = await streamArchive(handle, release, fetcher, signal, received, limits.idleMs, notify.progress);
        if (received > highWater) { highWater = received; misses = 0; }
        retryAttempt = 0;
      } catch (error) {
        signal.throwIfAborted();
        if (error.reset && !cleanRetry) { await rewind(); continue; }
        if (!error.retry) throw error;
        received = (await handle.stat()).size;
        if (received > highWater) { highWater = received; misses = 0; }
        else if (++misses >= limits.attempts) throw error;
        const delay = Math.min(15000, limits.backoffMs * 2 ** Math.max(0, misses - 1));
        retryAttempt = misses || 1;
        notify.retry(retryAttempt, new Date(Date.now() + delay).toISOString());
        await wait(delay, undefined, { signal });
      }
    }
  } catch (error) {
    if (overall.aborted && !cancelSignal.aborted) throw new Error('更新下载超过最长时间，已保留下载进度');
    throw error;
  } finally { await handle.close(); }
}
class Updater {
  constructor({ root = path.resolve(__dirname, '..'), channel = CHANNEL, version = VERSION, fetcher = fetch,
    spawnProcess = spawn, progressFactory = createProgress, archiveLimits = {} } = {}) {
    Object.assign(this, { root, channel, version, fetcher, spawnProcess, progressFactory }); this.release = null; this.envelope = null; this.checkedAt = null;
    this.archiveLimits = { ...ARCHIVE_LIMITS, ...archiveLimits };
    this.checkPromise = null; this.lastError = ''; this.automaticChecks = false; this.checkTimer = null;
    this.downloadPromise = null; this.downloadController = null; this.prepared = null;
    this.networkBytes = 0;
    this.downloadState = { phase: 'idle', version: null, received: 0, total: 0, percent: 0, error: '', startedAt: null, lastProgressAt: null };
  }
  snapshot() {
    const transfer = this.downloadState, now = Date.now();
    const elapsedMs = transfer.startedAt ? Math.max(0, (transfer.finishedAt ? Date.parse(transfer.finishedAt) : now) - Date.parse(transfer.startedAt)) : 0;
    return { currentVersion: this.version, latestVersion: this.release?.version || null,
    available: Boolean(this.release && compareVersions(this.release.version, this.version) > 0), notes: this.release?.notes || '',
    checkedAt: this.checkedAt, checking: Boolean(this.checkPromise), lastError: this.lastError,
    repositoryUrl: 'https://github.com/' + this.channel.repository, download: { resumedBytes: 0, retryAt: null, retryAttempt: 0, ...transfer, elapsedMs,
      bytesPerSecond: transfer.phase === 'downloading' && elapsedMs > 0 ? this.networkBytes * 1000 / elapsedMs : 0,
      stalledMs: transfer.phase === 'downloading' && transfer.startedAt ? Math.max(0, now - Date.parse(transfer.lastProgressAt || transfer.startedAt)) : 0 } }; }
  check() {
    if (this.checkPromise) return this.checkPromise;
    if (this.downloadPromise) return Promise.resolve(this.snapshot());
    this.checkPromise = (async () => {
      try {
        const envelope = JSON.parse((await download(this.channel.manifestUrl, 65536, this.fetcher, 20000)).toString('utf8'));
        const release = verifyManifest(envelope, this.channel);
        if (this.downloadState.version && (release.version !== this.downloadState.version || release.sha256 !== this.release?.sha256 || release.size !== this.release?.size)) {
          this.prepared = null;
          this.downloadState = { phase: 'idle', version: null, received: 0, total: 0, percent: 0, error: '', startedAt: null, lastProgressAt: null };
        }
        this.envelope = envelope; this.release = release; this.checkedAt = new Date().toISOString(); this.lastError = '';
      } catch (error) {
        this.lastError = '暂时无法检查更新，请检查网络后重试'; throw error;
      } finally { this.checkPromise = null; }
      return this.snapshot();
    })();
    return this.checkPromise;
  }
  startAutomaticChecks({ initialDelayMs = 1000, intervalMs = 6 * 60 * 60 * 1000, retryMs = 15 * 60 * 1000 } = {}) {
    this.stopAutomaticChecks(); this.automaticChecks = true;
    const schedule = delay => { this.checkTimer = setTimeout(run, delay); this.checkTimer.unref?.(); };
    const run = async () => {
      let delay = intervalMs;
      try { await this.check(); } catch { delay = retryMs; }
      if (this.automaticChecks) schedule(delay);
    };
    schedule(initialDelayMs);
  }
  stopAutomaticChecks() {
    this.automaticChecks = false; clearTimeout(this.checkTimer); this.checkTimer = null;
  }
  validateDownloadVersion(expectedVersion) {
    if (this.checkPromise) throw new Error('正在检查更新，请等待检查完成后再操作');
    if (!this.release || this.release.version !== expectedVersion || compareVersions(expectedVersion, this.version) <= 0) throw new Error('请先检查更新并确认新版本');
  }
  startDownload(expectedVersion) {
    this.validateDownloadVersion(expectedVersion);
    // Download continues independently of the HTTP response and page navigation.
    // prepare records every failure in the public state; never launch here.
    this.prepare(expectedVersion).catch(() => {});
    return this.snapshot();
  }
  async prepare(expectedVersion) {
    this.validateDownloadVersion(expectedVersion);
    if (this.downloadPromise) {
      if (this.downloadState.version !== expectedVersion) throw new Error('另一个版本正在下载，请等待完成');
      return this.downloadPromise;
    }
    if (this.prepared?.version === expectedVersion && this.downloadState.phase === 'ready') return this.readyDirectory(expectedVersion);
    const release = { ...this.release }, envelope = this.envelope;
    this.prepared = null; this.downloadController = new AbortController();
    this.networkBytes = 0;
    const signal = this.downloadController.signal;
    this.downloadState = { phase: 'downloading', version: expectedVersion, received: 0, total: release.size, percent: 0, error: '',
      startedAt: new Date().toISOString(), lastProgressAt: null, resumedBytes: 0, retryAt: null, retryAttempt: 0 };
    this.downloadPromise = (async () => {
      let directory;
      try {
        const verified = verifyManifest(envelope, this.channel);
        if (verified.version !== expectedVersion || verified.sha256 !== release.sha256 || verified.size !== release.size)
          throw new Error('更新清单与当前选定版本不一致');
        const cache = await downloadArchive(this.root, verified, this.fetcher, signal, this.archiveLimits, {
          progress: (received, fromCache = false) => {
            const state = this.downloadState;
            state.phase = 'downloading';
            if (fromCache) state.resumedBytes = received;
            else if (received < state.received) state.resumedBytes = Math.min(state.resumedBytes, received);
            else if (received > state.received) {
              this.networkBytes += received - state.received;
              state.lastProgressAt = new Date().toISOString(); state.retryAttempt = 0; state.retryAt = null;
            }
            state.received = received;
            state.percent = Math.min(99, Math.floor(received * 100 / verified.size));
          },
          retry: (retryAttempt, retryAt) => Object.assign(this.downloadState, { retryAttempt, retryAt }),
          verifying: () => Object.assign(this.downloadState, { phase: 'verifying', retryAttempt: 0, retryAt: null }),
        });
        this.downloadState.phase = 'verifying';
        signal.throwIfAborted();
        directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tcl-update-'));
        const staged = path.join(directory, 'package.zip');
        await fs.promises.copyFile(cache, staged, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
        if (!await verifiedArchiveFile(staged, verified, signal)) throw new Error('更新包校验失败，旧程序保持不变');
        await fs.promises.writeFile(path.join(directory, 'update.json'), JSON.stringify(envelope));
        await fs.promises.mkdir(path.join(directory, 'src')); await fs.promises.mkdir(path.join(directory, 'scripts'));
        for (const name of ['update-channel.json', 'package.json', 'src/updater.js', 'src/instance.js', 'src/update-worker.js', 'src/startup.js',
          'src/update-progress.js', 'scripts/unpack-update.ps1', 'scripts/update-progress.ps1']) {
          await fs.promises.copyFile(path.join(this.root, name), path.join(directory, name));
        }
        // Runtime stays outside the installation so Windows can replace it.
        await fs.promises.copyFile(path.join(this.root, 'runtime/node.exe'), path.join(directory, 'node.exe'));
        signal.throwIfAborted();
        this.prepared = { directory, version: expectedVersion, sha256: release.sha256, size: release.size };
        this.downloadState.phase = 'ready'; this.downloadState.percent = 100; this.downloadState.finishedAt = new Date().toISOString();
        return directory;
      } catch (error) {
        if (directory) await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
        this.prepared = null; this.downloadState.phase = 'error'; this.downloadState.finishedAt = new Date().toISOString(); this.downloadState.retryAt = null;
        this.downloadState.error = signal.aborted ? '下载已取消，可重新下载' : error.message || '下载失败，请重试';
        throw error;
      } finally { this.downloadPromise = null; this.downloadController = null; }
    })();
    return this.downloadPromise;
  }
  async readyDirectory(expectedVersion) {
    this.validateDownloadVersion(expectedVersion);
    if (this.downloadState.phase !== 'ready' || this.prepared?.version !== expectedVersion) throw new Error('请先下载新版本，校验完成后再确认安装');
    const prepared = this.prepared;
    try {
      const envelope = JSON.parse(await fs.promises.readFile(path.join(prepared.directory, 'update.json'), 'utf8'));
      const release = verifyManifest(envelope, this.channel);
      if (release.version !== expectedVersion || release.sha256 !== prepared.sha256 || release.size !== prepared.size) throw new Error();
      if (!await verifiedArchiveFile(path.join(prepared.directory, 'package.zip'), release)) throw new Error();
      return prepared.directory;
    } catch {
      this.prepared = null; this.downloadState.phase = 'error'; this.downloadState.percent = 0;
      this.downloadState.error = '已下载文件缺失或校验失败，请重新下载';
      throw new Error(this.downloadState.error);
    }
  }
  async stopDownload() {
    this.downloadController?.abort();
    await this.downloadPromise?.catch(() => {});
  }
  async launch(directory, dataDir, ownerPid = process.pid, desktopPid = 0, assertCurrent = () => {}) {
    const progress = this.progressFactory({ directory, version: this.prepared?.version || this.release?.version || '', ownerPid: process.pid });
    progress.set('verifying', { detail: '更新包已下载。正在准备安装进度窗口。' });
    await progress.startWindow({ scriptRoot: directory });
    let child;
    try {
      assertCurrent();
      child = this.spawnProcess(path.join(directory, 'node.exe'), ['--disable-warning=ExperimentalWarning', path.join(directory, 'src/update-worker.js'),
        this.root, dataDir, String(ownerPid), String(desktopPid), progress.directory, progress.runId], { detached: true, windowsHide: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const state = readState(progress.directory, progress.runId);
        if (state.status === 'failed') throw new Error(state.detail);
        // Ownership is handed to the worker before the desktop is told to exit.
        if (state.ownerPid === child.pid) return child;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('更新进程未能启动，原窗口保持打开');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('更新进程未确认接管，原窗口保持打开；请查看更新进度窗口');
    } catch (error) {
      // No further parent writes once the worker has taken ownership.
      const state = readState(progress.directory, progress.runId);
      if (state.ownerPid === process.pid) progress.fail(error);
      throw error;
    } finally { child?.unref(); }
  }
}
module.exports = { Updater, verifyManifest, compareVersions, download, sha256 };
