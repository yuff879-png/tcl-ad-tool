'use strict';
const crypto = require('node:crypto');
const { RentalClient, platformOrigin } = require('./rental-client');
const { effectiveConfig, walletAddress, redact, validate } = require('./config');
const { compareVersions } = require('./updater');
const { DiagnosticUploader } = require('./diagnostics');
const VERSION = require('../package.json').version;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const STATES = new Set(['stopped', 'starting', 'running', 'stopping', 'fault', 'energy_wait']);
const ACTIONS = ['start_live', 'pause'];
const COMMAND_LABELS = { start_live: '启动', pause: '暂停', upgrade: '升级', add_watch: '添加监听地址' };
const UPGRADE_TIMEOUT_MS = 15 * 60 * 1000;
const UPGRADE_DOWNLOAD_SECONDS = 24 * 60 * 60;
const PROGRESS_TIMEOUT_MS = 1500;
const integerOrNull = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

// Runtime reports never contain keys, signed transactions or watched addresses.
// A remote command is an expiring, one-shot permission for this exact process
// and configuration; a reconnect or restart cannot turn it into a schedule.
class RuntimeControl {
  constructor(store, getConfig, engine, { factory = (origin, token) => new RentalClient(origin, token),
    startLive, pause, upgrade, addWatch, collectDiagnostics, idleReason = () => '', pauseReason = idleReason, instanceId = crypto.randomUUID(), monotonic = () => performance.now() } = {}) {
    this.store = store; this.getConfig = getConfig; this.engine = engine; this.factory = factory;
    this.startLive = startLive; this.pause = pause; this.upgrade = upgrade; this.idleReason = idleReason; this.pauseReason = pauseReason;
    this.instanceId = instanceId; this.monotonic = monotonic;
    this.diagnostics = new DiagnosticUploader(collectDiagnostics, monotonic);
    this.salt = crypto.randomBytes(32); this.generation = 0; this.sequence = 0; this.bindingKey = null; this.pendingReport = null;
    this.runtimeEstablished = false; this.legacyUntil = 0; this.legacyMode = false; this.pendingReportUncertain = false;
    this.serverUpgrade = false; this.activeUpgrade = null;
    this.serverAddWatch = false; this.addWatch = addWatch;
    this.closed = false; this.timer = null; this.pass = null; this.execution = null;
    this.results = new Map(); this.error = ''; this.lastSync = null;
  }
  binding() {
    const c = this.getConfig();
    if (c.energyTransport !== 'platform' || !c.platformToken || !c.platformDeviceId || c.platformWallet !== walletAddress(c)) return null;
    return { origin: platformOrigin(c.platformUrl), device: String(c.platformDeviceId), wallet: c.platformWallet, token: c.platformToken };
  }
  unchanged(binding) {
    const current = this.binding();
    return current && ['origin', 'device', 'wallet', 'token'].every(key => current[key] === binding[key]);
  }
  configFingerprint() {
    // The process-local HMAC also covers secret changes without exposing a
    // stable digest of credentials to the server or an offline dictionary.
    return crypto.createHmac('sha256', this.salt).update(JSON.stringify([this.getConfig(), this.generation])).digest('hex');
  }
  invalidate() { this.generation++; }
  pendingCount() {
    return new Set([...this.store.pending().map(row => row.id), ...this.store.unresolvedEnergyOrders().map(row => row.delivery_id)]).size;
  }
  startBlockReason() {
    if (this.closed) return '程序正在退出';
    const reason = this.idleReason();
    if (reason) return reason;
    if (this.engine.busy || ['starting', 'running', 'stopping'].includes(this.engine.state)) return '任务正在运行或停止中';
    if (this.engine.energyRecovery) return '正在等待自动恢复，请先在 TCL 取消自动恢复';
    if (this.pendingCount()) return '存在待确认交易，请先完成核查';
    try { validate(this.getConfig(), 'live'); this.engine.energyPolicy?.requireMode(); }
    catch (error) { return redact(error.message, this.getConfig()).slice(0, 500); }
    return '';
  }
  upgradeBlockReason(allowRunning = false) {
    if (this.closed) return '程序正在退出';
    const reason = this.idleReason();
    if (reason) return reason;
    if (allowRunning && ['running', 'energy_wait'].includes(this.engine.state)) return '';
    if (!['stopped', 'fault'].includes(this.engine.state) || this.engine.running || this.engine.busy || this.engine.energyRecovery) return '请先暂停 TCL 并取消自动恢复';
    if (this.pendingCount()) return '存在待确认交易，请先完成核查';
    return '';
  }
  report(sequence = ++this.sequence) {
    const config = effectiveConfig(this.getConfig()), scan = this.engine.scanProgress?.();
    const interrupted = this.engine.recoveringBackend?.();
    const fault = this.engine.desktopFault && this.engine.state === 'fault';
    const actions = [...ACTIONS];
    if (this.serverUpgrade && this.upgrade) actions.push('upgrade');
    if (this.serverAddWatch && this.addWatch) actions.push('add_watch');
    return { protocol_version: 1, supported_actions: actions,
      client_version: VERSION, instance_id: this.instanceId, sequence,
      state: interrupted ? 'starting' : STATES.has(this.engine.state) ? this.engine.state : 'stopped', mode: this.engine.mode === 'simulate' ? 'simulate' : 'live',
      last_scan_at: scan?.at || null, scan_height: integerOrNull(scan?.height), head_height: integerOrNull(this.engine.headHeight),
      pending_count: this.pendingCount(), config_fingerprint: this.configFingerprint(),
      last_error: interrupted && this.engine.mode === 'live' ? 'TCL 正在恢复中断任务'
        : fault ? 'TCL 异常暂停：请查看本机故障摘要' : redact(this.engine.lastError || this.engine.resourceWait || '', this.getConfig()).slice(0, 500),
      start_block_reason: this.startBlockReason(),
      start_config: { asset_type: config.assetType, token: String(config.tokenContract || '').slice(0, 80),
        amount: String(config.sendAmount).slice(0, 100), send_interval_seconds: config.sendIntervalSeconds,
        max_per_run: config.maxPerRun, restart_scan_mode: config.restartScanMode, unfinished_policy: config.unfinishedPolicy } };
  }
  commandKey(binding, command) { return 'runtime-command:' + JSON.stringify([binding.origin, binding.device, command.id]); }
  validateCommand(command, serverTime, requestedAt) {
    const created = Date.parse(command?.created_at), expires = Date.parse(command?.expires_at), server = Date.parse(serverTime);
    if (!command || !UUID.test(command.id) || typeof command.action !== 'string'
      || !Object.hasOwn(COMMAND_LABELS, command.action) || command.instance_id !== this.instanceId
      || command.config_fingerprint !== this.configFingerprint()
      || (['start_live', 'add_watch'].includes(command.action) && (!Number.isSafeInteger(command.policy_revision) || command.policy_revision < 0))
      || !Number.isFinite(created) || !Number.isFinite(expires) || !Number.isFinite(server)
      || expires <= created || expires - created > 60000 || server < created || expires <= server) throw new Error('远程指令无效或已过期');
    if (command.action === 'upgrade' && (!this.serverUpgrade || !this.upgrade || typeof command.target_version !== 'string'
      || compareVersions(command.target_version, VERSION) <= 0)) throw new Error('远程升级目标版本必须高于当前版本');
    if (command.action === 'add_watch') {
      if (!this.serverAddWatch || !this.addWatch || typeof command.watch_address !== 'string'
        || !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(command.watch_address)) throw new Error('远程添加监听地址请求无效');
    } else if (Object.hasOwn(command, 'watch_address')) throw new Error('远程指令与监听地址操作不一致');
    return requestedAt + Math.min(60000, expires - server);
  }
  assertCurrent(binding, command, deadline) {
    if (this.closed || !this.unchanged(binding) || command.instance_id !== this.instanceId
      || command.config_fingerprint !== this.configFingerprint()) throw new Error('设备、参数或本机操作已变化，请重新确认');
    if (this.monotonic() >= deadline) throw new Error('远程指令已过期，请重新确认');
    if (command.action !== 'start_live') return;
    const policy = this.engine.energyPolicy;
    if (!policy || policy.value?.revision !== command.policy_revision) throw new Error('平台策略已变化，请重新确认启动');
    policy.requireMode();
  }
  rememberResult(binding, command, status, detail) {
    const result = { instance_id: command.instance_id, status, detail: redact(detail, this.getConfig()).slice(0, 500) };
    const key = this.commandKey(binding, command);
    this.store.setMeta(key, { result, id: command.id, instance_id: command.instance_id });
    this.results.set(command.id, { binding, result, key });
  }
  async flushResults() {
    for (const [id, saved] of this.results) {
      if (!this.unchanged(saved.binding)) { this.results.delete(id); continue; }
      try {
        await this.factory(saved.binding.origin, saved.binding.token).commandResult(id, saved.result);
        this.results.delete(id);
      } catch (error) {
        if ([401, 403, 404, 409, 410].includes(error.status)) this.results.delete(id);
        else this.error = redact(error.message, this.getConfig()).slice(0, 500);
      }
    }
  }
  upgradeProgress(client, command, guard, revoke) {
    let inFlight, lastPercent = -1, draining = false, installing = false, unavailable = false;
    return {
      report: async (stage, percent) => {
        if (unavailable || installing || typeof client.commandProgress !== 'function') return;
        try { guard(); } catch { return; }
        if (stage === 'downloading') {
          if (draining || inFlight || !Number.isSafeInteger(percent) || percent < 0 || percent > 99 || percent <= lastPercent) return;
        } else if (stage === 'draining') {
          if (draining) return;
          draining = true;
          inFlight?.abort();
        } else if (stage === 'installing') {
          installing = true;
          inFlight?.abort();
        } else return;
        const controller = new AbortController();
        inFlight = controller;
        const timer = setTimeout(() => controller.abort(), PROGRESS_TIMEOUT_MS);
        const aborted = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
        const body = { instance_id: command.instance_id, stage, ...(stage === 'downloading' ? { percent } : {}) };
        try {
          const request = Promise.resolve().then(async () => {
            if (controller.signal.aborted) return false;
            guard();
            await client.commandProgress(command.id, body, controller.signal);
            return true;
          });
          if ((await Promise.race([request, aborted])) === true && stage === 'downloading') lastPercent = percent;
        } catch (error) {
          if ([401, 403, 404, 409, 410].includes(error?.status)) revoke?.();
          if ([401, 403, 404, 409, 410, 422].includes(error?.status)) unavailable = true;
        }
        finally { clearTimeout(timer); if (inFlight === controller) inFlight = null; }
      },
      close: () => inFlight?.abort(),
    };
  }
  async execute(binding, command, serverTime, requestedAt, allowRunningUpgrade = false) {
    const key = this.commandKey(binding, command), previous = this.store.getMeta(key);
    if (previous) {
      if (previous.result) this.results.set(command.id, { binding, result: previous.result, key });
      return;
    }
    try {
      let deadline = this.validateCommand(command, serverTime, requestedAt);
      this.assertCurrent(binding, command, deadline);
      const blocked = command.action === 'pause' ? this.pauseReason()
        : command.action === 'upgrade' ? this.upgradeBlockReason(allowRunningUpgrade)
        : command.action === 'start_live' ? this.startBlockReason() : '';
      if (blocked) throw new Error(blocked);
      // Durably burn the command before attempting the claim. If its response
      // is lost, this process must not retry the action using a later response.
      this.store.setMeta(key, { instance_id: this.instanceId, state: 'claiming' });
      const client = this.factory(binding.origin, binding.token), claimAt = this.monotonic();
      const claim = await client.claimCommand(command.id, { instance_id: this.instanceId, config_fingerprint: command.config_fingerprint });
      if (claim?.execute !== true) throw new Error('平台未授权执行此指令');
      const fields = ['id', 'action', 'instance_id', 'config_fingerprint', 'expires_at'];
      if (['start_live', 'add_watch'].includes(command.action)) fields.push('policy_revision');
      if (command.action === 'add_watch') fields.push('watch_address');
      if (command.action === 'upgrade') fields.push('target_version');
      if (!fields.every(field => claim.command?.[field] === command[field])) throw new Error('平台领取应答与原指令不一致');
      deadline = Math.min(deadline, this.validateCommand(claim.command, claim.server_time, claimAt));
      this.assertCurrent(binding, command, deadline);
      const guard = () => this.assertCurrent(binding, command, deadline);
      if (command.action === 'add_watch') {
        const reason = this.idleReason();
        if (reason) throw new Error(reason);
        // Synchronous append changes the fingerprint. Only guard the old
        // configuration up to the commit, never re-check it after saving.
        const detail = this.addWatch(command.watch_address, guard);
        this.rememberResult(binding, command, 'succeeded', detail);
      } else if (command.action === 'pause') {
        await this.pause(guard);
        guard();
        if (!['stopped', 'fault'].includes(this.engine.state) || this.engine.running || this.engine.busy || this.engine.energyRecovery) throw new Error('任务尚未完全暂停，请查看 TCL 日志');
        this.rememberResult(binding, command, 'succeeded', '任务已暂停；已广播交易继续核查');
        this.engine.log('info', '已按平台确认暂停任务；后续需重新确认启动');
      } else if (command.action === 'upgrade') {
        const longDownload = claim.remote_upgrade_download_seconds === UPGRADE_DOWNLOAD_SECONDS;
        const background = allowRunningUpgrade && claim.upgrade_while_running_supported === true && longDownload
          && ['running', 'energy_wait'].includes(this.engine.state);
        const reason = this.upgradeBlockReason(background);
        if (reason) throw new Error(reason);
        let upgradeDeadline = claimAt + (longDownload ? UPGRADE_DOWNLOAD_SECONDS * 1000 : UPGRADE_TIMEOUT_MS);
        const active = longDownload ? { id: command.id, afterSequence: this.sequence, lastContact: claimAt, revoked: false } : null;
        this.activeUpgrade = active;
        const current = () => {
          this.assertCurrent(binding, command, upgradeDeadline);
          if (active && (active.revoked || this.monotonic() >= active.lastContact + UPGRADE_TIMEOUT_MS)) {
            throw new Error('平台升级许可已失效，可重新发起升级');
          }
        };
        const progress = this.upgradeProgress(client, command, current, active ? () => { active.revoked = true; } : undefined);
        try {
          await this.upgrade(command.target_version, current, (stage, percent) => {
            if (longDownload && stage === 'installing') upgradeDeadline = Math.min(upgradeDeadline, this.monotonic() + UPGRADE_TIMEOUT_MS);
            return progress.report(stage, percent);
          }, background);
        } finally { this.activeUpgrade = null; progress.close(); }
      } else if (command.action === 'start_live') {
        await this.startLive(guard);
        if (this.engine.state !== 'running' || this.engine.mode !== 'live' || this.engine.running !== true) throw new Error('启动后任务未处于正式投放状态，请查看 TCL 日志');
        this.rememberResult(binding, command, 'succeeded', '正式投放已启动');
        this.engine.log('info', '已按平台确认启动正式投放；使用本机当前投放参数');
      } else throw new Error('不支持的远程指令');
    } catch (error) {
      this.rememberResult(binding, command, 'failed', error.message || String(error));
      const label = Object.hasOwn(COMMAND_LABELS, command.action) ? COMMAND_LABELS[command.action] : '操作';
      this.engine.log('warn', `远程${label}未完成：` + redact(error.message || String(error), this.getConfig()));
    }
    await this.flushResults();
    // Publish the new fingerprint promptly for the next customer action.
    if (this.timer && command.action === 'add_watch' && command.config_fingerprint !== this.configFingerprint()) {
      await this.pass;
      void this.sync();
    }
  }
  sync() {
    if (this.pass) return this.pass;
    if (this.closed) return Promise.resolve();
    this.pass = (async () => {
      try {
        const binding = this.binding();
        if (!binding) { this.diagnostics.cancel(); return; }
        const key = JSON.stringify([binding.origin, binding.device, binding.wallet, binding.token]);
        if (key !== this.bindingKey) {
          if (this.bindingKey !== null) { this.diagnostics.reset(); this.instanceId = crypto.randomUUID(); this.invalidate(); }
          this.bindingKey = key; this.sequence = 0; this.pendingReport = null;
          this.runtimeEstablished = false; this.legacyUntil = 0; this.legacyMode = false; this.pendingReportUncertain = false;
          this.serverUpgrade = false; this.serverAddWatch = false;
        }
        const requestedAt = this.monotonic();
        // A newly launched instance must establish sequence 1. Reuse that
        // exact report after a lost response instead of getting stuck at 2.
        if (!this.pendingReport) {
          this.pendingReport = this.report();
          // Establish sequence 1 using the original protocol before probing
          // optional capabilities. Old servers reject unknown fields with 422.
          if (!this.runtimeEstablished || this.monotonic() < this.legacyUntil) delete this.pendingReport.supported_actions;
        }
        const client = this.factory(binding.origin, binding.token);
        const sendReport = async () => {
          try { return await client.runtime(this.pendingReport); }
          catch (error) {
            if (!error.status || error.status >= 500) this.pendingReportUncertain = true;
            throw error;
          }
        };
        const sendCompatibleReport = async () => {
          // Roll back one capability at a time. A server without watch
          // commands can still offer upgrades and pause.
          for (const action of ['add_watch', 'upgrade']) {
            if (!this.pendingReport.supported_actions?.includes(action)) continue;
            try { return await sendReport(); }
            catch (error) {
              if (error.status !== 422) throw error;
              if (!this.unchanged(binding) || this.closed) return;
              if (action === 'add_watch') this.serverAddWatch = false;
              else this.serverUpgrade = false;
              this.invalidate();
              this.pendingReport = this.report(this.pendingReportUncertain ? undefined : this.pendingReport.sequence);
              this.pendingReportUncertain = false;
            }
          }
          return sendReport();
        };
        let response;
        try { response = await sendCompatibleReport(); }
        catch (error) {
          if (error.status !== 422 || !Object.hasOwn(this.pendingReport, 'supported_actions')) throw error;
          if (!this.unchanged(binding) || this.closed) return;
          this.legacyUntil = this.monotonic() + 60000;
          // A rolled-back server serializes every queued action as start_live,
          // including a previously queued pause. Change the fingerprint before
          // asking it for commands so those old permissions cannot execute.
          // Repeated rejected probes on an unchanged legacy server do not
          // cancel fresh legacy starts. A lost probe response may have enabled
          // pause on a briefly upgraded server, so treat it as a new downgrade.
          if (!this.legacyMode || this.pendingReportUncertain) this.invalidate();
          this.legacyMode = true;
          // A previous lost response may already have committed this sequence.
          // The legacy handshake is known to exist, so skipping to the next
          // sequence is safe and does not rewrite an accepted report.
          this.pendingReport = this.report(this.pendingReportUncertain ? undefined : this.pendingReport.sequence);
          delete this.pendingReport.supported_actions;
          this.pendingReportUncertain = false;
          response = await sendReport(); // One fallback only; other 422s surface.
        }
        if (!this.unchanged(binding) || this.closed) return;
        if (this.pendingReport.supported_actions) this.legacyMode = false;
        const active = this.activeUpgrade;
        if (active && this.pendingReport.sequence > active.afterSequence) {
          if (requestedAt >= active.lastContact + UPGRADE_TIMEOUT_MS || response?.active_upgrade_id !== active.id) active.revoked = true;
          else active.lastContact = requestedAt;
        }
        this.serverUpgrade = response?.remote_upgrade_supported === true;
        this.serverAddWatch = response?.remote_add_watch_supported === true;
        this.pendingReport = null; this.pendingReportUncertain = false; this.runtimeEstablished = true;
        this.lastSync = new Date().toISOString(); this.error = '';
        const instanceId = this.instanceId;
        this.diagnostics.receive(response?.diagnostic_request, response?.server_time, requestedAt, instanceId, client,
          () => !this.closed && this.instanceId === instanceId && this.unchanged(binding));
        await this.flushResults();
        if (response?.command && !this.execution) {
          this.execution = this.execute(binding, response.command, response.server_time, requestedAt,
            response.upgrade_while_running_supported === true)
            .catch(error => { this.error = redact(error.message, this.getConfig()).slice(0, 500); })
            .finally(() => { this.execution = null; });
        }
      } catch (error) { this.error = redact(error.message || String(error), this.getConfig()).slice(0, 500); }
    })().finally(() => { this.pass = null; });
    return this.pass;
  }
  start() {
    if (this.closed || this.timer) return;
    const tick = async () => { await this.sync(); if (!this.closed) { this.timer = setTimeout(tick, 5000); this.timer.unref(); } };
    this.timer = setTimeout(tick, 0); this.timer.unref();
  }
  async close() { this.closed = true; this.diagnostics.reset(); this.invalidate(); clearTimeout(this.timer); await this.pass; await this.execution; }
  // After close() the poller cannot race this final report or execute any
  // command returned with it. Never wait indefinitely on a weak connection.
  async reportStopped() {
    if (!this.closed || !this.runtimeEstablished || this.engine.running || this.engine.busy) return;
    let timer;
    try {
      const binding = this.binding();
      if (!binding || this.bindingKey !== JSON.stringify([binding.origin, binding.device, binding.wallet, binding.token])) return;
      const report = { ...this.report(), state: 'stopped', last_error: '' };
      if (this.legacyMode) delete report.supported_actions;
      const controller = new AbortController();
      await Promise.race([this.factory(binding.origin, binding.token).runtime(report, controller.signal),
        new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(); }, 1800); })]);
    } catch { /* Last accepted heartbeat remains authoritative when offline. */ }
    finally { clearTimeout(timer); }
  }
}
module.exports = { RuntimeControl };
