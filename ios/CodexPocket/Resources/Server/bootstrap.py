"""Bundled atomic installer/updater. Writes code only; never stops Codex/runtime."""
import base64
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import zlib

FILES = {'bridge.py', 'runtime.py', 'presentation.py', 'protocol.py', 'mobile_controls.py', 'documents.py', 'websocket_transport.py', 'update_support.py', 'handoff.py'}
LEGACY_FILES = FILES - {'update_support.py', 'handoff.py'}
# Exact code-only build shipped before managed updates. Unknown custom programs
# are never adopted just because they happen to be at the default path.
LEGACY_DIGESTS = {'0349635c732296bdba883c1c3295241f0bf319199f76354769b564d9718beb55'}
MAX_PACKAGE = 2 * 1024 * 1024
REVISION = 2026120501
MARKER = '# codex-pocket-managed: '


def prerequisite():
    if platform.system() != 'Linux': raise ValueError('自动安装目前支持 Linux 服务器')
    if sys.version_info < (3, 9): raise ValueError('服务器需要 Python 3.9 或更高版本')
    if not shutil.which('codex'): raise ValueError('服务器尚未找到 Codex CLI，请先安装 Codex 并完成登录')


def target(path):
    value = Path(path).expanduser()
    if not value.is_absolute(): raise ValueError('适配程序路径必须是绝对路径或以 ~/ 开头')
    return value


def fingerprint(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def current(destination):
    if not destination.exists(): return None
    if destination.is_symlink() or not destination.is_file(): return dict(external=True)
    source = destination.read_text()
    if source.startswith(MARKER):
        value = json.loads(source.splitlines()[0][len(MARKER):])
        if (not re.fullmatch('[a-f0-9]{64}', value.get('digest', ''))
                or type(value.get('revision')) is not int): raise ValueError('当前安装记录损坏，保留原版')
        return value
    match = re.search(r"p=Path\(__file__\)\.resolve\(\)\.parent/'releases'/'([a-f0-9]{64})'", source)
    if match and match[1] in LEGACY_DIGESTS: return dict(digest=match[1], revision=0, legacyRelease=True)
    try:
        digest = fingerprint({name: (destination.parent / name).read_text() for name in LEGACY_FILES})
    except (OSError, ValueError): return dict(external=True)
    if digest in LEGACY_DIGESTS: return dict(digest=digest, revision=0, legacyFlat=True)
    return dict(external=True)


def release_path(destination, installed):
    return destination.parent if installed.get('legacyFlat') else destination.parent / 'releases' / installed['digest']


def unpack(encoded, expected):
    compressed = base64.b64decode(encoded, validate=True)
    if len(compressed) > MAX_PACKAGE: raise ValueError('安装包过大')
    decoder = zlib.decompressobj()
    data = decoder.decompress(compressed, MAX_PACKAGE + 1)
    if len(data) > MAX_PACKAGE or not decoder.eof or decoder.unused_data: raise ValueError('安装包不完整或过大')
    if hashlib.sha256(data).hexdigest() != expected: raise ValueError('安装包校验失败，请重新连接')
    package = json.loads(data)
    if set(package) != FILES or any(not isinstance(v, str) for v in package.values()): raise ValueError('安装包内容不正确')
    for name, source in package.items(): compile(source, name, 'exec')
    return package


def probe(path, expected=None, revision=REVISION):
    if expected is not None and not re.fullmatch('[a-f0-9]{64}', expected): raise ValueError('安装包标识校验失败')
    if type(revision) is not int or revision <= 0: raise ValueError('安装包发布序号无效')
    destination = target(path)
    installed = current(destination)
    if installed and installed.get('external'): return dict(state='external', note='自定义适配程序保持不变，未自动更新')
    if installed and (expected is None or installed['digest'] == expected or installed['revision'] > revision):
        return dict(state='installed')
    if destination != Path.home() / '.local/lib/codex-pocket/bridge.py':
        if installed: return dict(state='external', note='自定义路径保持不变，未自动更新')
        raise ValueError('自定义路径未找到适配程序；请恢复默认路径以自动安装')
    prerequisite()
    if expected and (destination.parent / 'releases' / expected / 'manifest.json').is_file():
        try:
            checked_release(destination.parent / 'releases' / expected, expected, revision)
        except (OSError, ValueError, TypeError, KeyError):
            return dict(state='update' if installed else 'missing')
        return activate(destination, expected, revision)
    return dict(state='update' if installed else 'missing')


def checked_release(release, expected, revision):
    if release.is_symlink(): raise ValueError('安装目录无效')
    manifest = json.loads((release / 'manifest.json').read_text())
    if manifest.get('revision') != revision or manifest.get('digest') != expected: raise ValueError('安装记录校验失败')
    files = {}
    for name in FILES:
        path = release / name
        if path.is_symlink(): raise ValueError('安装文件无效')
        files[name] = path.read_text()
    if fingerprint(files) != expected: raise ValueError('安装内容校验失败')
    return manifest


def ready(release, old):
    code = "import json,sys;sys.path.insert(0,sys.argv[1]);from update_support import readiness;from pathlib import Path;print(json.dumps(readiness(Path(sys.argv[2]))))"
    result = subprocess.run([sys.executable, '-c', code, str(release), str(old)], capture_output=True, text=True, timeout=25)
    if result.returncode: return dict(ready=False)
    return json.loads(result.stdout)


def atomic_text(path, text):
    fd, temporary = tempfile.mkstemp(prefix='.update-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as file:
            file.write(text); file.flush(); os.fsync(file.fileno())
        os.chmod(temporary, 0o700)
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try: os.fsync(directory)
        finally: os.close(directory)
    finally:
        Path(temporary).unlink(missing_ok=True)


def activate(destination, expected, revision):
    root = destination.parent
    if root.is_symlink() or root.stat().st_uid != os.getuid() or (root / '.install.lock').is_symlink():
        raise ValueError('安装目录无效，保留原版')
    import fcntl
    with (destination.parent / '.install.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        installed = current(destination)
        if installed and (installed.get('external') or installed['revision'] > revision): return dict(state='installed')
        if installed and installed['digest'] == expected: return dict(state='installed')
        release = destination.parent / 'releases' / expected
        manifest = checked_release(release, expected, revision)
        if installed and installed['revision'] == revision: raise ValueError('发布序号重复，保留原版')
        state = ready(release, release_path(destination, installed)) if installed else dict(ready=True)
        if not state.get('ready'): return dict(state='pending', note='适配层新版已准备好，等待安全切换，当前任务继续使用原版')
        # Imports and entry point must work before publication; no real Codex call.
        code = "import sys;sys.path.insert(0,sys.argv[1]);import bridge,runtime,mobile_controls,documents,update_support,handoff"
        subprocess.run([sys.executable, '-c', code, str(release)], check=True, capture_output=True, timeout=15)
        manifest['sharedRequired'] = state.get('sharedRequired', False)
        sources = []
        if installed:
            previous_manifest = release_path(destination, installed) / 'manifest.json'
            if previous_manifest.is_file():
                sources.extend(json.loads(previous_manifest.read_text()).get('predecessors', []))
        if state.get('predecessor'): sources.append(state['predecessor'])
        manifest['predecessors'] = list({s['socket']: s for s in sources}.values())
        atomic_text(release / 'manifest.json', json.dumps(manifest))
        if installed:
            # Preserve the exact previous launcher/code. No cache/history/state cleanup.
            backup = destination.parent / ('previous-' + installed['digest'] + '.py')
            if not backup.exists(): atomic_text(backup, destination.read_text())
        metadata = dict(digest=expected, revision=revision)
        launcher = MARKER + json.dumps(metadata, sort_keys=True) + '\n'
        launcher += "import runpy,sys\nfrom pathlib import Path\np=Path(__file__).resolve().parent/'releases'/" + repr(expected) + "\nsys.path.insert(0,str(p))\nrunpy.run_path(str(p/'bridge.py'),run_name='__main__')\n"
        atomic_text(destination, launcher)
        return dict(state='installed')


def install(path, encoded, expected, revision=REVISION):
    if not re.fullmatch('[a-f0-9]{64}', expected) or type(revision) is not int or revision <= 0: raise ValueError('安装包标识校验失败')
    destination = target(path)
    state = probe(path, expected, revision)
    if state['state'] in ('installed', 'external', 'pending'): return state
    package = unpack(encoded, expected)
    root = destination.parent
    if root.is_symlink(): raise ValueError('安装目录不能是符号链接')
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if root.stat().st_uid != os.getuid(): raise ValueError('安装目录不属于当前 SSH 用户')
    import fcntl
    lockpath = root / '.install.lock'
    if lockpath.is_symlink(): raise ValueError('安装锁文件无效')
    with lockpath.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        releases = root / 'releases'
        if releases.is_symlink(): raise ValueError('安装目录无效')
        releases.mkdir(exist_ok=True, mode=0o700)
        stage = Path(tempfile.mkdtemp(prefix='.stage-', dir=releases))
        release = releases / expected
        try:
            for name, content in package.items():
                file = stage / name; file.write_text(content); file.chmod(0o600)
            (stage / 'manifest.json').write_text(json.dumps(dict(digest=expected, revision=revision, runtimeIsolation=1)))
            if release.exists() or release.is_symlink():
                try:
                    checked_release(release, expected, revision)
                except (OSError, ValueError, TypeError, KeyError):
                    installed = current(destination)
                    if installed and installed.get('digest') == expected: raise
                    # An interrupted/corrupt staged upload must not poison all
                    # future retries. Preserve it, then replace with verified code.
                    quarantine = Path(tempfile.mkdtemp(prefix='.invalid-', dir=releases))
                    quarantine.rmdir()
                    release.rename(quarantine)
                    stage.rename(release)
            else: stage.rename(release)
        finally:
            if stage.exists(): shutil.rmtree(stage)
    return activate(destination, expected, revision)


def main():
    request = {}
    try:
        request = json.loads(base64.b64decode(sys.argv[1], validate=True))
        revision = int(request.get('revision', REVISION))
        if request['action'] == 'probe': result = probe(request['path'], request.get('digest'), revision)
        elif request['action'] == 'install': result = install(request['path'], request['package'], request['digest'], revision)
        else: raise ValueError('未知安装操作')
        print(json.dumps(dict(ok=True, data=result), ensure_ascii=False))
    except Exception as error:
        # A failed update must not make an otherwise usable installation unusable.
        if request.get('path') and target(request['path']).is_file():
            print(json.dumps(dict(ok=True, data=dict(state='deferred', note='适配层更新暂未完成，将自动重试：' + str(error)[:200])), ensure_ascii=False))
        else: print(json.dumps(dict(ok=False, error=str(error)[:500]), ensure_ascii=False))


if __name__ == '__main__': main()
