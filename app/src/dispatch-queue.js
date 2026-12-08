'use strict';
const { decimalUnits, effectiveConfig, formatUnits, redact, walletAddress } = require('./config');
const { waitError } = require('./energy-policy');
const { singleSignatureBandwidth } = require('./chain');

const DISPATCH_WAIT = '等待投放';
const RECHECK_MS = 5000;
const waitCodes = new Set(['energy_schedule_wait', 'energy_schedule_resources_wait']);
const waitKey = id => 'delivery-dispatch-wait:' + id;
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;

class DispatchQueue {
  constructor(engine) { this.engine = engine; this.store = engine.store; this.presence = null; }
  enabled() { return this.engine.energyPolicy?.value?.dispatch_schedule_enabled === true; }
  get(id) { const item = this.store.getMeta(waitKey(id)); return item?.active ? item : null; }
  clear(id) { this.store.db.prepare('DELETE FROM meta WHERE key=?').run(waitKey(id)); }
  selection(mode) {
    const engine = this.engine, c = engine.config, linked = engine.energyPolicy?.linked();
    return { origin: linked ? c.platformUrl : null, device: linked ? c.platformDeviceId : null,
      wallet: linked ? c.platformWallet : null, now: Date.now(), revision: engine.energyPolicy?.value?.revision,
      skipBalanceWait: this.enabled() && mode === 'local' };
  }
  context(row, saved) {
    return { intentId: saved.intent_id, platformOrigin: saved.platform_origin, deviceId: saved.device_id,
      wallet: walletAddress(this.engine.config), assetType: row.asset_type, token: row.token, amount: row.amount,
      rpc: row.rpc, recipient: row.address };
  }
  matches(row, saved, item) {
    if (!saved || !item) return false;
    const c = effectiveConfig(this.engine.getConfig()), context = this.context(row, saved);
    return c.energyTransport === 'platform' && context.platformOrigin === c.platformUrl && context.deviceId === c.platformDeviceId
      && context.wallet === c.platformWallet && context.wallet === walletAddress(c) && row.asset_type === 'TRC20'
      && row.token === c.tokenContract && row.amount === c.sendAmount && row.rpc === c.rpcUrl
      && Object.keys(context).every(field => context[field] === item.context?.[field]);
  }
  remember(row, saved, { probe = false, nextAt } = {}) {
    const now = Date.now(), scheduled = time(nextAt);
    const nextCheck = Number.isFinite(scheduled) ? Math.max(now + RECHECK_MS, scheduled) : now + RECHECK_MS;
    this.store.setMeta(waitKey(row.id), { active: true, context: this.context(row, saved), probe,
      revision: this.engine.energyPolicy?.value?.revision, nextCheck });
  }
  beforeAdmit(row, saved) {
    if (this.enabled() && !this.get(row.id)) this.remember(row, saved, { probe: true });
  }
  admitted(row) { if (this.get(row.id)?.probe) this.clear(row.id); }
  recordUnsignedWait(row, saved, error) {
    if (error.status !== 409 || error.code !== 'energy_schedule_wait' || error.broadcastStarted !== false
      || error.intentId !== saved.intent_id || typeof error.orderId !== 'string' || !error.orderId
      || saved.submitted || row.txid || (saved.order_id && saved.order_id !== error.orderId)) return false;
    this.store.transaction(() => {
      this.store.updateEnergyOrder(row.id, { order_id: error.orderId });
      this.remember(row, saved, { nextAt: error.nextAt });
    });
    return true;
  }
  matchesPermit(row, saved, value) {
    const decimals = this.engine.preflightResult.token.decimals;
    return value?.intent_id === saved.intent_id && typeof value.order_id === 'string' && value.order_id
      && (!saved.order_id || saved.order_id === value.order_id)
      && value.recipient_address === row.address && value.contract_address === row.token
      && String(value.amount_raw) === decimalUnits(row.amount, decimals).toString();
  }
  delay(row, saved, item, state) {
    this.remember(row, saved, { probe: item.probe, nextAt: state?.next_at });
    return false;
  }
  withdrawPresence(presence = this.presence) {
    if (!presence) return;
    if (this.presence === presence) this.presence = null;
    void presence.client.dispatchPresence(presence.intent, false).catch(() => {});
  }
  async syncCancelled(config) {
    const row = this.store.pendingDispatchCancel(config, this.engine.activeDeliveryId, Date.now());
    if (!row) return;
    const item = this.get(row.id);
    const saved = this.store.energyOrder(row.id);
    if (!item || !saved || saved.submitted || saved.intent_id !== item.context?.intentId) return;
    try {
      const result = await this.engine.energyPolicy.client().dispatchCancel(saved.intent_id);
      if (result?.state === 'cancelled' && result.intent_id === saved.intent_id
        && (!saved.order_id || result.order_id === saved.order_id)) {
        this.clear(row.id);
        return;
      }
    } catch (error) {
      if (item.probe && error.status === 404 && error.code === 'energy_schedule_not_found') {
        this.clear(row.id);
        return;
      }
    }
    this.store.setMeta(waitKey(row.id), { ...item, cancelAfter: Date.now() + RECHECK_MS });
  }
  async release(row, item, mode) {
    const e = this.engine, saved = this.store.energyOrder(row.id);
    if (!this.matches(row, saved, item) || saved.submitted || row.txid) return false;
    const client = e.energyPolicy.client();
    try {
      const state = await client.dispatchQueue(saved.intent_id);
      if (!e.running) return false;
      if (!this.matchesPermit(row, saved, state)) throw new Error('平台等待任务与原投放记录不匹配');
      if (state.state === 'cancelled') {
        this.store.transaction(() => {
          this.clear(row.id);
          this.store.update(row.id, 'skipped', { detail: '平台已取消尚未发送的任务' });
        });
        return true;
      }
      if (state.state !== 'ready') return this.delay(row, saved, item, state);
      if (state.route === 'seamless' && mode === 'seamless') return e.deliverSeamless(row);
      if (state.route !== 'ordinary' || mode !== 'local') return this.delay(row, saved, item, state);
      return await this.sendOrdinary(row, saved, client, item);
    } catch (error) {
      if (item.probe && error.status === 404 && error.code === 'energy_schedule_not_found') {
        this.clear(row.id);
        return false;
      }
      e.resourceWait = DISPATCH_WAIT;
      return this.delay(row, saved, item);
    }
  }
  async sendOrdinary(row, saved, client, item) {
    const e = this.engine, policy = e.energyPolicy.value, c = e.config;
    const routeCurrent = () => e.running && e.energyPolicy.requireMode() === 'local'
      && e.energyPolicy.value.revision === policy.revision && this.matches(row, saved, item);
    const token = e.preflightResult.token;
    const localFee = decimalUnits(c.feeLimitTrx, 6), platformFee = BigInt(policy.max_fee_limit_sun);
    if (platformFee <= 0n) throw waitError('平台暂未提供有效平台费用上限');
    const signingConfig = { ...c, feeLimitTrx: formatUnits(platformFee < localFee ? platformFee : localFee, 6) };
    const chain = e.getChain(signingConfig);
    const rawAmount = decimalUnits(row.amount, token.decimals);
    const estimate = await chain.transferEnergy(row, rawAmount.toString());
    if (!Number.isSafeInteger(estimate) || estimate <= 0) throw waitError('等待有效能量估算');
    const required = Math.max(estimate, c.minEnergy);
    const balance = { ...token, rawBalance: await chain.tokenBalance() };
    const resources = await chain.resources();
    e.wallet = resources; e.lastResourceAt = Date.now();
    e.checkFunds(resources, balance, signingConfig, rawAmount, { requireEnergy: false });
    const bandwidth = Math.max(resources.stakedBandwidth, resources.freeBandwidth);
    if (!Number.isSafeInteger(bandwidth) || bandwidth <= c.bandwidthMargin) throw waitError('等待钱包带宽充足');
    const unsigned = await chain.buildTransfer(row, token.decimals);
    if (bandwidth < singleSignatureBandwidth(unsigned.transaction) + c.bandwidthMargin) throw waitError('等待本笔交易带宽充足');
    if (!routeCurrent()) return false;

    const presence = { client, intent: saved.intent_id };
    this.presence = presence;
    const permit = await client.dispatchPresence(saved.intent_id, true);
    if (!e.running) {
      this.withdrawPresence(presence);
      return false;
    }
    const permitCurrent = () => routeCurrent() && time(permit?.valid_until) > Date.now();
    if (!this.matchesPermit(row, saved, permit) || permit.state !== 'ready' || permit.route !== 'ordinary'
      || typeof permit.admission_id !== 'string' || !permit.admission_id || !permitCurrent()) {
      return this.delay(row, saved, item, permit);
    }
    if (resources.energy < required) throw waitError('等待钱包能量充足');
    if (unsigned.transaction.raw_data.expiration < Date.now() + 30000) return false;
    const prepared = await chain.signTransfer(unsigned);
    if (!permitCurrent() || prepared.signed.raw_data.expiration < Date.now() + 30000) return false;

    this.store.updateEnergyOrder(row.id, { order_id: permit.order_id, price_sun: '0' });
    e.stageEnergySubmit(row, saved, prepared, permit.admission_id, permit.valid_until);
    try {
      const result = await client.dispatchOrdinarySubmit(saved.intent_id, {
        admission_id: permit.admission_id, txid: prepared.txid, signed_transaction: prepared.signed,
      });
      e.acceptEnergyOrder(row.id, result);
    } catch (error) {
      e.recordEnergySubmitError(row.id, error);
      if (error.status === 409 && error.broadcastStarted === false && this.restore(row.id, error.waitProof, error.nextAt)) return false;
      this.store.updateEnergyOrder(row.id, { detail: redact(error.message, e.getConfig()) + '；继续查询原订单' });
      e.log('warn', `平台提交结果未确定，保留原订单并后台核查：${prepared.txid}`);
    }
    return true;
  }
  restore(id, proof, nextAt) {
    const e = this.engine, saved = this.store.energyOrder(id), row = this.store.get(id);
    const context = e.energyWaitContext(row, saved, proof);
    if (!context || !waitCodes.has(proof.code)) return false;
    this.store.transaction(() => {
      e.retireEnergySignature(row, proof, DISPATCH_WAIT);
      this.remember(row, saved, { nextAt: nextAt ?? proof.next_at });
    });
    e.outcomes.delete(id); e.refreshSent();
    if (!e.running) e.manualBatches.holdUnsent();
    e.resourceWait = DISPATCH_WAIT;
    return true;
  }
}

module.exports = { DispatchQueue };
