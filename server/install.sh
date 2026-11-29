#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
command -v python3 >/dev/null
command -v codex >/dev/null || { echo 'Run as the same user that runs Codex, with codex in PATH.' >&2; exit 1; }
command -v tmux >/dev/null || echo 'Optional terminal helper requires: sudo apt install tmux' >&2
# The manual entry point uses the same atomic update path as the phone.
python3 - <<'PYINSTALL'
import base64, json, zlib
from pathlib import Path
import bootstrap
files = {name: Path(name).read_text() for name in bootstrap.FILES}
data = json.dumps(files, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
result = bootstrap.install(str(Path.home()/'.local/lib/codex-pocket/bridge.py'),
                           base64.b64encode(zlib.compress(data, 9)).decode(),
                           bootstrap.fingerprint(files), bootstrap.REVISION)
print(result.get('note') or result['state'])
if result['state'] == 'external': raise SystemExit('Existing custom adapter was not replaced.')
PYINSTALL
install -d -m 700 "$HOME/.local/bin"
install -m 700 codex-pocket "$HOME/.local/bin/codex-pocket"
echo 'Task owners and conversation data were not stopped or modified.'
echo 'Host public key (paste the complete line into the iPhone app):'
cat /etc/ssh/ssh_host_ed25519_key.pub
