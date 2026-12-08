"""Publish the verified 1.3.14 artifacts using the existing Git credential helper."""
from pathlib import Path
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
REPO = 'yuff879-png/tcl-ad-tool'
VERSION = '1.3.14'
TAG = 'v' + VERSION
FOLDER = ROOT / 'publish' / TAG
API = 'https://api.github.com/repos/' + REPO
proof = json.loads((ROOT / 'verification/package-verification-1.3.14.json').read_text('utf-8'))
upgrade = json.loads((ROOT / 'verification/dispatch-update-verification-1.3.14.json').read_text('utf-8'))
assert proof['status'] == upgrade['status'] == 'passed' and proof['candidateTests']['pass'] > 0 and proof['candidateTests']['fail'] == 0
assert proof['version'] == upgrade['version'] == VERSION and proof['signedForRemoteUpdate'] is True
assert upgrade['signedCandidateSha256'] == proof['sha256']
files = [FOLDER / ('tcl-ad-tool-' + VERSION + '-win-x64.zip'), FOLDER / 'update.json', FOLDER / 'SHA256SUMS.txt']
expected = {file.name: {'size': file.stat().st_size, 'digest': 'sha256:' + hashlib.sha256(file.read_bytes()).hexdigest()} for file in files}
assert expected[files[0].name]['digest'] == 'sha256:' + proof['sha256']
body = (FOLDER / 'github-release-body.md').read_text('utf-8')
assert body.strip() and '发布准备中' not in body, 'Final reviewed release body is required'
commit = subprocess.check_output(['git', 'rev-parse', TAG + '^{commit}'], cwd=ROOT / 'source-release', text=True).strip()
env = os.environ.copy(); env['GIT_TERMINAL_PROMPT'] = '0'; env['GCM_INTERACTIVE'] = 'Never'
credential = subprocess.run(['git', 'credential', 'fill'], input='protocol=https\nhost=github.com\n\n', text=True, capture_output=True, env=env, timeout=30, cwd=ROOT / 'source-release')
fields = dict(line.split('=', 1) for line in credential.stdout.splitlines() if '=' in line)
assert credential.returncode == 0 and fields.get('password'), 'Existing GitHub credentials unavailable'
headers = {'Authorization': 'Bearer ' + fields['password'], 'User-Agent': 'TCL-Release', 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'}

def api(url, method='GET', payload=None, binary=None, mime='application/json'):
    assert urllib.parse.urlparse(url).hostname in ['api.github.com', 'uploads.github.com']
    data = json.dumps(payload, ensure_ascii=False).encode('utf-8') if payload is not None else binary
    request = urllib.request.Request(url, data=data, method=method, headers={**headers, 'Content-Type': mime})
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            body = response.read()
            return json.loads(body) if body else None
    except urllib.error.HTTPError as error:
        # Never print request headers or credential-helper output.
        raise RuntimeError('GitHub HTTP ' + str(error.code) + ' at ' + urllib.parse.urlparse(url).path) from None

remote = api(API + '/git/ref/tags/' + TAG)
remote_commit = remote['object']['sha']
if remote['object']['type'] == 'tag': remote_commit = api(API + '/git/tags/' + remote_commit)['object']['sha']
assert remote_commit == commit, 'Remote release tag differs from reviewed source'
release = next((item for item in api(API + '/releases?per_page=100') if item['tag_name'] == TAG), None)
if release is None:
    release = api(API + '/releases', 'POST', {'tag_name': TAG, 'target_commitish': commit,
        'name': 'TCL 广告投放工作台 1.3.14 · Energy Desk 联动改进', 'body': body, 'draft': True, 'prerelease': False})
release_id = release['id']
(FOLDER / 'release-id.json').write_text(json.dumps({'id': release_id, 'tag': TAG, 'commit': commit}), 'utf-8')
if release['draft']:
    for file in files:
        asset = next((a for a in release['assets'] if a['name'] == file.name), None)
        if asset:
            assert asset['state'] == 'uploaded' and asset['size'] == expected[file.name]['size'] and asset.get('digest') == expected[file.name]['digest'], 'Existing release asset differs: ' + file.name
            continue
        print('Uploading ' + file.name + ' (' + str(file.stat().st_size) + ' bytes)', flush=True)
        url = 'https://uploads.github.com/repos/' + REPO + '/releases/' + str(release_id) + '/assets?name=' + urllib.parse.quote(file.name)
        asset = api(url, 'POST', binary=file.read_bytes(), mime='application/zip' if file.suffix == '.zip' else 'application/octet-stream')
        assert asset['state'] == 'uploaded' and asset['size'] == expected[file.name]['size'] and asset.get('digest') == expected[file.name]['digest']
        print('Verified uploaded asset ' + file.name, flush=True)
    release = api(API + '/releases/' + str(release_id))
    assert {a['name'] for a in release['assets']} == set(expected)
    for asset in release['assets']:
        assert asset['size'] == expected[asset['name']]['size'] and asset['digest'] == expected[asset['name']]['digest']
    assert release['body'].replace('\r\n', '\n').strip() == body.replace('\r\n', '\n').strip()
    release = api(API + '/releases/' + str(release_id), 'PATCH', {'draft': False, 'prerelease': False, 'make_latest': 'true'})
else:
    assert {a['name'] for a in release['assets']} == set(expected)
    assert release['body'].replace('\r\n', '\n').strip() == body.replace('\r\n', '\n').strip()
    for asset in release['assets']:
        assert asset['name'] in expected and asset['size'] == expected[asset['name']]['size'] and asset['digest'] == expected[asset['name']]['digest']
assert not release['draft'] and not release['prerelease'] and release['tag_name'] == TAG
print(json.dumps({'version': VERSION, 'id': release_id, 'url': release['html_url'], 'publishedAt': release['published_at'],
    'sourceCommit': commit, 'draft': release['draft'], 'assets': list(expected)}, ensure_ascii=False), flush=True)
