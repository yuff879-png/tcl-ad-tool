'use strict';
// Use the released 1.3.13 updater and installer in a synthetic isolated copy.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { sha256, verifyManifest } = require('../app/src/updater');
const { atomicJson } = require('../app/src/config');
const root = path.resolve(__dirname, '..'), version = '1.3.14', from = '1.3.13';
const plain = value => JSON.parse(JSON.stringify(value)), hashFile = file => sha256(fs.readFileSync(file));

async function checkInstalled() {
  const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
  const target = path.resolve(process.argv[1]), expected = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const { Store } = require(path.join(target, 'src/store'));
  const store = new Store(path.join(target, 'data'));
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(store.db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()), expected.schema);
  assert.equal(expected.tables.length, 15);
  for (const table of expected.tables) {
    assert.deepEqual(plain(store.db.prepare(`SELECT * FROM ${table.name} ORDER BY rowid`).all()), table.rows, table.name);
    assert.deepEqual(store.db.prepare(`PRAGMA table_info(${table.name})`).all().map(c => c.name), table.columns, table.name);
  }
  assert.equal(store.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  store.close();

  const { FakeChain } = require(path.join(target, 'test/fixtures'));
  const settings = JSON.parse(fs.readFileSync(path.join(target, 'data/config.json'), 'utf8'));
  const chain = new FakeChain(settings);
  let broadcasts = 0, signatures = 0, platformCalls = 0, externalNetworkRequests = 0;
  chain.buildAndSign = () => { signatures++; throw new Error('Signing is forbidden in upgrade verification'); };
  chain.broadcast = () => { broadcasts++; throw new Error('Broadcasts are forbidden in upgrade verification'); };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, ...args) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.hostname !== '127.0.0.1') {
      externalNetworkRequests++;
      throw new Error('External HTTP is forbidden in upgrade verification');
    }
    return originalFetch(input, ...args);
  };
  const app = await require(path.join(target, 'src/server')).createApp({
    dataDir: path.join(target, 'data'), automaticUpdates: false, automaticRuntime: false,
    chainFactory: () => chain,
    rentalFactory: () => { platformCalls++; throw new Error('Platform requests are forbidden in upgrade verification'); },
  });
  try {
    const request = { headers: { Cookie: 'tcl_session=' + app.token } };
    const stateResponse = await fetch(`http://127.0.0.1:${app.port}/api/state`, request);
    assert.equal(stateResponse.status, 200);
    const state = await stateResponse.json();
    assert.equal(state.version, '1.3.14');
    assert.equal(state.state, 'stopped');
    assert.equal(state.pool.unlocked, false);
    assert.equal(state.energyRecovery, null);
    const capabilities = app.runtimeControl.report().supported_actions;
    assert.deepEqual(capabilities, ['start_live', 'pause']);
    const fingerprint = app.runtimeControl.configFingerprint();
    await app.runtimeControl.pause(() => {});
    assert.equal(app.runtimeControl.configFingerprint(), fingerprint);
    assert.equal(app.engine.state, 'stopped');
    assert.equal(app.engine.running, false);
    assert.equal(app.engine.busy, false);
    const scriptResponse = await fetch(`http://127.0.0.1:${app.port}/app.js`, request);
    assert.equal(scriptResponse.status, 200);
    const script = await scriptResponse.text();
    assert.equal(script, fs.readFileSync(path.join(target, 'public/app.js'), 'utf8'));
    assert.ok(script.includes("text('#wallet-tag', '无感能量')"));
    assert.ok(script.includes("effective_mode === 'seamless'"));
    app.pool.unlock('synthetic-upgrade-password');
    assert.equal(app.pool.snapshot().total, 1);
    const batch = app.engine.manualBatches.list().items[0];
    assert.equal(batch.id, 'synthetic-old-batch');
    assert.equal(batch.paused, 1);
    assert.equal(batch.counts.queued, 2);
    const legacyFailed = app.engine.store.db.prepare("SELECT * FROM deliveries WHERE status='failed'").all();
    assert.equal(legacyFailed.length, 1, 'An old failed delivery must not become automatic balance-wait work');
    assert.equal(app.engine.store.getMeta('delivery-energy-balance-wait:' + legacyFailed[0].id), null);
    assert.equal(state.state, 'stopped');
    assert.equal(broadcasts + signatures + platformCalls + externalNetworkRequests, 0);
    console.log(JSON.stringify({ version: state.version, startupPaused: true,
      encryptedVaultUnlockPassed: true, businessTablesPreserved: expected.tables.length,
      schemaUnchanged: true, originalRowsPreserved: true, pausedBatchPreserved: true,
      walletBadgeScriptServed: true, remotePauseAdvertised: true, idlePausePassed: true,
      legacyFailureNotAutomaticallyRetried: true, broadcasts, signatures, platformCalls, externalNetworkRequests }));
  } finally {
    await app.close();
    globalThis.fetch = originalFetch;
  }
}

async function main() {
  globalThis.fetch = () => { throw new Error('External HTTP is forbidden; update bytes must be injected'); };
  const folder = path.join(__dirname, 'dispatch-update-1.3.14-' + Date.now());
  fs.mkdirSync(folder);
  const baseline = path.join(root, 'publish/v1.3.13/tcl-ad-tool-1.3.13-win-x64.zip');
  const oldManifest = verifyManifest(JSON.parse(fs.readFileSync(path.join(root, 'publish/v1.3.13/update.json'))));
  assert.equal(oldManifest.version, from);
  assert.equal(hashFile(baseline), oldManifest.sha256);
  assert.equal(fs.statSync(baseline).size, oldManifest.size);
  const extract = spawnSync('python', ['-X', 'utf8', '-c',
    'import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert all(n.startswith("TCL广告投放工具/") and ".." not in n.split("/") and "\\\\" not in n for n in z.namelist())\n z.extractall(sys.argv[2])',
    baseline, folder], { windowsHide: true, encoding: 'utf8' });
  assert.equal(extract.status, 0, extract.stderr);
  const target = path.join(folder, 'TCL广告投放工具'), dataDir = path.join(target, 'data');
  fs.mkdirSync(dataDir);
  const { config, address } = require(path.join(target, 'test/fixtures'));
  const settings = config({ maxPerRun: 0 });
  atomicJson(path.join(dataDir, 'config.json'), settings);
  const { Store } = require(path.join(target, 'src/store')), store = new Store(dataDir);
  const { DeliveryReporter } = require(path.join(target, 'src/delivery-reporter'));
  await new DeliveryReporter(store, () => settings).close();
  for (const [i, status] of ['queued', 'confirmed', 'failed'].entries()) {
    store.offer('live', { to: address(20 + i), txid: String(i + 1).repeat(64), asset: 'TRX', amount: '150' }, settings, 12345);
    const row = store.db.prepare('SELECT * FROM deliveries WHERE address=?').get(address(20 + i));
    if (status !== 'queued') store.update(row.id, status, { txid: String(i + 5).repeat(64), raw_amount: '168000000000000000000', wallet: address(1) });
    if (status === 'failed') {
      store.exhaustRetry(store.get(row.id));
      store.energyIntent(row, { platformUrl: 'https://synthetic.example', platformDeviceId: 'synthetic' });
    }
  }
  store.db.prepare('INSERT INTO manual_batches(id,confirmation_hash,mode,asset_type,token,amount,rpc,total,summary_json,created_at,paused,history_policy) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('synthetic-old-batch', 'c'.repeat(64), 'live', 'TRC20', settings.tokenContract, settings.sendAmount, settings.rpcUrl, 2, '{}', new Date().toISOString(), 1, 'dedupe');
  store.offer('live', { to: address(23), txid: 'd'.repeat(64), asset: 'MANUAL', amount: '0' }, settings, null);
  store.db.prepare("UPDATE deliveries SET source_kind='manual',manual_batch_id='synthetic-old-batch',manual_position=rowid WHERE address IN (?,?)").run(address(20), address(23));
  store.setMeta('cursor:upgrade-fixture', 12345);
  store.db.prepare('INSERT INTO legacy_addresses(address) VALUES(?)').run(address(90));
  const { PoolVault } = require(path.join(target, 'src/pool-vault'));
  const vault = new PoolVault(dataDir);
  vault.initialize('synthetic-upgrade-password');
  vault.require().data.wallets.push({ id: 'synthetic-wallet', address: address(70), key: '46'.padStart(64, '0'), batchId: 'synthetic-batch', createdAt: new Date().toISOString() });
  vault.save();
  vault.lock();
  const { WalletPool } = require(path.join(target, 'src/pool'));
  const pool = new WalletPool(store, dataDir, () => settings, () => { throw new Error('No chain during fixture setup'); });
  pool.unlock('synthetic-upgrade-password');
  await pool.close();
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => ({ name,
    columns: store.db.prepare(`PRAGMA table_info(${name})`).all().map(c => c.name),
    rows: plain(store.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()) }));
  assert.equal(tables.length, 15);
  const schema = plain(store.db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all());
  store.close();
  const expectedFile = path.join(folder, 'expected.json');
  atomicJson(expectedFile, { tables, schema });
  const configHash = hashFile(path.join(dataDir, 'config.json')), vaultHash = hashFile(vault.file);
  const originalWorkerHash = hashFile(path.join(target, 'src/update-worker.js'));
  const originalWorker = require(path.join(target, 'src/update-worker'));
  const originalUpdaterHash = hashFile(path.join(target, 'src/updater.js'));
  const envelope = fs.readFileSync(path.join(root, 'publish/v1.3.14/update.json'));
  const bytes = fs.readFileSync(path.join(root, 'publish/v1.3.14/tcl-ad-tool-1.3.14-win-x64.zip'));
  const signed = verifyManifest(JSON.parse(envelope)), proof = require('./package-verification-1.3.14.json');
  assert.equal(signed.version, version);
  assert.equal(sha256(bytes), signed.sha256);
  assert.equal(signed.sha256, proof.sha256);
  assert.equal(signed.size, bytes.length);
  assert.throws(() => verifyManifest({ ...JSON.parse(envelope), signature: Buffer.alloc(64).toString('base64') }), /签名/);
  let requests = 0;
  const { Updater } = require(path.join(target, 'src/updater'));
  const updater = new Updater({ root: target, fetcher: async url => {
    requests++;
    return new Response(url.endsWith('/update.json') ? envelope : bytes);
  } });
  assert.equal((await updater.check()).latestVersion, version);
  const directory = await updater.prepare(version);
  assert.equal(hashFile(path.join(directory, 'src/update-worker.js')), originalWorkerHash);
  const progress = require(path.join(directory, 'src/update-progress')).createProgress({ directory, version });
  const result = await originalWorker.install({ root: target, dataDir, directory, reopen: false, progress });
  assert.equal(result.ok, true);
  assert.equal(result.version, version);
  assert.equal(progress.snapshot().status, 'installed');
  for (const [name, digest] of Object.entries(proof.sourceHashes)) assert.equal(hashFile(path.join(target, name)), digest, name);
  assert.equal(hashFile(path.join(dataDir, 'config.json')), configHash);
  assert.equal(hashFile(vault.file), vaultHash);
  assert.equal(hashFile(path.join(result.backupDir, 'config.json')), configHash);
  assert.equal(hashFile(path.join(result.backupDir, 'pool-vault.json')), vaultHash);
  const backup = new DatabaseSync(path.join(result.backupDir, 'records.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(plain(backup.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()), schema);
    for (const table of tables) assert.deepEqual(plain(backup.prepare(`SELECT * FROM ${table.name} ORDER BY rowid`).all()), table.rows);
  } finally { backup.close(); }
  const checked = spawnSync(path.join(target, 'runtime/node.exe'), ['--disable-warning=ExperimentalWarning', '-e',
    '(' + checkInstalled.toString() + ')().catch(e=>{console.error(e);process.exitCode=1})', target, expectedFile],
    { windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  const output = { from, version, status: 'passed', originalUpdaterHash, originalWorkerHash,
    originalReleasedUpdater: true, originalReleasedWorker: true, baselineSha256: oldManifest.sha256,
    signedCandidateSha256: signed.sha256, signatureVerified: true, tamperedSignatureRejected: true,
    installedSourcesMatch: true, backupVerified: true, configUnchanged: true, encryptedVaultUnchanged: true,
    schemaUnchanged: true, injectedRequests: requests, externalNetworkRequests: 0,
    actualUserInstallationChanged: false, nativeWindowReopenTested: false,
    installedSmoke: JSON.parse(checked.stdout.trim()), isolatedDirectory: folder };
  atomicJson(path.join(__dirname, 'dispatch-update-verification-1.3.14.json'), output);
  console.log(JSON.stringify(output, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
