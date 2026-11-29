import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
import bootstrap


class BootstrapTests(unittest.TestCase):
    def package(self):
        root = Path(__file__).resolve().parents[1] / 'server'
        files = {name: (root / name).read_text() for name in bootstrap.FILES}
        data = json.dumps(files, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
        return base64.b64encode(zlib.compress(data)).decode(), hashlib.sha256(data).hexdigest()

    def test_first_install_atomic_launcher_and_repeat_does_not_overwrite(self):
        encoded, digest = self.package()
        with tempfile.TemporaryDirectory() as folder, patch('bootstrap.Path.home', return_value=Path(folder)), patch('bootstrap.prerequisite'):
            path = str(Path(folder) / '.local/lib/codex-pocket/bridge.py')
            self.assertEqual(bootstrap.probe(path)['state'], 'missing')
            bootstrap.install(path, encoded, digest)
            self.assertEqual(bootstrap.probe(path)['state'], 'installed')
            # Exercise the installed launcher and all imports, without Codex calls.
            req = base64.b64encode(json.dumps(dict(op='status', protocolVersion='unknown')).encode()).decode()
            result = json.loads(subprocess.check_output([sys.executable, path, req]))
            self.assertEqual(result['errorCode'], 'protocol_incompatible')
            original = Path(path).read_bytes()
            bootstrap.install(path, 'corrupt', digest)
            self.assertEqual(Path(path).read_bytes(), original)
            self.assertEqual(len(list(Path(path).parent.glob('releases/.stage-*'))), 0)

    def test_failed_integrity_or_custom_path_does_not_install(self):
        encoded, digest = self.package()
        with tempfile.TemporaryDirectory() as folder, patch('bootstrap.Path.home', return_value=Path(folder)), patch('bootstrap.prerequisite'):
            path = Path(folder) / '.local/lib/codex-pocket/bridge.py'
            with self.assertRaisesRegex(ValueError, '校验'):
                bootstrap.install(str(path), encoded, 'bad')
            self.assertFalse(path.exists())
            with self.assertRaisesRegex(ValueError, '自定义'):
                bootstrap.install(str(Path(folder)/'custom.py'), encoded, digest)
            custom = Path(folder)/'custom.py';custom.write_text('custom')
            self.assertEqual(bootstrap.probe(str(custom))['state'], 'external')
            self.assertEqual(custom.read_text(), 'custom')

    def test_bundle_is_exact_code_whitelist(self):
        root = Path(__file__).resolve().parents[1]
        result = subprocess.run([sys.executable, str(root/'scripts/package-server.py'), '--check'], capture_output=True)
        self.assertEqual(result.returncode, 0, result.stdout+result.stderr)
        package = json.loads((root/'ios/CodexPocket/Resources/Server/package.json').read_text())
        self.assertEqual(set(bootstrap.unpack(package['package'],package['digest'])), bootstrap.FILES)
