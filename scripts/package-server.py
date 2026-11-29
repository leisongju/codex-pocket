#!/usr/bin/env python3
"""Bundle only reviewed server code, never credentials, state, or transcripts."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import zlib

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'server'))
from bootstrap import FILES, REVISION
folder = root / 'ios/CodexPocket/Resources/Server'
files = {name: (root / 'server' / name).read_text() for name in sorted(FILES)}
data = json.dumps(files, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
contents = {
    'package.json': json.dumps(dict(revision=REVISION, digest=hashlib.sha256(data).hexdigest(), package=base64.b64encode(zlib.compress(data, 9)).decode()), sort_keys=True),
    'bootstrap.py': (root / 'server/bootstrap.py').read_text()
}
if '--check' in sys.argv:
    if any(not (folder / name).exists() or (folder / name).read_text() != content for name, content in contents.items()):
        raise SystemExit('Bundled server is stale. Run python3 scripts/package-server.py')
else:
    folder.mkdir(parents=True, exist_ok=True)
    for name, content in contents.items(): (folder / name).write_text(content)
print('Bundled server checked: %d files, %d compressed bytes' % (len(files), len(zlib.compress(data, 9))))
