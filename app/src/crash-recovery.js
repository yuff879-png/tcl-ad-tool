'use strict';
const crypto = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { version } = require('../package.json');
const { recordFault } = require('./fault-log');

// This is permission to continue one active run, not a saved "auto-start"
// switch. Only the live Electron parent keeps the random half of the proof.
// It never appears in a file, renderer, environment variable or platform API.
const MARK = 'desktop:active-run';
const fingerprint = (key, config, mode) => crypto.createHmac('sha256', key)
  .update(JSON.stringify([version, config, mode])).digest('hex');
const blocked = (reason, message) => Object.assign(new Error(message), { recoveryReason: reason });
const prefix = 'TCL 异常暂停：';

class CrashRecovery {
  constructor({ engine, store, desktop, dataDir, closing, waitMs = 300000, pollMs = 5000 }) {
    Object.assign(this, { engine, store, desktop, dataDir, closing, waitMs, pollMs });
    this.waiting = Boolean(desktop?.restoreExpected);
    if (this.waiting) engine.mode = desktop.restoreMode === 'simulate' ? 'simulate' : 'live';
    this.task = null;
    this.scope = null;
    if (this.waiting) this.timer = setTimeout(() => {
      this.waiting = false;
      this.stopWith('timeout', '桌面连接超时，请核对后手动启动');
    }, 90000).unref();
  }
  get active() { return this.waiting || Boolean(this.task); }
  note(reason, error) { recordFault(this.dataDir, { phase: 'recovery', reason, error }); }
  runState(active, { manualBatch = false } = {}) {
    if (!this.desktop?.onRun) return;
    try {
      if (active) {
        this.cancelled = false;
        this.scope = { key: crypto.randomBytes(32).toString('hex'), manualBatch };
        this.engine.desktopFault = false;
        this.updateProof();
      } else {
        const previous = this.scope;
        this.scope = null;
        this.desktop.onRun(null);
        if (previous) this.store.setMeta(MARK, null);
      }
    } catch (error) { this.disarm(error); }
  }
  disarm(error) {
    this.scope = null;
    this.note('storage', error);
    try { this.desktop.onRun(null, this.engine.mode); } catch {}
  }
  updateProof() {
    if (!this.scope) return;
    try {
      const { key, manualBatch } = this.scope;
      const mode = this.engine.mode;
      this.store.setMeta(MARK, { mode, digest: fingerprint(key, this.engine.getConfig(), mode),
        restricted: manualBatch || this.engine.failureStreak() > 0 });
      this.desktop.onRun(key, mode);
    } catch (error) { this.disarm(error); }
  }
  stopWith(reason, text, error) {
    this.note(reason, error);
    this.engine.state = 'fault';
    this.engine.desktopFault = true;
    this.engine.lastError = prefix + text;
    try { this.engine.log('error', this.engine.lastError); } catch {}
  }
  cancel() {
    if (this.active) {
      try { this.desktop.onRun?.(null); } catch {}
    }
    clearTimeout(this.timer);
    this.waiting = false;
    this.cancelled = true;
    this.controller?.abort();
  }
  resume(key) {
    if (!this.waiting || this.closing()) return;
    this.waiting = false;
    clearTimeout(this.timer);
    this.controller = new AbortController();
    this.task = this.restore(key).catch(error => {
      if (this.cancelled || this.closing()) { this.note('cancelled'); return; }
      this.stopWith(error.recoveryReason || 'blocked', error.recoveryReason
        ? error.message : '续扫预检未通过，请检查节点、平台策略、余额和补扫上限后手动启动', error);
    }).finally(() => { this.task = null; });
    return this.task;
  }
  async restore(key) {
    const { engine, store } = this;
    const mark = store.transaction(() => {
      const saved = store.getMeta(MARK);
      store.setMeta(MARK, null); // Consume before doing network I/O.
      return saved;
    });
    if (!mark || !['live', 'simulate'].includes(mark.mode) || (this.desktop.restoreMode && this.desktop.restoreMode !== mark.mode)
      || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
      throw blocked('blocked', '无法核实上一次任务，请手动启动');
    const end = performance.now() + this.waitMs;
    const assertCurrent = () => {
      if (this.cancelled || this.closing() || engine.closed) throw blocked('cancelled', '已取消自动恢复');
      if (performance.now() >= end) throw blocked('timeout', '核查或预检超时，请核对投放记录后手动启动');
      if (fingerprint(key, engine.getConfig(), mark.mode) !== mark.digest)
        throw blocked('changed', '设置已变化，请重新核对投放参数');
      if (engine.failure) throw blocked('blocked', '后台核查异常，请先处理故障');
    };
    assertCurrent();
    engine.mode = mark.mode;
    if (mark.restricted !== false || engine.getConfig().maxPerRun > 0)
      throw blocked('blocked', '手动批次、有数量上限或存在连续失败，请核对后手动启动');
    const pending = () => store.pending().length || store.unresolvedEnergyOrders().length;
    if (pending()) {
      this.note('pending');
      // Reconcile only. Neither a missing receipt nor a timeout permits replay.
      while (pending()) {
        assertCurrent();
        await engine.reconcile({ assertCurrent });
        assertCurrent();
        if (!pending()) break;
        const remaining = end - performance.now();
        if (remaining <= 0) throw blocked('pending', '原交易或平台订单仍待核实，请先核对投放记录');
        await sleep(Math.min(remaining, this.pollMs), undefined, { signal: this.controller.signal });
      }
    }
    assertCurrent();
    await engine.start(mark.mode, undefined, null, { assertCurrent, crashResume: true });
    if (engine.running) {
      this.note('resumed');
      try { engine.log('info', '投放后台已自动恢复，接着上次区块扫描，保留原等待队列'); } catch {}
    }
  }
}
module.exports = { CrashRecovery };
