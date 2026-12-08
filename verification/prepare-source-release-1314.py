"""Copy only the verified public 1.3.14 candidate into the source Git checkout."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / 'source-release'
VERSION = '1.3.14'
proof = json.loads((ROOT / f'verification/package-verification-{VERSION}.json').read_text('utf-8'))
upgrade = json.loads((ROOT / f'verification/dispatch-update-verification-{VERSION}.json').read_text('utf-8'))
assert proof['status'] == upgrade['status'] == 'passed'
assert proof['signedForRemoteUpdate'] and upgrade['signedCandidateSha256'] == proof['sha256']
assert not proof['removedFiles'], 'Review and remove obsolete tracked source files explicitly before mirroring'
assert Path(subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], cwd=TARGET, text=True).strip()).resolve() == TARGET.resolve()
archive_file = Path(proof['archive'])
assert hashlib.sha256(archive_file.read_bytes()).hexdigest() == proof['sha256']
with zipfile.ZipFile(archive_file) as archive:
    for name, digest in proof['sourceHashes'].items():
        data = archive.read('TCL广告投放工具/' + name)
        assert hashlib.sha256(data).hexdigest() == digest
        assert (ROOT / 'app' / name).read_bytes() == data, 'Development source changed since verification: ' + name
        target = TARGET / 'app' / name
        assert target.resolve().is_relative_to((TARGET / 'app').resolve())
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
for name in ['验证报告_1.3.14.md', 'verify_package_1314.py', 'verify_online_1_3_14.js',
             'verification/verify-dispatch-update-1314.js', 'verification/publish-release-1314.py',
             'verification/prepare-source-release-1314.py', 'verification/RELEASE-STEPS-1.3.14.md']:
    (TARGET / name).parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / name, TARGET / name)
readme = TARGET / 'README.md'
text = readme.read_text('utf-8')
if '## 1.3.14' not in text:
    section = '''## 1.3.14

改善与 Energy Desk 1.1.13 联动时的待发送任务保留和交易结果核对。升级后保持暂停，继续使用原投放记录和钱包配置。

'''
    assert '## 1.3.13' in text
    text = text.replace('## 1.3.13', section + '## 1.3.13', 1)
    readme.write_text(text, 'utf-8')
print(json.dumps({'version': VERSION, 'publicAppFiles': len(proof['sourceHashes']),
                  'sourceMatchesVerifiedPackage': True, 'personalDataIncluded': False}, ensure_ascii=False))
