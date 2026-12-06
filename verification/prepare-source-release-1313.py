"""Copy only the verified public 1.3.13 candidate into the source Git checkout."""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / 'source-release'
VERSION = '1.3.13'
proof = json.loads((ROOT / f'verification/package-verification-{VERSION}.json').read_text('utf-8'))
upgrade = json.loads((ROOT / f'verification/balance-update-verification-{VERSION}.json').read_text('utf-8'))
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
for name in ['验证报告_1.3.13.md', 'verify_package_1313.py', 'verify_online_1_3_13.js',
             'verification/verify-balance-update-1313.js', 'verification/publish-release-1313.py',
             'verification/prepare-source-release-1313.py', 'verification/RELEASE-STEPS-1.3.13.md']:
    (TARGET / name).parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / name, TARGET / name)
readme = TARGET / 'README.md'
text = readme.read_text('utf-8')
if '## 1.3.13' not in text:
    section = '''## 1.3.13

配合 Energy Desk 1.1.12，无感投放因平台账户余额不足无法付费补能时，保留原任务等待充值，满足条件后自动继续。平台持久保存与原许可、交易匹配的未广播证明；客户端不消耗失败次数，不重用旧许可或旧签名。手动暂停、退出、升级仍保持暂停，重启需再次启动。未新增依赖，配置、投放记录与加密钱包保留。

'''
    assert '## 1.3.12' in text
    text = text.replace('## 1.3.12', section + '## 1.3.12', 1)
    readme.write_text(text, 'utf-8')
print(json.dumps({'version': VERSION, 'publicAppFiles': len(proof['sourceHashes']),
                  'sourceMatchesVerifiedPackage': True, 'personalDataIncluded': False}, ensure_ascii=False))
