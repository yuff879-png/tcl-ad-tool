'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Chain, decodeCandidates } = require('../src/chain');
const { Trc10Chain } = require('../src/trc10');
const { Engine } = require('../src/engine');
const { Store } = require('../src/store');
const { effectiveConfig, fingerprint, normalize, validate } = require('../src/config');
const { config, address, trxBlock, usdtBlock, receipt, FakeChain } = require('./fixtures');
const A = address(2), M = address(3), B = address(4);
function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-watch-'));
  const store = new Store(dir), c = config({ watchedAddresses: [M], ...extra }), chain = new FakeChain(c);
  store.syncWatchList(effectiveConfig(c));
  const engine = new Engine(store, () => c, () => chain, { executionWaitMs: 0 });
  const set = changes => { Object.assign(c, normalize(changes, c)); store.syncWatchList(effectiveConfig(c)); };
  const start = async (mode = 'live') => { engine.loop = async () => {}; await engine.start(mode); await engine.loopPromise; };
  t.after(async () => { await engine.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, c, engine, chain, set, start };
}
test('old config enables both directions, switches are independent and change scan scope', () => {
  const c = normalize({ watchedAddresses: [M] });
  assert.equal(c.watchIncoming, true); assert.equal(c.watchOutgoing, true);
  for (const change of [{ watchIncoming: false, watchOutgoing: false }, { watchIncoming: 'false' }, { watchOutgoing: 0 }])
    assert.throws(() => validate(normalize(change, c)), /监听方向/);
  const id = extra => fingerprint(normalize(extra, c), 'live');
  assert.equal(new Set([id({}), id({ watchIncoming: false }), id({ watchOutgoing: false })]).size, 3);
});
for (const asset of ['TRX', 'USDT']) {
  test(asset + ' incoming targets payer, outgoing targets payee, direction and amount gates apply', () => {
    const block = asset === 'TRX' ? trxBlock() : usdtBlock();
    const targets = (watchedAddresses, extra = {}) => decodeCandidates(block, config({ watchedAddresses, ...extra })).flatMap(x => x.recipients);
    assert.deepEqual(targets([M]), [A]);
    assert.deepEqual(targets([A]), [M]);
    assert.deepEqual(targets([A, M]), [M, A]);
    assert.deepEqual(targets([M], { watchIncoming: false }), []);
    assert.deepEqual(targets([A], { watchOutgoing: false }), []);
    assert.deepEqual(targets([M, A], { watchOutgoing: false }), [A]);
    assert.deepEqual(targets([M, A], { watchIncoming: false }), [M]);
    assert.deepEqual(targets([B]), []);
    assert.deepEqual(targets([M], { minTrx: '150.000001', minUsdt: '50.000001' }), []);
    assert.deepEqual(targets([M], { watchTrx: false, watchUsdt: false }), []);
  });
}
test('self transfer and an unrelated wallet cannot trigger', () => {
  assert.deepEqual(decodeCandidates(trxBlock(11, A), config()), []);
  assert.deepEqual(decodeCandidates(trxBlock(11, B), config({ watchedAddresses: [M] })), []);
});
test('incoming and outgoing through the scanner actually enqueue both distinct counterparties', async t => {
  const { start, chain, store, engine } = fixture(t, { watchedAddresses: [A], maxPerRun: 0 });
  await start();
  chain.block = async () => trxBlock(11, B);
  await engine.scanOne(11);
  const incoming = trxBlock(12, A, 'f'.repeat(64));
  incoming.transactions[0].raw_data.contract[0].parameter.value.owner_address = require('tronweb').TronWeb.address.toHex(M);
  chain.block = async () => incoming;
  await engine.scanOne(12);
  assert.deepEqual(store.queued('live').map(row => row.address), [B, M]);
  assert.equal(await engine.sendNext(), true);
  assert.equal(await engine.sendNext(), true);
  assert.deepEqual([...chain.transfers.values()].map(r => r.address), [B, M]);
});
test('repeated counterparties in one block take one queue slot each', async t => {
  const { start, chain, engine, store } = fixture(t, { watchedAddresses: [A, M], assetType: 'TRC10', tokenId: '1000016', maxQueue: 100 });
  await start('simulate');
  chain.block = async () => ({ transactions: Array.from({ length: 105 }, (_, i) =>
    trxBlock(11, M, i.toString(16).padStart(64, '0')).transactions[0]) });
  assert.equal(await engine.scanOne(11), true); assert.equal(engine.height, 11);
  assert.equal(store.records().total, 2);
});
test('USDT receipt uses original sender and recipient and rejects a reversed event', async t => {
  const { start, c, chain, store, engine } = fixture(t);
  await start();
  chain.block = async () => usdtBlock(c);
  chain.verifyTrigger = Chain.prototype.verifyTrigger;
  chain.receipt = async id => receipt(c.usdtContract, M, A, 50000000, id);
  await engine.scanOne(11); assert.equal(store.records().total, 0);
  chain.receipt = async id => receipt(c.usdtContract, A, M, 50000000, id);
  await engine.scanOne(12); assert.equal(store.next('live').address, A);
});
test('dual watch retains the real trigger for both records, even on a re-scan after clearing dedupe', async t => {
  const { start, c, chain, engine, store } = fixture(t, { watchedAddresses: [A, M] });
  await start('simulate');
  let checked = 0;
  chain.block = async () => usdtBlock(c);
  chain.verifyTrigger = async () => { checked++; return true; };
  await engine.scanOne(11);
  const rows = store.records().items;
  assert.equal(checked, 1); assert.equal(rows.length, 2);
  assert.deepEqual(new Set(rows.map(r => r.address)), new Set([A, M]));
  for (const row of rows) {
    assert.equal(row.source_tx, 'a'.repeat(64)); store.update(row.id, 'simulated');
  }
  store.clearDeliveredAddresses('simulate', 'test');
  await engine.scanOne(11); assert.equal(store.records().total, 2);
});
test('filters apply to the actual recipient in either direction, including a dual match', async t => {
  const { start, chain, engine, store } = fixture(t, { blacklist: [A], watchedAddresses: [M, A] });
  await start(); await engine.scanOne(11);
  assert.deepEqual(store.queued('live').map(r => r.address), [M]);
  engine.config.blacklist = []; engine.config.watchedAddresses = [M];
  engine.pool = { ownAddress: address => address === A };
  chain.block = async () => trxBlock(12, M, 'd'.repeat(64));
  await engine.scanOne(12); assert.equal(store.records().total, 1);
});
test('old list is a baseline, only new entries are checked once and surviving config saves do not reset them', async t => {
  const { store, c, dir, chain, engine, set, start } = fixture(t);
  assert.deepEqual(store.pendingWatch('live', c), []);
  set({ watchedAddresses: [M, A, B, A] }); set({ sendAmount: '77' });
  assert.deepEqual(store.pendingWatch('live', c), [A, B]);
  const seen = [];
  chain.recipientBalance = async address => { seen.push(address); return address === A ? 1n : '0'; };
  await start();
  await engine.watchIntakeLoop();
  assert.deepEqual(seen, [A, B]);
  const row = store.next('live');
  assert.equal(row.address, B); assert.equal(row.amount, '77'); assert.equal(row.source_asset, 'WATCH');
  assert.equal(row.block_height, null); assert.equal(row.status, 'queued');
  await engine.sendNext(); assert.equal(chain.broadcasts, 1);
  assert.equal([...chain.transfers.values()][0].address, B);
  set({ watchedAddresses: [M] }); set({ watchedAddresses: [B, A, M] });
  const reopened = new Store(dir);
  try {
    reopened.syncWatchList(c);
    assert.deepEqual(reopened.pendingWatch('live', c), []);
    assert.deepEqual(reopened.pendingWatch('simulate', c), [A, B]);
  } finally { reopened.close(); }
});
test('live and simulation each recheck balance and respect run caps across restarts', async t => {
  const { engine, c, set, chain, store } = fixture(t, { sendIntervalSeconds: 1 });
  set({ watchedAddresses: [M, A, B] }); chain.head = async () => 11;
  chain.recipientBalance = async () => 0n;
  for (const mode of ['simulate', 'live', 'live']) {
    await engine.start(mode); await engine.loopPromise;
    if (mode === 'simulate') {
      assert.equal(chain.broadcasts, 0); assert.deepEqual(store.pendingWatch('live', c), [A, B]);
    }
  }
  assert.equal(chain.broadcasts, 2); assert.deepEqual(store.pendingWatch('live', c), []);
  assert.deepEqual([...chain.transfers.values()].map(r => r.address), [A, B]);
});
test('invalid or unavailable balances never authorize a send, later addresses still get checked', async t => {
  const { engine, c, set, start, chain, store } = fixture(t);
  const invalid = [null, undefined, -1n, false, '', [], '0.0', Number.NaN, '0e9', { value: 0 }];
  const unknown = invalid.map((_, i) => address(20 + i));
  set({ watchedAddresses: [M, A, ...unknown, B] }); await start();
  chain.recipientBalance = async address => {
    if (address === A) throw new Error('timeout');
    return address === B ? 5n : invalid[unknown.indexOf(address)];
  };
  engine.wait = async ms => { assert.equal(ms, 30000); engine.running = false; };
  await engine.watchIntakeLoop();
  assert.equal(store.records().total, 0); assert.deepEqual(store.pendingWatch('live', c), [A, ...unknown]);
  engine.running = true; chain.recipientBalance = async address => address === A ? 1n : address === unknown.at(-1) ? 0n : 8n;
  await engine.watchIntakeLoop();
  assert.deepEqual(store.queued('live').map(row => row.address), [unknown.at(-1)]);
});
test('pause during balance lookup and failed queue writes preserve the pending check', async t => {
  const { engine, c, set, start, chain, store } = fixture(t);
  set({ watchedAddresses: [M, A] }); await start();
  chain.recipientBalance = async () => { engine.stop(); return 0n; };
  await engine.watchIntakeLoop();
  assert.deepEqual(store.pendingWatch('live', c), [A]); assert.equal(store.records().total, 0);
  store.offer = () => { throw new Error('disk'); };
  assert.throws(() => store.finishWatch('live', c, A, true), /disk/);
  assert.deepEqual(store.pendingWatch('live', c), [A]);
});
test('removed addresses, own wallets, issuer, blacklist and history cannot get an intake send', async t => {
  const { c, engine, set, start, chain, store } = fixture(t);
  set({ watchedAddresses: [M, A, B, address(1), address(5), address(6), address(7)], blacklist: [B] });
  set({ watchedAddresses: c.watchedAddresses.filter(address => address !== A) });
  store.db.prepare('INSERT INTO legacy_addresses VALUES(?)').run(address(7));
  await start(); engine.preflightResult.token.issuer = address(5); engine.pool = { ownAddress: a => a === address(6) };
  let checks = 0; chain.recipientBalance = async () => { checks++; return 0n; };
  await engine.watchIntakeLoop(); assert.equal(checks, 0); assert.equal(store.records().total, 0);
});
test('unconfigured watch is assigned once, switches of token cannot reuse the first admission', t => {
  const { set, store, c } = fixture(t, { tokenContract: '' });
  set({ watchedAddresses: [M, B] }); set({ assetType: 'TRC10', tokenId: '1000016' });
  assert.deepEqual(store.pendingWatch('live', effectiveConfig(c)), [B]);
  set({ tokenId: '1000017' }); assert.deepEqual(store.pendingWatch('live', effectiveConfig(c)), []);
  set({ tokenId: '1000016' }); assert.deepEqual(store.pendingWatch('live', effectiveConfig(c)), [B]);
});
test('TRC20 reads the recipient on the advertising contract, not the sender wallet or watched transfer token', async () => {
  const c = config(), chain = new Chain(c);
  chain.tokenCall = async (...args) => { assert.deepEqual(args, [c.tokenContract, 'balanceOf', M]); return 1n; };
  assert.equal(await chain.recipientBalance(M), 1n);
  chain.tokenCall = async () => Object.assign([0n], { balance: 0n });
  assert.equal(await chain.recipientBalance(M), 0n);
  chain.tokenCall = async () => Object.assign([42n], { balance: 42n });
  assert.equal(await chain.recipientBalance(M), 42n);
});
test('TRC10 checks only the configured token, ignoring TRX and unrelated assets', async () => {
  const c = effectiveConfig(config({ assetType: 'TRC10', tokenId: '1000016' })), chain = new Trc10Chain(c);
  chain.account = async address => { assert.equal(address, M); return { balance: 555, assetV2: [{ key: '1000017', value: 8 }] }; };
  assert.equal(await chain.recipientBalance(M), 0);
  chain.account = async () => ({ assetV2: [{ key: c.tokenId, value: '123456789012345678' }] });
  assert.equal(await chain.recipientBalance(M), '123456789012345678');
  chain.account = async () => null; await assert.rejects(chain.recipientBalance(M));
  chain.account = async () => ({ assetV2: {} }); await assert.rejects(chain.recipientBalance(M));
});
