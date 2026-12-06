'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Store } = require('../src/store');
const { Engine } = require('../src/engine');
const { EnergyPolicy } = require('../src/energy-policy');
const { RentalClient } = require('../src/rental-client');
const { config, FakeChain, address } = require('./fixtures');

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-balance-wait-'));
  const c = config({ maxPerRun: 0, unfinishedPolicy: 'skip', energyTransport: 'platform', platformUrl: 'https://energy.example',
    platformToken: 'fixture-device-token', platformDeviceId: 'device-1', platformWallet: address(1) });
  let policy = { device_id: 'device-1', wallet_address: address(1), revision: 1, desired_mode: 'seamless', effective_mode: 'seamless',
    transition_state: 'stable', valid_until: new Date(Date.now() + 60000).toISOString(), price_sun: 950000,
    max_fee_limit_sun: 10000000, trx_stop_sun: 15000000, trx_resume_sun: 20000000,
    auto_resume: true, low_trx_latched: false, enabled: true };
  const f = { directory, c, admits: [], submissions: [], queries: [], chains: [], signatures: 0, forwarded: 0,
    insufficient: true, lost: false, afterSubmit: null, returned: null };
  const client = {
    async policy() { return { ...policy }; },
    async ack() { return { ...policy }; },
    async admit(input) {
      f.admits.push(input);
      if (f.insufficient && f.returned?.balance_waiting && !f.free) {
        throw Object.assign(new Error('平台可用余额不足'), { status: 409, code: 'energy_balance_wait', broadcastStarted: false });
      }
      return { admission_id: 'permit-' + f.admits.length, expires_at: new Date(Date.now() + 20000).toISOString(), price_sun: 950000 };
    },
    async submit(input) {
      f.submissions.push(input);
      const intent = f.admits.at(-1).intent_id;
      if (f.insufficient && !f.free) {
        const proof = { code: 'energy_balance_wait', broadcast_started: false, order_id: 'order-' + intent,
          intent_id: intent, admission_id: input.admission_id, txid: input.txid };
        f.returned = { id: proof.order_id, intent_id: intent, txid: null, status: 'cancelled', balance_waiting: true,
          broadcast_started: false, service_status: 'not_delivered', billing_status: 'released', tx_status: 'not_broadcast',
          charge_sun: 950000, wait_proof: proof, wait_proofs: [proof] };
        await f.afterSubmit?.();
        if (f.lost) throw new Error('response lost');
        throw Object.assign(new Error('平台可用余额不足'), { status: 409, code: 'energy_balance_wait', broadcastStarted: false, waitProof: proof });
      }
      f.forwarded++;
      f.returned = { id: 'order-' + intent, intent_id: intent, txid: input.txid, status: 'pending', broadcast_started: true,
        service_status: f.free ? 'not_needed' : 'unknown', billing_status: f.free ? 'free' : 'frozen', tx_status: 'pending', charge_sun: f.free ? 0 : 950000 };
      return f.returned;
    },
    async byIntent(id, proof) { f.queries.push({ id, proof, kind: 'intent' }); return f.returned; },
    async order(id, proof) { f.queries.push({ id, proof, kind: 'order' }); return f.returned; },
  };
  f.client = client;
  const open = () => {
    f.store = new Store(directory);
    f.engine = new Engine(f.store, () => c, cfg => {
      const chain = new FakeChain(cfg), build = chain.buildAndSign.bind(chain);
      chain.buildAndSign = async (...args) => { chain.signed = f.signatures++; return build(...args); };
      f.chains.push(chain); return chain;
    });
    f.policy = new EnergyPolicy(() => c, { factory: () => client });
    f.engine.energyPolicy = f.policy;
    f.engine.loop = async () => {};
    f.engine.startBackgroundConfirmation = () => {};
  };
  f.reopen = async () => { await f.policy.close(); await f.engine.close(); f.store.close(); open(); };
  f.changePolicy = patch => { policy = { ...policy, ...patch }; };
  open();
  t.after(async () => { await f.policy.close(); await f.engine.close(); f.store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await f.engine.start('live');
  f.offer = (n = 3) => {
    f.store.offer('live', { to: address(n), txid: n.toString(16).padStart(64, 'a'), asset: 'TRX', amount: '150' }, c, 11);
    return f.store.queued('live').at(-1);
  };
  return f;
}

test('balance proof survives HTTP parsing and precise old-permit lookup parameters', async () => {
  const proof = { code: 'energy_balance_wait', broadcast_started: false, order_id: 'o', intent_id: 'i', admission_id: 'a', txid: 'b'.repeat(64) };
  const urls = [];
  const client = new RentalClient('https://energy.example', 'fixture', { fetch: async url => {
    urls.push(url);
    return new Response(JSON.stringify({ detail: { code: 'energy_balance_wait', broadcast_started: false, wait_proof: proof } }), { status: 409 });
  } });
  await assert.rejects(client.submit({}), e => e.code === 'energy_balance_wait' && e.broadcastStarted === false && e.waitProof.txid === proof.txid);
  await assert.rejects(client.byIntent('i', { admissionId: 'a /', txid: proof.txid }));
  await assert.rejects(client.order('o', { admissionId: 'a /', txid: proof.txid }));
  assert.ok(urls.slice(1).every(url => url.includes('admission_id=a%20%2F&txid=' + proof.txid)));
});

test('repeated shortage keeps one original job without failures or signatures; top-up sends it once', async t => {
  const f = await fixture(t), row = f.offer();
  await f.engine.sendNext();
  const saved = f.store.energyOrder(row.id), txid = f.submissions[0].txid;
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(saved.submitted, 0); assert.equal(f.store.pending().length, 0);
  assert.equal(f.store.attempt(txid).status, 'not_broadcast');
  for (let n = 0; n < 6; n++) await f.engine.sendNext();
  assert.equal(f.signatures, 1); assert.equal(f.submissions.length, 1); assert.equal(f.forwarded, 0);
  assert.equal(f.engine.running, true); assert.equal(f.engine.failureStreak(), 0);
  assert.equal(f.store.retryInfo(f.store.get(row.id)).attempts, 0);
  assert.equal(f.store.retryInfo(f.store.get(row.id)).exhausted, 0);
  assert.match(f.engine.resourceWait, /充值到账后自动继续/);
  f.insufficient = false;
  await f.engine.sendNext(); await f.engine.sendNext();
  assert.equal(f.submissions.length, 2); assert.equal(f.forwarded, 1);
  assert.equal(f.admits.at(-1).intent_id, saved.intent_id);
  assert.notEqual(f.submissions[1].txid, txid);
  assert.notEqual(f.submissions[1].admission_id, f.submissions[0].admission_id);
  assert.equal(f.store.energyOrder(row.id).intent_id, saved.intent_id);
});

test('lost rejection response is recovered by exact intent proof without resubmitting the old signature', async t => {
  const f = await fixture(t), row = f.offer(); f.lost = true;
  await f.engine.sendNext();
  const old = f.store.energyOrder(row.id);
  assert.equal(f.store.get(row.id).status, 'uncertain'); assert.equal(old.submitted, 1);
  await f.engine.sendNext(); assert.equal(f.submissions.length, 1);
  await f.engine.syncEnergyOrders();
  assert.deepEqual(f.queries[0], { id: old.intent_id, kind: 'intent', proof: { admissionId: old.admission_id, txid: old.txid } });
  assert.equal(f.store.get(row.id).status, 'queued'); assert.equal(f.engine.failureStreak(), 0);
  f.insufficient = false;
  await f.engine.sendNext(); assert.equal(f.forwarded, 1);
  assert.notEqual(f.submissions[1].txid, old.txid);
});

for (const field of ['intent_id', 'admission_id', 'txid', 'order_id', 'broadcast_started']) {
  test('unmatched ' + field + ' proof never clears the submitted marker', async t => {
    const f = await fixture(t), row = f.offer(); f.lost = true;
    await f.engine.sendNext();
    const bad = { ...f.returned.wait_proof, [field]: field === 'broadcast_started' ? true : 'other' };
    f.returned.wait_proof = bad; f.returned.wait_proofs = [bad];
    await f.engine.syncEnergyOrders();
    assert.equal(f.store.get(row.id).status, 'uncertain'); assert.equal(f.store.energyOrder(row.id).submitted, 1);
    assert.equal(f.engine.failureStreak(), 0); assert.equal(f.submissions.length, 1);
  });
}

test('an already forwarded order cannot be reset using a previous wait proof', async t => {
  const f = await fixture(t), row = f.offer(); f.lost = true;
  await f.engine.sendNext();
  f.returned = { ...f.returned, status: 'pending', txid: f.submissions[0].txid, broadcast_started: true,
    billing_status: 'frozen', tx_status: 'pending', service_status: 'unknown' };
  await f.engine.syncEnergyOrders();
  assert.equal(f.store.energyOrder(row.id).submitted, 1); assert.equal(f.store.get(row.id).status, 'uncertain');
  await f.engine.sendNext(); assert.equal(f.submissions.length, 1);
});

test('a later ambiguous submission clears the old zero fee and cannot consume the earlier signature proof', async t => {
  const f = await fixture(t), row = f.offer(); await f.engine.sendNext();
  const old = structuredClone(f.returned); f.insufficient = false;
  f.client.submit = async input => { f.submissions.push(input); throw new Error('network response lost'); };
  await f.engine.sendNext();
  assert.equal(f.store.energyOrder(row.id).customer_fee_sun, null);
  assert.equal(f.store.energyOrder(row.id).billing_status, null);
  f.returned = old;
  await f.engine.syncEnergyOrders();
  assert.equal(f.store.energyOrder(row.id).submitted, 1); assert.equal(f.store.get(row.id).status, 'uncertain');
  assert.equal(f.engine.failureStreak(), 0);
  assert.equal(f.queries[0].proof.admissionId, f.submissions[1].admission_id);
});

test('pause while rejection is in flight retains the job but top-up never starts a stopped task', async t => {
  const f = await fixture(t), row = f.offer(); f.afterSubmit = () => f.engine.stop();
  await f.engine.sendNext(); f.insufficient = false;
  await f.engine.syncEnergyOrders(); await f.engine.sendNext();
  assert.equal(f.engine.running, false); assert.equal(f.store.get(row.id).status, 'queued'); assert.equal(f.forwarded, 0);
  assert.equal(f.submissions.length, 1);
});

test('restart can recover a lost proof while stopped, preserves only the exact waiting job, then resumes on explicit start', async t => {
  const f = await fixture(t), row = f.offer(), unrelated = f.offer(4); f.lost = true;
  await f.engine.sendNext(); const intent = f.store.energyOrder(row.id).intent_id;
  await f.reopen();
  await f.engine.syncEnergyOrders(); f.insufficient = false;
  await f.engine.sendNext(); assert.equal(f.engine.running, false); assert.equal(f.forwarded, 0);
  assert.equal(f.store.get(row.id).status, 'queued');
  await f.engine.start('live');
  assert.equal(f.store.get(row.id).status, 'queued');
  assert.equal(f.store.get(unrelated.id).status, 'skipped_restart');
  await f.engine.sendNext();
  assert.equal(f.forwarded, 1); assert.equal(f.store.energyOrder(row.id).intent_id, intent);
});

test('expired or switched policy waits, and restored seamless policy resumes the same job', async t => {
  const f = await fixture(t), row = f.offer(); await f.engine.sendNext(); f.insufficient = false;
  f.changePolicy({ valid_until: new Date(Date.now() - 1000).toISOString() });
  await f.engine.sendNext(); assert.equal(f.forwarded, 0);
  f.changePolicy({ valid_until: new Date(Date.now() + 60000).toISOString(), desired_mode: 'local', effective_mode: 'local', revision: 2 });
  await f.engine.sendNext(); assert.equal(f.forwarded, 0); assert.equal(f.submissions.length, 1);
  f.changePolicy({ desired_mode: 'seamless', effective_mode: 'seamless', revision: 3 });
  await f.engine.sendNext(); assert.equal(f.forwarded, 1); assert.equal(f.store.energyOrder(row.id).submitted, 1);
});

for (const patch of [{ privateKey: '2'.padStart(64, '0'), platformWallet: address(2) }, { rpcUrl: 'https://changed.example' },
  { sendAmount: '99' }, { tokenContract: address(8) }, { assetType: 'TRC10' }, { platformDeviceId: 'other' }]) {
  test('changed original sending context never resumes the waiting job: ' + Object.keys(patch)[0], async t => {
    const f = await fixture(t), row = f.offer(); await f.engine.sendNext(); f.insufficient = false;
    Object.assign(f.c, patch);
    await f.engine.sendNext(); assert.equal(f.forwarded, 0); assert.equal(f.submissions.length, 1);
    assert.equal(f.store.get(row.id).status, 'queued');
  });
}

test('existing free resources can resume the same waiting intent without platform funds', async t => {
  const f = await fixture(t), row = f.offer(); await f.engine.sendNext(); const intent = f.store.energyOrder(row.id).intent_id;
  f.free = true;
  await f.engine.sendNext(); assert.equal(f.forwarded, 1); assert.equal(f.admits.at(-1).intent_id, intent);
  assert.equal(f.store.energyOrder(row.id).billing_status, 'free'); assert.equal(f.store.energyOrder(row.id).customer_fee_sun, '0');
});

test('ordinary old cancelled submissions stay failed and never become balance waits', async t => {
  const f = await fixture(t), row = f.offer(); f.lost = true;
  await f.engine.sendNext(); f.returned.balance_waiting = false; delete f.returned.wait_proof; delete f.returned.wait_proofs;
  await f.engine.syncEnergyOrders();
  assert.equal(f.store.get(row.id).status, 'failed'); assert.equal(f.engine.failureStreak(), 1);
  assert.equal(f.store.getMeta('delivery-energy-balance-wait:' + row.id), null);
});

test('an explicitly manual single retry never turns into automatic balance recovery', async t => {
  const f = await fixture(t), row = f.offer(); f.lost = true;
  await f.engine.sendNext();
  f.store.setMeta('delivery-manual-retry:' + row.id, { phase: 'uncertain', txid: f.store.get(row.id).txid });
  await f.engine.syncEnergyOrders();
  assert.equal(f.store.get(row.id).status, 'failed');
  assert.equal(f.store.unresolvedEnergyOrders().length, 0);
  assert.equal(f.store.getMeta('delivery-energy-balance-wait:' + row.id), null);
});

test('evidenced balance backpressure preserves a bounded queue and permits catch-up after top-up', async t => {
  const f = await fixture(t); f.offer(4); await f.engine.sendNext();
  f.engine.config.maxQueue = 1; f.engine.config.maxCatchUpBlocks = 1;
  f.engine.headHeight = 20;
  assert.equal(await f.engine.scanOne(11), false);
  assert.equal(f.engine.height, 10); assert.equal(f.store.queued('live').length, 1);
  assert.equal(f.engine.balanceQueueBacklog, 20);
  f.insufficient = false;
  await f.engine.sendNext(); assert.equal(f.forwarded, 1);
  const visited = [];
  f.engine.chain.head = async () => 20;
  f.engine.scanOne = async height => { visited.push(height); f.engine.height = height; return true; };
  f.engine.wait = async () => { f.engine.running = false; };
  await f.engine.scanLoop();
  assert.deepEqual(visited, [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.equal(f.engine.balanceQueueBacklog, 0);
});

test('a later unrelated node gap still enforces the catch-up limit despite old balance backpressure', async t => {
  const f = await fixture(t); f.offer(4); await f.engine.sendNext();
  f.engine.config.maxQueue = 1; f.engine.config.maxCatchUpBlocks = 1; f.engine.headHeight = 20;
  await f.engine.scanOne(11);
  f.engine.chain.head = async () => 25;
  await assert.rejects(f.engine.scanLoop(), /积压区块超过补扫上限/);
});

test('a full queue without a matching balance proof never suppresses the catch-up limit', async t => {
  const f = await fixture(t); f.offer(4);
  f.engine.config.maxQueue = 1; f.engine.config.maxCatchUpBlocks = 1; f.engine.headHeight = 20;
  await f.engine.scanOne(11); assert.equal(f.engine.balanceQueueBacklog, 0);
  f.engine.chain.head = async () => 20;
  await assert.rejects(f.engine.scanLoop(), /积压区块超过补扫上限/);
});
