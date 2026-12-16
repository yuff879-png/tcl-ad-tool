"""Verify the clean 1.3.14 candidate against current source and released 1.3.13.

Build only after source is frozen. The emitted change list must be reviewed before
release; it is derived from real source bytes, never copied from an older release.
"""
from pathlib import Path, PurePosixPath
import hashlib
import json
import re
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parent
APP = ROOT / 'app'
VERSION = '1.3.14'
BASELINE = '1.3.13'
PREFIX = 'TCL广告投放工具/'
sha = lambda value: hashlib.sha256(value).hexdigest()
delivery = json.loads((ROOT / 'delivery.json').read_text('utf-8'))
archive = Path(delivery['cleanZip']).resolve()
assert archive.parent == ROOT / 'delivery-candidate' / VERSION
assert sha(archive.read_bytes()) == delivery['zipSha256']
assert archive.stat().st_size == delivery['zipSize'] < 200 * 1024 * 1024
baseline = ROOT / f'publish/v{BASELINE}/tcl-ad-tool-{BASELINE}-win-x64.zip'
assert sha(baseline.read_bytes()) == '8d100514f3cbfb9e45a634555aa2a966a66c7479c0ff8a9c46d4c08731911e11'

evidence = ROOT / f'verification/dispatch-package-{VERSION}'
evidence.mkdir(exist_ok=True)
source_files = [file for folder in ['src', 'public', 'scripts', 'launcher', 'test']
                for file in (APP / folder).rglob('*') if file.is_file()]
source_files += [APP / name for name in ['package.json', 'package-lock.json', 'update-channel.json',
                 '使用说明.md', '更新说明.md', 'Start.cmd', 'Repair_Runtime.cmd', 'Check_Runtime.cmd']]
source_by_name = {file.relative_to(APP).as_posix(): file for file in source_files}
source_hashes = {}
signed_manifest = ROOT / f'publish/v{VERSION}/update.json'
signed_for_update = False
if signed_manifest.exists():
    verified = subprocess.run([str(APP / 'runtime/node.exe'), '-e',
        "const fs=require('node:fs');const {verifyManifest}=require(process.argv[1]);"
        "const m=verifyManifest(JSON.parse(fs.readFileSync(process.argv[2],'utf8')));"
        "console.log(JSON.stringify({version:m.version,sha256:m.sha256,size:m.size}));",
        str(APP / 'src/updater.js'), str(signed_manifest)], check=True,
        capture_output=True, text=True, encoding='utf-8', timeout=30)
    assert json.loads(verified.stdout) == {'version': VERSION, 'sha256': delivery['zipSha256'], 'size': delivery['zipSize']}
    signed_for_update = True

with zipfile.ZipFile(archive) as package, zipfile.ZipFile(baseline) as previous:
    assert package.testzip() is None
    names = package.namelist()
    assert len(names) == len(set(names)) and len(names) < 30000
    assert sum(item.file_size for item in package.infolist()) < 600 * 1024 * 1024
    forbidden = {'config.json', '.env', 'records.sqlite', 'pool-vault.json', 'instance.json', 'update-signing.pem'}
    for name in names:
        parts = PurePosixPath(name).parts
        assert name.startswith(PREFIX) and '..' not in parts and '\\' not in name
        assert PurePosixPath(name).name not in forbidden and not name.endswith(('.sqlite', '.sqlite-wal', '.sqlite-shm'))
        assert not name.startswith(tuple(PREFIX + folder + '/' for folder in ['data', '.release-keys', 'verification', 'output', 'test-output']))
    manifest = json.loads(package.read(PREFIX + 'release-manifest.json'))
    assert manifest['version'] == VERSION and manifest['personalDataIncluded'] is False
    assert manifest['packageLockSha256'] == sha(package.read(PREFIX + 'package-lock.json'))
    assert json.loads(package.read(PREFIX + 'package.json'))['version'] == VERSION
    assert json.loads(package.read(PREFIX + 'src/desktop/package.json'))['version'] == VERSION
    lock = json.loads(package.read(PREFIX + 'package-lock.json'))
    old_lock = json.loads(previous.read(PREFIX + 'package-lock.json'))
    assert lock['version'] == lock['packages']['']['version'] == VERSION
    assert {k: v for k, v in lock['packages'].items() if k} == {k: v for k, v in old_lock['packages'].items() if k}
    for name in ['update-channel.json', 'src/updater.js', 'src/update-worker.js', 'src/startup.js',
                 'src/desktop/main.js', 'launcher/Launcher.cs', 'TCL.exe']:
        assert package.read(PREFIX + name) == previous.read(PREFIX + name), name
    assert package.read(PREFIX + 'TCL.exe') == package.read(PREFIX + 'TCL广告投放工具.exe')
    private_pem = re.compile(rb'-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]{16}')
    for relative, file in source_by_name.items():
        data = package.read(PREFIX + relative)
        assert data == file.read_bytes(), relative
        assert not private_pem.search(data), relative
        source_hashes[relative] = sha(data)
        destination = evidence / 'source' / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
    for name, digest in manifest['sourceHashes'].items():
        assert sha(package.read(PREFIX + name)) == source_hashes[name] == digest
    assert sha(package.read(PREFIX + 'runtime/node.exe')) == manifest['nodeSha256']
    electron = json.loads(package.read(PREFIX + 'runtime/electron-runtime.json'))
    assert electron['version'] == manifest['electronVersion']
    for name, digest in electron['files'].items():
        assert sha(package.read(PREFIX + 'runtime/electron/' + name)) == digest

    previous_names = set(previous.namelist())
    current_names = set(names)
    added = sorted(name[len(PREFIX):] for name in current_names - previous_names)
    removed = sorted(name[len(PREFIX):] for name in previous_names - current_names)
    changed = sorted(name[len(PREFIX):] for name in current_names & previous_names
                     if package.read(name) != previous.read(name))
    expected_added = sorted(name for name in source_by_name if PREFIX + name not in previous_names)
    expected_changed = sorted(['release-manifest.json'] + [name for name, file in source_by_name.items()
        if PREFIX + name in previous_names and file.read_bytes() != previous.read(PREFIX + name)])
    old_sources = {name[len(PREFIX):] for name in previous_names if name.startswith(tuple(
        PREFIX + folder + '/' for folder in ['src', 'public', 'scripts', 'launcher', 'test']))}
    expected_removed = sorted(old_sources - source_by_name.keys())
    assert added == expected_added and removed == expected_removed and changed == expected_changed, {
        'added': added, 'expectedAdded': expected_added, 'removed': removed,
        'expectedRemoved': expected_removed, 'changed': changed, 'expectedChanged': expected_changed}

report = evidence / 'gitleaks-redacted.json'
result = subprocess.run([str(Path.home() / '.codex/tools/gitleaks-8.30.1/gitleaks.exe'), 'dir', str(evidence / 'source'),
    '--redact=100', '--no-banner', '--no-color', '--ignore-gitleaks-allow', '--gitleaks-ignore-path', str(evidence / 'source'),
    '--report-format', 'json', '--report-path', str(report), '--timeout', '180'],
    capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=200)
(evidence / 'gitleaks-redacted.log').write_text(result.stdout + result.stderr, 'utf-8')
findings = json.loads(report.read_text('utf-8'))
assert result.returncode == 0 and not findings, 'Review the redacted scan report'
assert not list((Path(delivery['personalFolder']) / 'data').iterdir()), 'Candidate data must be empty'
log_file = ROOT / 'verification/dispatch-all-tests.txt'
log = re.sub(r'\x1b\[[0-9;]*m', '', log_file.read_text('utf-8-sig'))
counts = {}
for field in ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']:
    matches = re.findall(r'(?m)^\s*(?:[#ℹ]\s*)?' + field + r'\s+(\d+)\s*$', log)
    assert len(matches) == 1, f'Missing or ambiguous test summary: {field}'
    counts[field] = int(matches[0])
assert counts['tests'] == counts['pass'] > 0 and all(counts[field] == 0 for field in ['fail', 'cancelled', 'skipped', 'todo'])
output = {'version': VERSION, 'status': 'passed', 'archive': str(archive), 'size': delivery['zipSize'], 'sha256': delivery['zipSha256'],
    'files': len(names), 'crcValid': True, 'officialRuntimeHashesMatch': True, 'sourceFilesMatch': len(source_hashes),
    'dependenciesUnchangedFrom': BASELINE, 'updateChannelUnchanged': True, 'updaterAndLauncherUnchanged': True,
    'personalDataIncluded': False, 'sourceCredentialFindings': len(findings), 'legacyUpdateSizeLimitsPassed': True,
    'addedFiles': added, 'removedFiles': removed, 'changedFiles': changed, 'expectedChangesMatched': True,
    'changeReviewBasis': 'actual frozen app source versus released 1.3.13; review emitted list before publishing',
    'publishedToGitHub': False, 'signedForRemoteUpdate': signed_for_update, 'candidateTests': counts,
    'sourceHashes': source_hashes, 'scanReport': str(report), 'testsLogSha256': sha(log_file.read_bytes())}
(ROOT / f'verification/package-verification-{VERSION}.json').write_text(json.dumps(output, ensure_ascii=False, indent=2), 'utf-8')
print(json.dumps({key: value for key, value in output.items() if key != 'sourceHashes'}, ensure_ascii=False, indent=2))
