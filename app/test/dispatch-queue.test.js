'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TronWeb } = require('tronweb');
const { Engine } = require('../src/engine');
const { EnergyPolicy } = require('../src/energy-policy');
const { RentalClient } = require('../src/rental-client');
const { Store } = require('../src/store');
const { config, address, FakeChain } = require('./fixtures');
const { decimalUnits } = require('../src/config');

const later = seconds => new Date(Date.now() + seconds * 1000).toISOString();
const noBroadcast = (code, fields) => Object.assign(new Error('等待投放'), {
  status: 409, code, broadcastStarted: false, ...fields,
});

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-dispatch-queue-'));
  const c = config({ maxPerRun: 0, minEnergy: 100, energyTransport: 'platform', platformUrl: 'https://energy.example',
    platformToken: 'fixture-device-token', platformDeviceId: 'device-1', platformWallet: address(1) });
  let policy = { device_id: 'device-1', wallet_address: address(1), revision: 1, desired_mode: 'seamless', effective_mode: 'seamless',
    transition_state: 'stable', valid_until: later(90), price_sun: 950000, max_fee_limit_sun: '10000000',
    enabled: true, trx_stop_sun: 15000000, trx_resume_sun: 20000000, auto_resume: true, low_trx_latched: false,
    dispatch_schedule_enabled: true };
  const f = { c, signatures: 0, ordinary: [], local: 0, gateways: [], permits: 0, retires: [], presences: [], cancels: [],
    energy: 100000, staked: 800, free: 500, energyEstimate: 65000, jobs: new Map() };
  const queue = (id, extra) => {
    const job = f.jobs.get(id);
    if (!job) throw Object.assign(new Error('missing'), { status: 404, code: 'energy_schedule_not_found' });
    return { ...job, ...extra };
  };
  const client = {
    async policy() { return { ...policy }; },
    async ack() { return { ...policy }; },
    async admit(input) {
      if (f.allowSeamless) return { admission_id: 'seamless-admission', expires_at: later(30), price_sun: 950000 };
      const { intent_id: id, contract_address, recipient_address, amount_raw } = input;
      const job = { intent_id: id, order_id: 'order-' + id, contract_address, recipient_address, amount_raw, state: 'waiting',
        route: null, next_at: later(3600) };
      f.jobs.set(id, job);
      if (f.loseAdmit) throw new Error('lost admit');
      throw noBroadcast('energy_schedule_wait', { intentId: id, orderId: job.order_id, nextAt: job.next_at });
    },
    async submit(input) {
      f.gateways.push(input);
      const saved = f.store.unresolvedEnergyOrders()[0];
      return pendingOrder(saved.intent_id, saved.order_id || 'normal-order', input.txid);
    },
    async dispatchQueue(id) { return queue(id); },
    async dispatchPresence(id, ready) {
      f.presences.push({ id, ready });
      if (!ready) return queue(id);
      return queue(id, { admission_id: 'ordinary-' + ++f.permits, valid_until: later(f.permitSeconds ?? 12) });
    },
    async dispatchOrdinarySubmit(id, input) {
      f.ordinary.push(input);
      const job = queue(id);
      if (f.loseOrdinary) throw new Error('lost ordinary submit');
      if (f.rejectOrdinary) {
        const proof = { code: 'energy_schedule_resources_wait', broadcast_started: false, order_id: job.order_id,
          intent_id: id, admission_id: input.admission_id, txid: input.txid };
        throw noBroadcast(proof.code, { waitProof: proof });
      }
      return pendingOrder(id, job.order_id, input.txid);
    },
    async order(id) {
      const job = [...f.jobs.values()].find(item => item.order_id === id);
      return { id, intent_id: job.intent_id, txid: null, status: 'cancelled',
        broadcast_started: false, billing_status: 'released', service_status: 'not_delivered', tx_status: 'not_broadcast' };
    },
    async dispatchRetire(id, input) {
      f.retires.push(input);
      const current = queue(id);
      return { ...current, wait_proof: { code: 'energy_schedule_wait', broadcast_started: false,
        order_id: current.order_id, intent_id: id, admission_id: input.admission_id,
        txid: f.badProof ? 'a'.repeat(64) : input.txid } };
    },
    async dispatchCancel(id) {
      f.cancels.push(id);
      if (f.loseCancel) throw new Error('cancel response lost');
      return queue(id, { state: 'cancelled' });
    },
  };
  const open = () => {
    f.store = new Store(directory);
    f.engine = new Engine(f.store, () => c, cfg => {
      const chain = new FakeChain(cfg);
      chain.transferEnergy = async () => f.energyEstimate;
      const resources = chain.resources.bind(chain);
      chain.resources = async () => ({ ...(await resources()), energy: f.energy,
        stakedBandwidth: f.staked, freeBandwidth: f.free });
      chain.buildTransfer = async (row, decimals) => {
        const expiration = Date.now() + 60000;
        const raw_data = { ref_block_bytes: '0123', ref_block_hash: '0123456789abcdef', expiration,
          timestamp: Date.now(), fee_limit: 10000000, contract: [{ type: 'TriggerSmartContract',
            parameter: { type_url: 'type.googleapis.com/protocol.TriggerSmartContract', value: {
              owner_address: TronWeb.address.toHex(chain.wallet), contract_address: TronWeb.address.toHex(row.token), data: 'a9059cbb' + '0'.repeat(128),
            } } }] };
        return { row, transaction: { raw_data }, rawAmount: decimalUnits(row.amount, decimals).toString() };
      };
      chain.signTransfer = async ({ row, transaction, rawAmount }) => {
        await f.onSign?.();
        const txid = (++f.signatures).toString(16).padStart(64, '1');
        chain.transfers.set(txid, { ...row, rawAmount });
        return { signed: transaction, txid, rawAmount, wallet: chain.wallet };
      };
      chain.buildAndSign = async (row, decimals) => chain.signTransfer(await chain.buildTransfer(row, decimals));
      chain.broadcast = async () => { f.local++; return { result: true }; };
      return chain;
    });
    f.energyPolicy = new EnergyPolicy(() => c, { factory: () => client });
    f.engine.energyPolicy = f.energyPolicy;
    f.engine.loop = async () => {};
    f.engine.startBackgroundConfirmation = () => {};
  };
  const close = async () => { await f.energyPolicy.close(); await f.engine.close(); f.store.close(); };
  open();
  t.after(async () => { await close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await f.engine.start('live');
  f.reopen = async () => { await close(); open(); };
  f.patch = changes => { policy = { ...policy, ...changes, revision: policy.revision + 1 }; };
  f.offer = n => {
    assert.ok(f.store.offer('live', { to: address(n), txid: n.toString(16).padStart(64, 'a'), asset: 'TRX', amount: '150' }, c, 11));
    return f.store.queued('live').find(row => row.address === address(n));
  };
  f.hold = async (n = 3) => {
    const row = f.offer(n);
    assert.equal(await f.engine.sendNext(), false);
    return { row, saved: f.store.energyOrder(row.id) };
  };
  f.ready = (saved, route = 'ordinary') => {
    Object.assign(f.jobs.get(saved.intent_id), { route, state: 'ready', next_at: null });
    f.patch({ desired_mode: route === 'ordinary' ? 'local' : 'seamless',
      effective_mode: route === 'ordinary' ? 'local' : 'seamless' });
  };
  return f;
}

function pendingOrder(intent, id, txid) {
  return { id, intent_id: intent, txid, status: 'pending', route: 'local',
    broadcast_started: true, billing_status: 'free', service_status: 'not_needed', tx_status: 'pending' };
}

test('dispatch client negotiates capability and parses wait without exposing it in policy snapshot', async () => {
  const client = new RentalClient('https://energy.example', 'fixture', { fetch: async (url, request) => {
    assert.ok(url.endsWith('/admit'));
    assert.equal(request.headers['X-Energy-Capabilities'], 'dispatch_schedule_v1');
    return new Response(JSON.stringify({ detail: { code: 'energy_schedule_wait', broadcast_started: false,
      order_id: 'order', intent_id: 'intent', next_at: '2026-12-10T04:00:00Z' } }), { status: 409 });
  } });
  await assert.rejects(client.admit({}), error => error.orderId === 'order' && error.intentId === 'intent'
    && error.nextAt === '2026-12-10T04:00:00Z' && error.broadcastStarted === false);
});

test('unsigned overflow survives restart and sends exactly once through ordinary relay with original intent', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  assert.equal(f.signatures, 0);
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.store.get(row.id).txid, null);
  assert.equal(f.store.retryInfo(row).attempts, 0);
  await f.reopen();
  assert.equal(await f.engine.sendNext(), false);
  f.ready(saved);
  await f.engine.start('live');
  assert.equal((await f.engine.sendNext()), true);
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(f.store.energyOrder(row.id).intent_id, saved.intent_id);
  assert.equal(f.signatures, 1);
  assert.equal(f.ordinary.length, 1);
  assert.equal(f.gateways.length, 0);
  assert.equal(f.local, 0);
});

test('held row does not block new ordinary work when it is outside its release time', async t => {
  const f = await fixture(t), { row } = await f.hold(), fresh = f.offer(4);
  f.patch({ desired_mode: 'local', effective_mode: 'local' });
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(await f.engine.sendNext(), true);
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.store.get(fresh.id).status, 'executed');
  assert.equal(f.local, 1);
  assert.equal(f.ordinary.length, 0);
});

test('explicit restart in the ordinary window may request delegated energy for a held delivery', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  await f.reopen();
  f.ready(saved);
  f.energy = 50;
  await f.engine.start('live');
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(f.presences[0].ready, true);
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.signatures, 0);
});

test('local cancellation remains durable until scoped server cancellation is confirmed', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  f.store.update(row.id, 'cancelled');
  f.loseCancel = true;
  await f.engine.syncEnergyOrders();
  assert.ok(f.engine.dispatch.get(row.id));
  const key = 'delivery-dispatch-wait:' + row.id;
  f.store.setMeta(key, { ...f.store.getMeta(key), cancelAfter: 0 });
  f.loseCancel = false;
  await f.reopen();
  await f.engine.syncEnergyOrders();
  assert.deepEqual(f.cancels, [saved.intent_id, saved.intent_id]);
  assert.equal(f.engine.dispatch.get(row.id), null);
  assert.equal(f.store.get(row.id).status, 'cancelled');
  assert.equal(f.signatures, 0);
});

test('lost unsigned response cannot bypass server hold during mode change', async t => {
  const f = await fixture(t);
  f.loseAdmit = true;
  const { row, saved } = await f.hold();
  f.ready(saved);
  assert.equal(await f.engine.sendNext(), true);
  assert.equal(f.local, 0);
  assert.equal(f.store.energyOrder(row.id).intent_id, saved.intent_id);
  assert.equal(f.ordinary.length, 1);
});

test('ordinary relay waits for actual energy, a sufficient bandwidth pool, and a current permit', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  f.ready(saved);
  f.energy = 500;
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(f.permits, 1);
  assert.equal(f.presences[0].ready, true);
  assert.equal(f.signatures, 0);
  f.energy = 100000;
  f.staked = f.free = 200;
  f.ready(saved);
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(f.signatures, 0);
  f.staked = 500;
  f.permitSeconds = -1;
  f.ready(saved);
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(f.signatures, 0);
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.ordinary.length, 0);
});

test('pause during ordinary signing leaves the job held and does not submit', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  f.ready(saved);
  f.onSign = () => f.engine.stop();
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(f.signatures, 1);
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.ordinary.length, 0);
  assert.equal(f.presences.at(-1).ready, false);
});

test('expired lost ordinary submission is reviewed until the exact permit and hash are retired', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  f.ready(saved);
  f.loseOrdinary = true;
  assert.equal(await f.engine.sendNext(), true);
  const sig = f.ordinary[0];
  assert.equal(f.store.get(row.id).status, 'uncertain');
  await f.engine.syncEnergyOrders();
  assert.equal(f.retires.length, 0);
  const key = 'delivery-energy-submit-context:' + row.id;
  f.store.setMeta(key, { ...f.store.getMeta(key), ordinaryPermitUntil: later(-1) });
  f.badProof = true;
  await f.engine.syncEnergyOrders();
  assert.equal(f.store.get(row.id).status, 'uncertain');
  f.badProof = false;
  await f.engine.syncEnergyOrders();
  assert.deepEqual(f.retires.at(-1), { admission_id: sig.admission_id, txid: sig.txid });
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.store.attempt(sig.txid).status, 'not_broadcast');
  assert.equal(f.ordinary.length, 1);
  assert.equal(f.local, 0);
});

test('documented pre-dispatch resource rejection is requeued without recording a failed attempt', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  f.ready(saved);
  f.rejectOrdinary = true;
  assert.equal(await f.engine.sendNext(), false);
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.store.retryInfo(row).attempts, 0);
  assert.equal(f.store.attempt(f.ordinary[0].txid).status, 'not_broadcast');
  assert.equal(f.engine.failureStreak(), 0);
});

test('switching the schedule off can release the held intent through seamless when server allows', async t => {
  const f = await fixture(t), { row, saved } = await f.hold();
  f.ready(saved, 'seamless');
  f.patch({ dispatch_schedule_enabled: false });
  f.allowSeamless = true;
  assert.equal(await f.engine.sendNext(), true);
  assert.equal(f.store.energyOrder(row.id).intent_id, saved.intent_id);
  assert.equal(f.gateways.length, 1);
  assert.equal(f.ordinary.length, 0);
});
