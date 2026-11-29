"""Read-only predecessor approval relay for rolling shared-daemon upgrades.

Requests that need a reply remain on their original connection. No task owner is
stopped. Background snapshots do not block transcript rendering or spawn owners.
"""
import hashlib
import json
from pathlib import Path
import socket
import threading
import time

MAX_FRAME = 24 * 1024 * 1024


def call(path, request, timeout=5):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(timeout)
        connection.connect(str(path))
        connection.sendall((json.dumps(request) + '\n').encode())
        with connection.makefile('rb') as response:
            line = response.readline(MAX_FRAME + 1)
        if len(line) > MAX_FRAME: raise ValueError('旧连接响应过大')
        result = json.loads(line)
        if not result.get('ok'): raise ValueError(result.get('error') or '旧连接请求失败')
        return result['data']


def key(approval):
    params = approval.get('params') or {}
    identity = params.get('itemId') or params.get('callId') or params
    return json.dumps([approval.get('threadID'), approval.get('method'), identity], sort_keys=True, ensure_ascii=False)


class ApprovalRelay:
    def __init__(self, sources):
        self.sources = {hashlib.sha256(s['socket'].encode()).hexdigest()[:24]: s for s in sources}
        self.cache = {}
        self.checked = {}
        self.errors = {}
        self.revisions = {}
        self.lock = threading.Lock()
        self.busy = False

    def snapshot(self, ident, source, thread):
        if thread not in source.get('threads', []): return []
        with self.lock: revision = self.revisions.get((ident, thread), 0)
        op = '_handoff_approvals' if source.get('handoffVersion') == 1 else 'history_v2'
        response = call(source['socket'], dict(op=op, thread=thread))
        approvals = response.get('approvals')
        if not isinstance(approvals, list): raise ValueError('旧连接确认事项格式无法识别')
        if any(not isinstance(a, dict) or not isinstance(a.get('id'), str) or a.get('threadID') != thread for a in approvals):
            raise ValueError('旧连接确认事项格式无法识别')
        with self.lock:
            if revision != self.revisions.get((ident, thread), 0):
                return list(self.cache.get((ident, thread), []))
            self.cache[(ident, thread)] = approvals
            self.checked[(ident, thread)] = time.monotonic()
            self.errors.pop((ident, thread), None)
        return approvals

    def approvals(self, thread):
        with self.lock:
            now = time.monotonic()
            due = [(i, s) for i, s in self.sources.items() if thread in s.get('threads', [])
                   and now - self.checked.get((i, thread), float('-inf')) >= (1 if s.get('handoffVersion') == 1 else 5)]
            if due and not self.busy:
                self.busy = True
                def refresh():
                    try:
                        for ident, source in due:
                            try: self.snapshot(ident, source, thread)
                            except (FileNotFoundError, ConnectionRefusedError):
                                with self.lock:
                                    self.sources.pop(ident, None)
                                    self.cache = {k: v for k, v in self.cache.items() if k[0] != ident}
                                    self.errors = {k: v for k, v in self.errors.items() if k[0] != ident}
                            except Exception:
                                with self.lock:
                                    self.checked[(ident, thread)] = time.monotonic() + 10
                                    self.errors[(ident, thread)] = True
                    finally:
                        with self.lock: self.busy = False
                threading.Thread(target=refresh, daemon=True).start()
            result = [dict(a, id='relay:' + ident + ':' + a['id'])
                      for (ident, t), values in self.cache.items() if t == thread for a in values]
            failed = any(t == thread for _, t in self.errors)
        return result, failed

    def answer(self, request):
        token, thread = request['approval'], request['thread']
        with self.lock: candidates = list(self.sources.items())
        explicit_owner = token.startswith('relay:')
        if token.startswith('relay:'):
            _, ident, token = token.split(':', 2)
            candidates = [(ident, self.sources[ident])] if ident in self.sources else []
        for ident, source in candidates:
            # Read to identify the exact owner, including pre-update cached cards.
            try: values = self.snapshot(ident, source, thread)
            except Exception:
                if explicit_owner: raise
                continue
            if not any(a['id'] == token for a in values): continue
            # One write only; never fall through to another owner or replay.
            result = call(source['socket'], dict(request, approval=token), timeout=35)
            with self.lock:
                self.revisions[(ident, thread)] = self.revisions.get((ident, thread), 0) + 1
                self.cache[(ident, thread)] = [a for a in values if a['id'] != token]
            return result
        raise ValueError('这条确认事项已处理或旧连接不可用，请刷新聊天确认')

    def image_file(self, request):
        # Existing visible messages can still hold asset IDs registered by the
        # previous adapter. Resolve those on demand without reloading history.
        with self.lock: sources = list(self.sources.values())
        for source in reversed(sources):
            if request['thread'] not in source.get('threads', []): continue
            try: return call(source['socket'], request)
            except (OSError, ValueError): continue
        raise ValueError('图片引用暂不可用，请刷新对应聊天记录')
