#!/usr/bin/env python3
"""Persistent app-server transport, reachable only over a per-user Unix socket."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import queue
import socket
import socketserver
import subprocess
import sys
import threading
import time
import uuid
from presentation import network_issue, present, merge_live_entries, inline_image_source
from websocket_transport import PipeWebSocket
from protocol import queue_page, queue_card, page_values, model_value, history_values, goal_value, object_value, ProtocolCompatibilityError, permission_value, settings_ack, failure
from handoff import ApprovalRelay, key as approval_key

STATE = Path.home() / '.local/state/codex-pocket'
MAX_FRAME = 24 * 1024 * 1024


def managed_manifest():
    try:
        return json.loads(Path(__file__).with_name('manifest.json').read_text())
    except (OSError, ValueError):
        return {}


MANAGED = managed_manifest()


def codex_environment():
    """Optional Pocket-only proxy settings for non-interactive SSH launches."""
    env = os.environ.copy()
    path = Path.home() / '.config/codex-pocket/environment.json'
    if path.exists():
        settings = json.loads(path.read_text())
        allowed = {'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
                   'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'}
        if not isinstance(settings, dict) or any(k not in allowed or not isinstance(v, str)
                                                for k, v in settings.items()):
            raise ValueError('Pocket environment.json must contain only proxy string values')
        env.update(settings)
    return env


class RPCError(ValueError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


class RPCConnection:
    def __init__(self, command, notify, websocket=False):
        self.notify = notify
        self.pending = {}
        self.lock = threading.RLock()
        self.sequence = 0
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, start_new_session=True,
                                        env=codex_environment())
        self.websocket = None
        self.closed = False
        try:
            if websocket:
                self.websocket = PipeWebSocket(self.process.stdout, self.process.stdin, self.lock, MAX_FRAME)
                # Only the disposable proxy is terminated on timeout, never the daemon.
                deadline = threading.Timer(15, self.process.kill)
                deadline.start()
                try:
                    self.websocket.handshake()
                finally:
                    deadline.cancel()
            threading.Thread(target=self.read, daemon=True).start()
            self.request('initialize', {'clientInfo': {'name': 'codex_pocket', 'version': '0.3.0'},
                                        'capabilities': {'experimentalApi': True}}, timeout=15)
            self.write({'method': 'initialized', 'params': {}})
        except Exception:
            self.close()
            raise

    def write(self, value):
        with self.lock:
            data = json.dumps(value).encode()
            if self.websocket:
                self.websocket.write(data)
            else:
                self.process.stdin.write(data + b'\n')
                self.process.stdin.flush()

    def request(self, method, params, timeout=35):
        with self.lock:
            self.sequence += 1
            ident = 'pocket-' + str(self.sequence)
            response = queue.Queue(maxsize=1)
            self.pending[ident] = response
        try:
            self.write({'id': ident, 'method': method, 'params': params})
            try:
                value = response.get(timeout=timeout)
            except queue.Empty:
                raise RPCError('Codex request timed out: ' + method)
            if 'error' in value:
                raise RPCError(json.dumps(value['error'], ensure_ascii=False), code=value['error'].get('code') if isinstance(value['error'], dict) else None)
            return value.get('result', {})
        finally:
            with self.lock:
                self.pending.pop(ident, None)

    def read(self):
        try:
            while True:
                line = self.websocket.read() if self.websocket else self.process.stdout.readline(MAX_FRAME + 1)
                if not line or len(line) > MAX_FRAME:
                    break
                try:
                    value = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                with self.lock:
                    response = self.pending.get(value.get('id'))
                if response and ('result' in value or 'error' in value):
                    response.put(value)
                elif 'method' in value:
                    self.notify(value)
        except (EOFError, OSError, ValueError):
            pass
        finally:
            self.closed = True
            with self.lock:
                for response in self.pending.values():
                    try:
                        response.put_nowait({'error': {'message': 'Codex transport disconnected'}})
                    except queue.Full:
                        pass
            self.process.stdout.close()

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        if self.process.stdin:
            self.process.stdin.close()


class Session:
    def __init__(self):
        self.connection = None
        self.start_lock = threading.Lock()
        self.lock = threading.RLock()
        self.mode = 'disconnected'
        self.live = {}
        self.active = {}
        self.network_issues = {}
        self.network_events = {}
        self.approvals = {}
        self.assets = {}
        self.owned = set()
        self.loaded = set()
        self.models_cache = None
        self.thread_settings = {}
        self.relay = ApprovalRelay(MANAGED.get('predecessors', []))
        self.cwd = {}
        self.token_usage = {}
        self.limits_cache = None
        self.limits_checked = 0

    def rpc(self, method, params):
        with self.start_lock:
            if self.connection is None or self.connection.closed or self.connection.process.poll() is not None:
                if self.connection is not None:
                    self.connection.close()
                self.connection = None
                with self.lock:
                    self.approvals.clear()
                    self.active.clear()
                    self.network_issues.clear()
                    self.live.clear()
                    self.loaded.clear()
                    self.owned.clear()
                # Attach to the same local daemon first; do not launch a second owner of its threads.
                transports = [('shared', ['codex', 'app-server', 'proxy'])]
                # An update must not create a second task owner when attaching
                # to the existing shared daemon temporarily fails.
                if not MANAGED.get('sharedRequired'):
                    transports.append(('isolated', ['codex', 'app-server']))
                for mode, command in transports:
                    try:
                        self.connection = RPCConnection(command, self.notify, websocket=mode == 'shared')
                        self.mode = mode
                        break
                    except Exception:
                        # RPCConnection initialization may have exited before a usable connection.
                        continue
                if self.connection is None:
                    raise RPCError('Unable to initialize Codex app-server')
        return self.connection.request(method, params)

    def record_network_issue(self, thread, issue, final=False):
        events = self.network_events.setdefault(thread, [])
        issue = dict(issue, occurredAtMs=int(time.time() * 1000))
        live = self.live.get(thread, {})
        preceding = [item for item in live.values() if item.get('type') != 'error']
        if preceding:
            issue['afterItemID'] = max(enumerate(preceding), key=lambda pair: (pair[1].get('startedAtMs') or 0, pair[0]))[1]['id']
        if final and events and events[-1]['turnID'] == issue['turnID'] and not events[-1].get('beforeItemID'):
            # Preserve the retry's original position when it finally fails.
            issue = dict(events[-1], **{key: issue[key] for key in ('message', 'retrying', 'attempt')})
            events[-1] = issue
        else:
            issue['eventID'] = str(uuid.uuid4())
            events.append(issue)
        self.network_events[thread] = events[-3:]
        self.network_issues[thread] = issue

    def anchor_network_recovery(self, thread, ident, turn):
        if not ident or ident in self.live.get(thread, {}):
            return
        for event in self.network_events.get(thread, []):
            if event['turnID'] == turn and not event.get('beforeItemID'):
                event['beforeItemID'] = ident

    def notify(self, value):
        method, params = value['method'], value.get('params') or {}
        thread = params.get('threadId', '')
        with self.lock:
            if method == 'thread/tokenUsage/updated':
                self.token_usage[thread] = params.get('tokenUsage')
            elif 'id' in value:
                if method == 'item/tool/call':
                    # Client tools are executed by their owner, not user approvals.
                    return
                token = str(uuid.uuid4())
                self.approvals[token] = dict(id=token, rpcID=value['id'], threadID=thread,
                                             method=method, params=params)
                return
            if method == 'error':
                previous = self.network_issues.get(thread) or {}
                attempt = (previous.get('attempt') or 0) + 1 if previous.get('turnID') == params.get('turnId') else 1
                issue = network_issue(params.get('error'), params.get('turnId', ''), params.get('willRetry', False), attempt)
                if issue: self.record_network_issue(thread, issue)
            if method == 'turn/started':
                self.network_issues.pop(thread, None)
                self.active[thread] = params.get('turn', {}).get('id', '')
                # Older turns remain in persisted history; only retain the current live turn.
                self.live[thread] = {}
            elif method == 'turn/completed':
                self.active.pop(thread, None)
                turn = params.get('turn', {})
                issue = network_issue(turn.get('error'), turn.get('id', ''))
                if issue: self.record_network_issue(thread, issue, final=True)
                else: self.network_issues.pop(thread, None)
                if turn.get('error'):
                    self.live.setdefault(thread, {})['turn-error'] = {
                        'type': 'error', 'id': 'turn-error-' + turn.get('id', ''),
                        'message': turn['error']}
            elif method in ('item/started', 'item/completed'):
                if method == 'item/started':
                    self.anchor_network_recovery(thread, params.get('item', {}).get('id'), params.get('turnId') or self.active.get(thread))
                if method == 'item/started' and self.network_issues.get(thread, {}).get('retrying'): self.network_issues.pop(thread, None)
                item = params.get('item', {})
                item = dict(item)
                previous = self.live.get(thread, {}).get(item.get('id', ''), {})
                item.setdefault('startedAtMs', previous.get('startedAtMs') or int(time.time() * 1000))
                self.live.setdefault(thread, {})[item.get('id', '')] = item
            elif method == 'item/agentMessage/delta':
                self.anchor_network_recovery(thread, params.get('itemId'), params.get('turnId') or self.active.get(thread))
                self.network_issues.pop(thread, None)
                ident = params.get('itemId', '')
                item = self.live.setdefault(thread, {}).setdefault(ident, {
                    'id': ident, 'type': 'agentMessage', 'text': '', 'status': 'inProgress',
                    '_partialDelta': True, 'startedAtMs': int(time.time() * 1000)})
                item['text'] = item.get('text', '') + params.get('delta', '')
            elif method == 'item/commandExecution/outputDelta':
                item = self.live.setdefault(thread, {}).get(params.get('itemId', ''))
                if item:
                    item['aggregatedOutput'] = ((item.get('aggregatedOutput') or '') + params.get('delta', ''))[-64000:]
            elif method == 'serverRequest/resolved':
                request_id = params.get('requestId')
                self.approvals = {k: v for k, v in self.approvals.items() if v['rpcID'] != request_id}
            elif method == 'thread/settings/updated':
                if isinstance(params.get('threadSettings'), dict): self.thread_settings[thread] = params['threadSettings']
            elif method == 'thread/closed':
                self.loaded.discard(thread)
                self.active.pop(thread, None)

    def asset(self, thread, source):
        source = inline_image_source(source)
        if not source.startswith(('data:', 'https:', 'http:')):
            path = Path(source).expanduser()
            if not path.is_absolute():
                path = Path(self.cwd.get(thread, str(Path.home()))) / path
            source = str(path.resolve())
        ident = hashlib.sha256((thread + '\0' + source).encode()).hexdigest()
        self.assets[(thread, ident)] = source
        return dict(id=ident, source=ident, local=True)

    def render(self, thread, entries):
        rendered = []
        for entry in entries:
            item = dict(entry.get('item', entry))
            if item.get('type') in ('imageView', 'imageGeneration') and isinstance(item.get('result'), str):
                path = next((item[k] for k in ('savedPath', 'path', 'imagePath') if item.get(k)), None)
                if isinstance(path, str) and len(path) < 4096:
                    original = Path(self.cwd.get(thread) or Path.home()) / Path(path).expanduser()
                    if not original.is_file():
                        inline = inline_image_source(item['result'])
                        if inline.startswith('data:image/'):
                            item = dict(item, savedPath=inline)
            # Some app-server versions provide timing on the envelope only.
            for key in ('startedAtMs', 'completedAtMs'):
                if item.get(key) is None and entry.get(key) is not None:
                    item[key] = entry[key]
            rendered.append(present(item, entry.get('turnId', ''),
                                    lambda source: self.asset(thread, source)))
        return rendered

    def catalog(self):
        if self.models_cache and time.monotonic() - self.models_cache[0] < 60:
            return self.models_cache[1]
        models, cursor, seen = [], None, set()
        for _ in range(30):
            params = dict(limit=100, includeHidden=False)
            if cursor:
                params['cursor'] = cursor
            result = self.rpc('model/list', params)
            values, cursor = page_values(result, 'model/list')
            normalized = [model_value(m) for m in values]
            models.extend(m for m in normalized if not m.get('hidden'))
            if not cursor:
                break
            if cursor in seen: raise ProtocolCompatibilityError('model/list repeated cursor')
            seen.add(cursor)
        else: raise ProtocolCompatibilityError('model/list too many pages')
        self.models_cache = (time.monotonic(), models)
        return models

    def options(self, req):
        permission = req.get('permission', '')
        policies = {
            'full': dict(approvalPolicy='never', sandboxPolicy=dict(type='dangerFullAccess')),
            'ask': dict(approvalPolicy='on-request', sandboxPolicy=dict(type='workspaceWrite')),
            'readOnly': dict(approvalPolicy='never', sandboxPolicy=dict(type='readOnly')),
        }
        if permission and permission not in policies:
            raise RPCError('Unknown permission mode')
        result = dict(policies.get(permission, {}))
        model_id = req.get('model')
        if not model_id:
            return result
        model = next((m for m in self.catalog() if m['model'] == model_id), None)
        if not model:
            raise RPCError('Selected model is not available')
        result['model'] = model_id
        effort = req.get('effort')
        if effort:
            if effort not in [v['reasoningEffort'] for v in model.get('supportedReasoningEfforts', [])]:
                raise RPCError('Selected reasoning effort is unsupported')
            result['effort'] = effort
        tier = req.get('tier')
        if tier:
            allowed = ['default'] + [v['id'] for v in model.get('serviceTiers', [])]
            if tier not in allowed:
                raise RPCError('Selected service tier is unsupported')
            result['serviceTier'] = tier
        return result

    def ensure_loaded(self, thread, metadata=None, allow_unloaded=False):
        # An isolated fallback must never resume an externally owned/running thread.
        if self.mode != 'shared' and thread not in self.owned:
            raise RPCError('当前会话不属于手机连接的共享 Codex 服务。请连接共享 daemon，或在手机新建会话；不会复制运行中的会话。')
        if self.mode == 'shared':
            metadata = metadata or self.rpc('thread/read', dict(threadId=thread))['thread']
            if metadata.get('canAcceptDirectInput') is False:
                raise RPCError('此会话不接受直接输入，请在原客户端的主会话中继续。')
            if metadata.get('status', {}).get('type') == 'notLoaded' and thread not in self.owned and not allow_unloaded:
                raise RPCError('此会话未在共享服务中加载。请先在原客户端打开它，手机不会另起运行实例。')
        if thread in self.loaded and not (metadata and metadata.get('status', {}).get('type') == 'notLoaded'):
            return
        resumed = self.rpc('thread/resume', dict(threadId=thread, excludeTurns=True))
        if isinstance(resumed, dict) and 'sandboxPolicy' in resumed:
            self.thread_settings[thread] = resumed
        self.loaded.add(thread)

    def queue_entries(self, thread):
        entries, cursor, seen = [], None, set()
        while True:
            params = dict(threadId=thread, limit=100)
            if cursor:
                params['cursor'] = cursor
            page = self.rpc('thread/queue/list', params)
            values, cursor = queue_page(page)
            entries.extend(values)
            if not cursor:
                return entries
            if cursor in seen:
                raise RPCError('Repeated queue cursor')
            seen.add(cursor)

    @staticmethod
    def queue_card(entry, uncertain=False):
        return queue_card(entry, uncertain=uncertain)

    def queue_action(self, req):
        thread = str(uuid.UUID(req['thread']))
        metadata = self.rpc('thread/read', dict(threadId=thread))['thread']
        if self.mode != 'shared' or metadata.get('canAcceptDirectInput') is False:
            raise RPCError('此会话暂不支持管理排队消息。')
        folder = STATE / 'queue-recovery' / thread
        entries = self.queue_entries(thread)
        if req['op'] == 'queue_list':
            cards = [self.queue_card(e) for e in entries]
            ids = {e['id'] for e in entries}
            if folder.exists():
                for path in sorted(folder.glob('*.json')):
                    entry = json.loads(path.read_text())
                    if entry['id'] not in ids:
                        cards.append(self.queue_card(entry, uncertain=True))
            return dict(messages=cards)
        ident = req['id']
        # Queue IDs are opaque; never interpolate them into filesystem paths.
        backup = folder / (hashlib.sha256(ident.encode()).hexdigest() + '.json')
        action = req['action']
        entry = next((e for e in entries if e['id'] == ident), None)
        if action == 'dismiss':
            backup.unlink(missing_ok=True)
            return dict(note='已移除待确认提示')
        if entry is None:
            raise RPCError('这条消息已被接收或撤回，请刷新队列；未重复发送。')
        params = dict(threadId=thread, queuedSubmissionId=ident)
        if action == 'edit':
            text = req.get('text', '')
            if not text.strip() or len(text.encode()) > 32000:
                raise RPCError('消息不能为空，且不能超过 32000 字节。')
            # Preserve images, mentions and other structured attachments exactly.
            inputs = [dict(type='text', text=text)] + [i for i in entry['input'] if i.get('type') != 'text']
            self.rpc('thread/queue/update', dict(params, input=inputs))
            return dict(note='排队消息已更新')
        if action == 'delete':
            deleted = self.rpc('thread/queue/delete', params).get('deleted')
            if not deleted:
                raise RPCError('消息已离开队列，无法撤回；请查看聊天记录。')
            backup.unlink(missing_ok=True)
            return dict(note='已撤回排队消息')
        if action != 'steer':
            raise RPCError('Unknown queue action')
        if metadata.get('status', {}).get('type') != 'active':
            self.ensure_loaded(thread, metadata, allow_unloaded=True)
            self.rpc('thread/queue/start', params)
            return dict(note='已开始处理这条消息')
        turns = self.rpc('thread/turns/list', dict(threadId=thread, limit=1, sortDirection='desc')).get('data', [])
        active = next((t['id'] for t in turns if t.get('status') == 'inProgress'), None)
        if not active:
            raise RPCError('当前任务状态正在变化，消息仍在队列中，请稍后重试。')
        # Queue deletion and steering are separate protocol operations. Retain a
        # durable copy first, so transport loss can never make the input disappear.
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        temp = backup.with_suffix('.tmp')
        temp.write_text(json.dumps(entry, ensure_ascii=False))
        os.chmod(temp, 0o600); temp.replace(backup)
        try:
            deleted = self.rpc('thread/queue/delete', params).get('deleted')
        except RPCError:
            raise RPCError('撤回结果尚未确认。原文已保留，请刷新队列后核对。')
        if not deleted:
            backup.unlink(missing_ok=True)
            raise RPCError('消息已离开队列，未重复引导。')
        try:
            self.rpc('turn/steer', dict(threadId=thread, expectedTurnId=active,
                     input=entry['input'], clientUserMessageId=entry['clientUserMessageId']))
        except RPCError:
            # The persisted recovery card remains visible even if deletion succeeded.
            raise RPCError('引导结果尚未确认。原文已保留在输入框上方，请核对聊天记录，避免重复发送。')
        backup.unlink(missing_ok=True)
        return dict(note='已将排队消息用于立即引导')

    def handle(self, req):
        op = req['op']
        if op == '_handoff_approvals':
            with self.lock:
                return dict(approvals=[dict(id=a['id'], threadID=a['threadID'], method=a['method'], params=a['params'])
                                      for a in self.approvals.values() if a['threadID'] == req['thread']])
        if op in ('queue_list', 'queue_manage'):
            return self.queue_action(req)
        if op == 'permission_read':
            thread = str(uuid.UUID(req['thread']))
            policy = self.thread_settings.get(thread)
            return dict(known=policy is not None, permission=permission_value(policy) if policy is not None else None)
        if op == 'usage':
            thread = str(uuid.UUID(req['thread']))
            metadata = self.rpc('thread/read', dict(threadId=thread))['thread']
            usage = self.token_usage.get(thread)
            context = None
            if usage:
                context = dict(used=usage.get('last', {}).get('totalTokens'),
                               capacity=usage.get('modelContextWindow'))
            else:
                # Read only the bounded tail of the authoritative rollout, never prompt text.
                try:
                    path = Path(metadata.get('path') or '').resolve()
                    root = Path.home() / '.codex'
                    if path.is_relative_to(root.resolve()) and path.is_file():
                        with path.open('rb') as source:
                            source.seek(0, 2)
                            source.seek(max(0, source.tell() - 2 * 1024 * 1024))
                            lines = source.read().splitlines()
                        for line in reversed(lines):
                            try:
                                event = json.loads(line)
                            except (ValueError, UnicodeError):
                                continue
                            payload = event.get('payload') or {}
                            info = payload.get('info')
                            if event.get('type') == 'event_msg' and payload.get('type') == 'token_count' and info:
                                context = dict(used=(info.get('last_token_usage') or {}).get('total_tokens'),
                                               capacity=info.get('model_context_window'))
                                break
                except (OSError, ValueError):
                    pass
            error = None
            if self.limits_cache is None or time.monotonic() - self.limits_checked > 30:
                try:
                    self.limits_cache = self.rpc('account/rateLimits/read', {})
                    self.limits_checked = time.monotonic()
                except RPCError:
                    error = '暂时无法读取账户额度，请稍后刷新。'
            limits = self.limits_cache or {}
            buckets = limits.get('rateLimitsByLimitId') or {}
            if not buckets and limits.get('rateLimits'):
                buckets = {'codex': limits['rateLimits']}
            windows = []
            for key, bucket in buckets.items():
                for kind in ('primary', 'secondary'):
                    window = bucket.get(kind)
                    if window:
                        windows.append(dict(id=key + ':' + kind, name=bucket.get('limitName') or key,
                                            usedPercent=window.get('usedPercent'),
                                            minutes=window.get('windowDurationMins'), resetsAt=window.get('resetsAt')))
            return dict(context=context, windows=windows, error=error)
        if op == 'models':
            return dict(models=self.catalog(), mode=self.mode)
        if op == 'resume_thread':
            thread = str(uuid.UUID(req['thread']))
            if self.mode != 'shared':
                raise RPCError('恢复历史聊天需要连接共享服务。')
            metadata = self.rpc('thread/read', dict(threadId=thread))['thread']
            if metadata.get('status', {}).get('type') not in ('notLoaded', 'idle', 'systemError'):
                raise RPCError('会话状态已变化，请刷新后继续；不会重启正在运行的任务。')
            # Resume within the same daemon, preserving stored settings and identity.
            # No turn is started, queued or interrupted by this explicit action.
            self.ensure_loaded(thread, metadata, allow_unloaded=True)
            return dict(note='历史聊天已恢复，可以继续发送消息。')
        if op == 'history_v2':
            thread = str(uuid.UUID(req['thread']))
            params = dict(threadId=thread, limit=80, sortDirection='desc')
            if req.get('cursor'):
                params['cursor'] = req['cursor']
            metadata = self.rpc('thread/read', dict(threadId=thread))['thread']
            self.cwd[thread] = metadata.get('cwd', str(Path.home()))
            status = metadata.get('status', {}).get('type')
            if status not in ('idle', 'active', 'notLoaded', 'systemError'): raise ProtocolCompatibilityError('thread/read status')
            controllable = thread in self.owned or (
                self.mode == 'shared' and status in ('idle', 'active', 'systemError')
                and metadata.get('canAcceptDirectInput') is not False)
            if self.mode == 'shared' and controllable and status in ('idle', 'active'):
                self.ensure_loaded(thread, metadata)
            busy = status == 'active'
            # Joining a running thread does not replay turn/started. Read its
            # current turn id without modifying its configuration or execution.
            if self.mode == 'shared' and busy and thread not in self.active:
                turns, _ = page_values(self.rpc('thread/turns/list', dict(threadId=thread, limit=1, sortDirection='desc')), 'thread/turns/list')
                for value in turns:
                    if value.get('status') == 'inProgress':
                        self.active[thread] = value['id']
            elif self.mode == 'shared' and status in ('idle', 'notLoaded', 'systemError'):
                self.active.pop(thread, None)
            try:
                if str(req.get('cursor', '')).startswith('fallback:'):
                    raise RPCError('thread/items/list is not supported yet')
                page = self.rpc('thread/items/list', params)
            except RPCError as error:
                # 0.167.1 cannot page items for some live/in-memory threads.
                if 'not supported yet' not in str(error) and '-32601' not in str(error):
                    raise
                try:
                    full = self.rpc('thread/read', dict(threadId=thread, includeTurns=True))['thread']
                except RPCError as read_error:
                    if thread not in self.owned or 'not supported yet' not in str(read_error):
                        raise
                    # A newly started owned thread may not have persisted turns yet.
                    # Its live notifications are merged below, then history is retried.
                    full = dict(turns=[])
                if not isinstance(full.get('turns'), list): raise ProtocolCompatibilityError('thread/read turns')
                if any(not isinstance(t.get('items'), list) for t in full['turns']): raise ProtocolCompatibilityError('thread/read turn items')
                all_entries = [dict(item=item, turnId=turn['id'])
                               for turn in full.get('turns', []) for item in turn.get('items', [])]
                cursor = str(req.get('cursor', ''))
                end = int(cursor.removeprefix('fallback:')) if cursor.startswith('fallback:') else len(all_entries)
                start = max(0, end - 80)
                page = dict(data=list(reversed(all_entries[start:end])),
                            nextCursor='fallback:' + str(start) if start else None)
            values, _ = history_values(page)
            entries = list(reversed(values))
            # Copy mutable stream state before rendering to avoid concurrent delta mutation.
            with self.lock:
                live = json.loads(json.dumps(self.live.get(thread, {})))
                approvals = [dict(id=a['id'], threadID=a['threadID'], method=a['method'], params=a['params'])
                             for a in self.approvals.values() if a['threadID'] == thread]
                turn = self.active.get(thread)
            if not req.get('cursor'):
                entries = merge_live_entries(entries, live, turn or '')
            queued_count, warnings = None, []
            if not req.get('cursor'):
                relayed, relay_failed = self.relay.approvals(thread)
                # Prefer the current connection if the daemon broadcasts the
                # same request to both subscribers; retain legacy card IDs too.
                approvals = list({approval_key(a): a for a in relayed + approvals}.values())
                if relay_failed: warnings.append('旧连接的待确认事项暂未同步，正在重试')
            if self.mode == 'shared' and controllable:
                try:
                    queue, _ = queue_page(self.rpc('thread/queue/list', dict(threadId=thread, limit=100)))
                    queued_count = len(queue)
                except (RPCError, ProtocolCompatibilityError):
                    warnings.append('队列状态暂不可用，聊天记录仍可阅读')
            turn_times = {}
            with self.lock:
                network_status = self.network_issues.get(thread)
                recent_network_events = list(self.network_events.get(thread, []))
            network_events = recent_network_events
            try:
                latest_turns, _ = page_values(self.rpc('thread/turns/list', dict(threadId=thread, limit=100, sortDirection='desc')), 'thread/turns/list')
                if latest_turns and not busy:
                    network_status = network_issue(latest_turns[0].get('error'), latest_turns[0].get('id', ''))
                    with self.lock:
                        self.network_issues.pop(thread, None)
                live_turns = {event['turnID'] for event in recent_network_events}
                persisted_errors = []
                for value in reversed(latest_turns):
                    if value.get('id') in live_turns: continue
                    issue = network_issue(value.get('error'), value.get('id', ''))
                    if issue:
                        issue['eventID'] = 'turn-error:' + value['id']
                        if value.get('completedAt') is not None: issue['occurredAtMs'] = value['completedAt'] * 1000
                        persisted_errors.append(issue)
                turn_order = {value['id']: index for index, value in enumerate(reversed(latest_turns))}
                network_events = sorted(persisted_errors + recent_network_events,
                    key=lambda event: (turn_order.get(event['turnID'], len(turn_order)), event.get('occurredAtMs') or 0))[-3:]
                if network_status and network_events and network_events[-1]['turnID'] == network_status['turnID']:
                    network_status = dict(network_events[-1], **{key: network_status[key] for key in ('message', 'retrying')})
                    network_events[-1] = network_status
                for value in latest_turns:
                    turn_times[value['id']] = {key: value.get(key) for key in ('startedAt', 'completedAt', 'durationMs', 'status')}
            except (RPCError, ProtocolCompatibilityError):
                warnings.append('任务详情暂不可用，聊天正文已更新')
            saved_settings = self.thread_settings.get(thread, {})
            return dict(items=self.render(thread, entries), warnings=warnings, historyOrderVersion=1, networkStatus=network_status, networkStatuses=network_events, networkStatusVersion=1, turnTimes=turn_times,
                        model=saved_settings.get('model', metadata.get('model')), reasoningEffort=saved_settings.get('effort', metadata.get('reasoningEffort')),
                        serviceTier=(saved_settings['serviceTier'] or 'default') if 'serviceTier' in saved_settings else metadata.get('serviceTier'), nextCursor=page.get('nextCursor'),
                        approvals=approvals, activeTurn=turn, mode=self.mode,
                        controllable=controllable, busy=busy or bool(turn), queuedCount=queued_count,
                        resumable=self.mode == 'shared' and status == 'notLoaded' and metadata.get('canAcceptDirectInput') is not False)
        if op == 'new_thread':
            cwd = str(Path(req['cwd']).expanduser().resolve(strict=True))
            if not Path(cwd).is_dir():
                raise RPCError('Project directory does not exist')
            options = self.options(dict(req, permission=req.get('permission') or 'full'))
            options.pop('effort', None)  # Applied on turn/start, not thread/start.
            policy = options.pop('sandboxPolicy', None)
            if policy:
                options['sandbox'] = {'dangerFullAccess': 'danger-full-access',
                                      'workspaceWrite': 'workspace-write',
                                      'readOnly': 'read-only'}[policy['type']]
            result = self.rpc('thread/start', dict(cwd=cwd, **options))
            thread = result['thread']
            self.cwd[thread['id']] = thread.get('cwd', cwd)
            self.owned.add(thread['id'])
            self.loaded.add(thread['id'])
            return dict(thread=dict(id=thread['id'], title=thread.get('name') or '新对话', cwd=thread.get('cwd', cwd)))
        if op == 'turn':
            thread = str(uuid.UUID(req['thread']))
            text = req.get('text', '')
            if len(text.encode()) > 32000:
                raise RPCError('Message too long')
            inputs = []
            if text.strip():
                inputs.append(dict(type='text', text=text))
            photos = json.loads(req.get('photos', '[]'))
            if len(photos) > 6:
                raise RPCError('At most six images per message')
            for token in photos:
                source = STATE / 'uploads' / (str(uuid.UUID(token)) + '.jpg')
                validate_image(source)
                inputs.append(dict(type='localImage', path=str(source)))
            if not inputs:
                raise RPCError('Empty message')
            options = self.options(req)
            if self.connection is None:
                self.rpc('thread/read', dict(threadId=thread))
            if self.mode != 'shared' and thread not in self.owned:
                if req.get('sendMode') == 'steer':
                    raise RPCError('立即引导需要恢复共享会话连接，消息尚未提交。')
                if options or photos:
                    raise RPCError('此会话仅支持文字排队。要更改模型或发送图片，请连接共享 daemon，或在手机新建会话。')
                output = subprocess.run(['codex', 'queue', '--thread', thread, '--message', text],
                                        capture_output=True, text=True, timeout=30)
                if output.returncode:
                    raise RPCError(output.stderr[:3000])
                return dict(note='已入队；等待原会话接收', turnID=None)
            if self.mode == 'shared':
                metadata = self.rpc('thread/read', dict(threadId=thread))['thread']
                self.ensure_loaded(thread, metadata, allow_unloaded=True)
                busy = metadata.get('status', {}).get('type') == 'active'
                if busy and req.get('sendMode') == 'steer':
                    turns = self.rpc('thread/turns/list', dict(threadId=thread, limit=1, sortDirection='desc')).get('data', [])
                    active = next((t['id'] for t in turns if t.get('status') == 'inProgress'), None)
                    if not active:
                        raise RPCError('任务状态正在变化，请稍后再发送；消息尚未提交。')
                    result = self.rpc('turn/steer', dict(threadId=thread, expectedTurnId=active,
                                      input=inputs, clientUserMessageId=req['requestID']))
                    return dict(note='已提交到当前任务', turnID=result.get('turnId'))
                if options:
                    if busy:
                        raise RPCError('会话正在运行，请沿用会话设置排队发送，或等待完成后更改模型与强度。')
                    # This API only updates subsequent turns, never the active one.
                    settings_ack(self.rpc('thread/settings/update', dict(threadId=thread, **options)))
                queued = self.rpc('thread/queue/add', dict(threadId=thread, input=inputs,
                                                         clientUserMessageId=req['requestID']))
                if not busy:
                    try:
                        result = self.rpc('thread/queue/start', dict(threadId=thread,
                                          queuedSubmissionId=queued['queuedSubmission']['id']))
                        return dict(note='已发送到原会话', turnID=result.get('turn', {}).get('id'))
                    except RPCError as error:
                        # Queue insertion succeeded. Never report a failed send and
                        # invite duplication, or fall back to steering an active turn.
                        # Shared daemon clients can drain the queue before start
                        # reaches it. Confirm this exact submission, not merely an
                        # unrelated active turn or another message with equal text.
                        if 'Codex transport disconnected' in str(error):
                            return dict(note='服务器已接收，正在同步会话状态，请勿重复发送。', turnID=None)
                        try:
                            page = self.rpc('thread/items/list', dict(threadId=thread, limit=8, sortDirection='desc'))
                            entries, _ = history_values(page)
                            for entry in entries:
                                item = entry['item']
                                if item['type'] == 'userMessage' and item.get('clientId') == req['requestID']:
                                    return dict(note='已发送到原会话', turnID=entry.get('turnId'))
                        except (RPCError, ProtocolCompatibilityError):
                            pass  # Acceptance is known; execution may still be pending.
                        if 'active or pending turn' not in str(error):
                            return dict(note='服务器已接收，正在同步会话状态，请勿重复发送。', turnID=None)
                return dict(note='已排队；当前任务不受影响，完成后继续', turnID=None)
            self.ensure_loaded(thread)
            result = self.rpc('turn/start', dict(threadId=thread, input=inputs,
                                                clientUserMessageId=req['requestID'], **options))
            turn = result.get('turn', {})
            self.active[thread] = turn.get('id', '')
            return dict(note='已发送', turnID=turn.get('id'))
        if op in ('goal_get', 'goal_set', 'goal_clear', 'compact'):
            thread = str(uuid.UUID(req['thread']))
            metadata = self.rpc('thread/read', dict(threadId=thread))['thread']
            if op == 'goal_get':
                return goal_value(self.rpc('thread/goal/get', dict(threadId=thread)))
            if self.mode != 'shared' and thread not in self.owned:
                raise RPCError('此操作需要共享会话连接，或手机创建的会话。')
            self.ensure_loaded(thread, metadata)
            if op == 'compact':
                if metadata.get('status', {}).get('type') != 'idle':
                    raise RPCError('请等待当前任务完成后再压缩上下文，不会中断运行中的任务。')
                self.rpc('thread/compact/start', dict(threadId=thread))
                return dict(note='已请求压缩上下文，请等待服务器完成。')
            if op == 'goal_clear':
                cleared = object_value(self.rpc('thread/goal/clear', dict(threadId=thread, origin='user')), 'thread/goal/clear')
                if type(cleared.get('cleared')) is not bool: raise ProtocolCompatibilityError('thread/goal/clear')
                if not cleared['cleared']: raise RPCError('目标未清除，请刷新确认')
                return dict(note='目标已清除；当前轮次不会因此停止。')
            params = dict(threadId=thread, origin='user')
            if 'objective' in req:
                objective = req['objective'].strip()
                if not objective or len(objective.encode()) > 16000:
                    raise RPCError('目标不能为空，且不能超过 16000 字节。')
                params['objective'] = objective
            if 'status' in req:
                if req['status'] not in ('active', 'paused', 'complete'):
                    raise RPCError('Unsupported goal status')
                params['status'] = req['status']
            # Pocket goals have no token budget. Explicit null also clears legacy caps.
            params['tokenBudget'] = None
            saved = goal_value(self.rpc('thread/goal/set', params), allow_absent=False)['goal']
            if any(saved.get(k) != params[k] for k in ('objective', 'status') if k in params):
                raise RPCError('目标更新结果与选择不一致，请刷新确认')
            return dict(note='目标已更新；当前轮次不会被打断。')
        if op == 'interrupt':
            thread = str(uuid.UUID(req['thread']))
            turn = self.active.get(thread)
            if not turn:
                raise RPCError('No active turn available to interrupt')
            self.rpc('turn/interrupt', dict(threadId=thread, turnId=turn))
            return dict(note='已请求停止')
        if op == 'answer':
            token = req['approval']
            with self.lock:
                approval = self.approvals.get(token)
            if not approval or approval['threadID'] != req['thread']:
                if self.relay.sources:
                    return self.relay.answer(req)
                raise RPCError('This request is no longer pending')
            method = approval['method']
            if method in ('item/commandExecution/requestApproval', 'item/fileChange/requestApproval'):
                decision = req['decision']
                if decision not in ('accept', 'decline'):
                    raise RPCError('Unsupported approval decision')
                result = dict(decision=decision)
            elif method == 'item/tool/requestUserInput':
                answers = json.loads(req['answers'])
                for question in approval['params'].get('questions', []):
                    answer = answers.get(question['id'], {}).get('answers')
                    if not isinstance(answer, list) or not answer or not all(isinstance(x, str) and x.strip() for x in answer):
                        raise RPCError('Please answer every question')
                result = dict(answers=answers)
            else:
                raise RPCError('This request type must be handled in the original Codex client')
            self.connection.write(dict(id=approval['rpcID'], result=result))
            with self.lock:
                self.approvals.pop(token, None)
            return dict(note='已提交')
        if op == 'image_file':
            source = self.assets.get((req['thread'], req['asset']))
            if not source:
                if self.relay.sources: return self.relay.image_file(req)
                raise RPCError('图片引用已过期，请刷新这段聊天记录')
            if source.startswith(('https://', 'http://')): return dict(link=source)
            if source.startswith('data:image/'):
                folder = STATE / 'image-files'
                folder.mkdir(parents=True, exist_ok=True, mode=0o700)
                path = folder / (hashlib.sha256(source.encode()).hexdigest() + '.image')
                if not path.exists():
                    temporary = path.with_suffix('.' + uuid.uuid4().hex + '.tmp')
                    try:
                        encoded = source.split(',', 1)[1]
                        with temporary.open('xb') as output:
                            os.chmod(temporary, 0o600)
                            for offset in range(0, len(encoded), 256 * 1024):
                                output.write(base64.b64decode(encoded[offset:offset + 256 * 1024], validate=True))
                        validate_image_file(temporary)
                        temporary.replace(path)
                    finally:
                        temporary.unlink(missing_ok=True)
            else:
                path = Path(source).expanduser()
            validate_image_file(path)
            return dict(link=str(path.resolve()))
        if op == 'image':
            source = self.assets.get((req['thread'], req['asset']))
            if not source:
                raise RPCError('Image reference expired; refresh this conversation')
            if source.startswith('data:image/'):
                data = base64.b64decode(source.split(',', 1)[1], validate=True)
                if len(data) > 8_000_000:
                    raise RPCError('Image larger than 8 MB')
            else:
                data = validate_image(Path(source).expanduser())
            return dict(base64=base64.b64encode(data).decode())
        if op == 'upload_prepare':
            uploads = STATE / 'uploads'
            uploads.mkdir(mode=0o700, exist_ok=True)
            token = str(uuid.uuid4())
            path = uploads / (token + '.jpg')
            path.touch(mode=0o600, exist_ok=False)
            return dict(token=token)
        if op == 'upload_chunk':
            path = STATE / 'uploads' / (str(uuid.UUID(req['token'])) + '.jpg')
            chunk = base64.b64decode(req['data'], validate=True)
            if len(chunk) > 36000:
                raise RPCError('Image chunk too large')
            with path.open('r+b') as file:
                file.seek(0, 2)
                if file.tell() != int(req['offset']) or file.tell() + len(chunk) > 8_000_000:
                    raise RPCError('Invalid image offset or size')
                file.write(chunk)
            return dict(note='ok')
        if op == 'steer':
            thread = str(uuid.UUID(req['thread']))
            expected = str(uuid.UUID(req['expectedTurnID']))
            text = req.get('text', '')
            if not text.strip() or len(text.encode()) > 32000:
                raise RPCError('Invalid steering message')
            if self.connection is None:
                self.rpc('thread/read', dict(threadId=thread))
            if self.mode != 'shared':
                raise RPCError('引导需要共享 daemon 连接')
            metadata = self.rpc('thread/read', dict(threadId=thread))['thread']
            if metadata.get('canAcceptDirectInput') is False:
                raise RPCError('此会话不接受直接输入，请在主会话中继续。')
            if metadata.get('status', {}).get('type') in ('idle', 'systemError', 'notLoaded'):
                # No live turn to steer: this explicit user input wakes the same
                # conversation. Never interrupt an active turn or replay a failed write.
                return self.handle(dict(req, op='turn'))
            result = self.rpc('turn/steer', dict(threadId=thread, expectedTurnId=expected,
                              input=[dict(type='text', text=text)], clientUserMessageId=req['requestID']))
            return dict(note='已提交到当前任务', turnID=result.get('turnId'))
        if op == 'rpc':
            method = req['method']
            if method not in ('thread/list', 'thread/read', 'thread/items/list'):
                raise RPCError('RPC method is not allowed')
            return self.rpc(method, json.loads(req['params']))
        raise RPCError('Unknown session operation')


def validate_image_file(path):
    # Inspect only the header. File transport downloads bounded chunks to disk;
    # the size of the original is unrelated to decoded thumbnail memory.
    if not path.is_file(): raise RPCError('图片文件不存在')
    with path.open('rb') as file: header = file.read(16)
    if not (header.startswith(b'\xff\xd8\xff') or header.startswith(b'\x89PNG\r\n\x1a\n')
            or header.startswith((b'GIF87a', b'GIF89a')) or (header.startswith(b'RIFF') and header[8:12] == b'WEBP')):
        raise RPCError('Unsupported image format')


def validate_image(path):
    if not path.is_file() or path.stat().st_size > 8_000_000:
        raise RPCError('Image missing or larger than 8 MB')
    data = path.read_bytes()
    if not (data.startswith(b'\xff\xd8\xff') or data.startswith(b'\x89PNG\r\n\x1a\n')
            or data.startswith((b'GIF87a', b'GIF89a')) or (data.startswith(b'RIFF') and data[8:12] == b'WEBP')):
        raise RPCError('Unsupported image format')
    return data


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    session = None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.activity_lock = threading.Lock()
        self.inflight = 0
        self.last_request = time.monotonic()
        self.retiring = False
        self.next_retire_check = 0

    def upgrade_status(self):
        with self.activity_lock, self.session.lock:
            connection = self.session.connection
            ready = (self.inflight == 0 and not self.session.active and not self.session.approvals
                     and (connection is None or (self.session.mode == 'shared' and not connection.pending)))
            threads = self.session.loaded | self.session.owned | set(self.session.active)
            threads |= {a['threadID'] for a in self.session.approvals.values()}
            return dict(ready=ready, mode=self.session.mode, handoffVersion=1, threads=sorted(threads))

    def service_actions(self):
        # Only managed, unused shared proxies retire themselves. Isolated Codex
        # owners are never stopped for an adapter update. Old releases remain.
        if not MANAGED.get('runtimeIsolation') or self.retiring:
            return
        now = time.monotonic()
        if now < self.next_retire_check or now - self.last_request < 120:
            return
        self.next_retire_check = now + 30
        # Never retire the current adapter: only a superseded version with no
        # users of its endpoint. This avoids idle-exit races on normal sends.
        launcher = Path(__file__).resolve().parent.parent.parent / 'bridge.py'
        try:
            active = launcher.open().readline()
        except OSError:
            return
        if not active.startswith('# codex-pocket-managed: ') or Path(__file__).resolve().parent.name in active:
            return
        if not self.upgrade_status()['ready']:
            return
        with self.activity_lock:
            if self.inflight or time.monotonic() - self.last_request < 120:
                return
            self.retiring = True
        threading.Thread(target=self.shutdown, daemon=True).start()


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        counted = False
        try:
            line = self.rfile.readline(MAX_FRAME + 1)
            if len(line) > MAX_FRAME:
                raise RPCError('Request too large')
            req = json.loads(line)
            if req.get('op') == '_upgrade_status':
                result = dict(ok=True, data=self.server.upgrade_status())
            elif req.get('op') == '_handoff_approvals':
                result = dict(ok=True, data=self.server.session.handle(req))
            else:
                with self.server.activity_lock:
                    if self.server.retiring:
                        raise RPCError('Adapter is retiring; retry after reconnecting')
                    self.server.inflight += 1
                    self.server.last_request = time.monotonic()
                    counted = True
                result = dict(ok=True, data=self.server.session.handle(req))
        except Exception as error:
            result = failure(error)
        try:
            self.wfile.write((json.dumps(result, ensure_ascii=False) + '\n').encode())
        finally:
            if counted:
                with self.server.activity_lock:
                    self.server.inflight -= 1
                    self.server.last_request = time.monotonic()


def socket_path():
    # Keep sockaddr_un under Linux's 108-byte limit, including long home directories.
    suffix = '-' + Path(__file__).resolve().parent.name[:16] if MANAGED.get('runtimeIsolation') == 1 else ''
    return Path('/tmp') / ('codex-pocket-' + str(os.getuid())) / ('session' + suffix + '.sock')


def request(req):
    state = STATE
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    folder = socket_path().parent
    folder.mkdir(mode=0o700, exist_ok=True)
    if folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077:
        raise RPCError('Unsafe Unix socket directory permissions')
    def connect():
        connection = socket.socket(socket.AF_UNIX)
        connection.settimeout(90)
        try:
            connection.connect(str(socket_path()))
            return connection
        except Exception:
            connection.close()
            raise
    lock_name = socket_path().stem + '-daemon.lock' if MANAGED.get('runtimeIsolation') else 'daemon.lock'
    with (state / lock_name).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            connection = connect()
        except (FileNotFoundError, ConnectionRefusedError):
            subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--serve'],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
            for attempt in range(100):
                try:
                    connection = connect()
                    break
                except (FileNotFoundError, ConnectionRefusedError):
                    time.sleep(.05)
            else:
                raise RPCError('Unable to start local session bridge')
    with connection:
        connection.sendall((json.dumps(req) + '\n').encode())
        with connection.makefile('rb') as response:
            data = response.readline(MAX_FRAME + 1)
        if len(data) > MAX_FRAME:
            raise RPCError('Response too large')
        result = json.loads(data)
        if not result['ok']:
            if result.get('errorCode') == 'protocol_incompatible': raise ProtocolCompatibilityError('runtime', message=result['error'])
            raise RPCError(result['error'])
        return result['data']


def serve():
    os.umask(0o077)
    path = socket_path()
    if path.exists():
        path.unlink()
    server = Server(str(path), Handler)
    server.session = Session()
    os.chmod(path, 0o600)
    try:
        server.serve_forever()
    finally:
        if server.session.connection:
            server.session.connection.close()
        server.server_close()
        path.unlink(missing_ok=True)


if __name__ == '__main__' and '--serve' in sys.argv:
    serve()
