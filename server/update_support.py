"""Read-only readiness checks for immutable adapter updates. Never stop a process."""
import json
import os
from pathlib import Path
import socket
import time


def runtime_socket(release):
    # Only new managed releases use an isolated transport endpoint. Older
    # launchers/manual installs continue to use their original socket.
    try:
        manifest = json.loads((release / 'manifest.json').read_text())
    except (OSError, ValueError):
        manifest = {}
    suffix = '-' + release.name[:16] if manifest.get('runtimeIsolation') == 1 else ''
    return Path('/tmp') / ('codex-pocket-' + str(os.getuid())) / ('session' + suffix + '.sock')


def shared_check(release, handoff_version=0, threads=None):
    # Prove that a new proxy can attach to the *existing* daemon before switching.
    # No turn/resume/settings/goal mutation is used by the updater.
    from runtime import RPCConnection
    client = RPCConnection(['codex', 'app-server', 'proxy'], lambda _: None, websocket=True)
    try:
        if threads is None:
            threads, cursor, seen = [], None, set()
            while True:
                params = dict(limit=100)
                if cursor: params['cursor'] = cursor
                page = client.request('thread/loaded/list', params, timeout=3)
                values = page.get('data')
                if not isinstance(values, list) or any(not isinstance(t, str) for t in values): return dict(ready=False)
                threads.extend(values)
                if len(threads) > 4096: return dict(ready=False)
                cursor = page.get('nextCursor')
                if cursor is None: break
                if not isinstance(cursor, str) or not cursor or cursor in seen: return dict(ready=False)
                seen.add(cursor)
        source = dict(socket=str(runtime_socket(release)), threads=threads, handoffVersion=handoff_version)
        return dict(ready=True, sharedRequired=True, predecessor=source)
    finally:
        client.close()


def readiness(release):
    path = runtime_socket(release)
    connection = socket.socket(socket.AF_UNIX)
    connection.settimeout(3)
    try:
        connection.connect(str(path))
    except (FileNotFoundError, ConnectionRefusedError):
        return dict(ready=True, sharedRequired=False)
    except OSError:
        return dict(ready=False)
    else:
        try:
            connection.sendall(b'{"op":"_upgrade_status"}\n')
            with connection.makefile('rb') as response:
                data = json.loads(response.readline(1024 * 1024 + 1))
            if data.get('ok'):
                value = data.get('data', {})
                if value.get('mode') == 'shared':
                    return shared_check(release, value.get('handoffVersion', 0), value.get('threads'))
                return dict(ready=value.get('ready') is True, sharedRequired=False)
            if data.get('error') != 'Unknown session operation': return dict(ready=False)
        except (OSError, ValueError, TypeError): return dict(ready=False)
    finally:
        connection.close()
    return legacy_readiness(release)


def legacy_readiness(release):
    parents, children = set(), []
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit(): continue
        try:
            args = (proc / 'cmdline').read_bytes().split(b'\0')
            ppid = int((proc / 'stat').read_text().rpartition(') ')[2].split()[1])
            if len(args) > 2 and args[1] == str(release / 'runtime.py').encode() and args[2] == b'--serve': parents.add(int(proc.name))
            children.append((ppid, args))
        except (OSError, ValueError, IndexError): continue
    attached = [args for parent, args in children if parent in parents]
    if len(parents) != 1 or len(attached) != 1 or attached[0][1:3] != [b'app-server', b'proxy']:
        return dict(ready=False)
    # Running goals do not prevent a rolling shared upgrade. The old connection
    # stays alive; its outstanding approvals are relayed to their original owner.
    return shared_check(release)
