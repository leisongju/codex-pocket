#!/usr/bin/env python3
"""One JSON request per SSH exec. No listener, no credentials, no shell interpolation."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import uuid

from protocol import success, failure, ProtocolCompatibilityError, page_values, settings_ack, permission_value

MAX_REQUEST = 180_000


def run(args, timeout=12):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if p.returncode:
        raise ValueError((p.stderr or p.stdout or 'Command failed')[:3000])
    return p.stdout


def tmux(*args):
    return run(['tmux', *args])


def panes():
    if not shutil.which('tmux'):
        return []
    p = subprocess.run(['tmux', 'list-panes', '-a', '-F',
                        '#{pane_id}\t#{session_name}\t#{pane_current_command}\t#{pane_pid}\t#{@codex_pocket}'],
                       capture_output=True, text=True, timeout=5)
    if p.returncode:
        return []
    result = []
    for line in p.stdout.splitlines():
        fields = line.split('\t')
        if len(fields) != 5:
            continue
        pane, session, command, pid, managed = fields
        result.append(dict(id=pane, session=session, command=command,
                           pid=int(pid), managed=managed == '1'))
    return result


def require_pane(pane, writing=False):
    if not isinstance(pane, str) or not re.fullmatch(r'%\d+', pane):
        raise ValueError('Invalid pane ID')
    entry = next((p for p in panes() if p['id'] == pane), None)
    if entry is None:
        raise ValueError('Pane no longer exists')
    if writing and not entry['managed']:
        raise ValueError('Pane is read-only. Enable it on the server with bridge.py --adopt %N')
    if writing and not foreground_codex(entry['pid']):
        raise ValueError('Codex is not the foreground process; refusing to type into a shell or tool')
    return entry


def foreground_codex(pane_pid):
    """Require a codex process in the terminal's foreground process group."""
    try:
        # /proc/PID/stat field 8 = foreground process group; comm may contain spaces.
        fields = Path(f'/proc/{pane_pid}/stat').read_text().rsplit(')', 1)[1].split()
        foreground_group = int(fields[5])
        if foreground_group <= 0:
            return False
        for path in Path('/proc').glob('[0-9]*/stat'):
            try:
                stat = path.read_text().rsplit(')', 1)[1].split()
                if int(stat[2]) != foreground_group:
                    continue
                cmd = (path.parent / 'cmdline').read_bytes().split(b'\0')
                # Native codex binary or node launcher; do not match arbitrary prompt text.
                executable = Path(cmd[0].decode()).name if cmd else ''
                launcher = Path(cmd[1].decode()).name if len(cmd) > 1 else ''
                if executable == 'codex' or (executable == 'node' and launcher in ('codex', 'codex.js')):
                    return True
            except (OSError, ValueError, IndexError, UnicodeError):
                continue
    except (OSError, ValueError, IndexError):
        pass
    return False


def rpc(method, params):
    from runtime import request
    return request(dict(op='rpc', method=method, params=json.dumps(params)))


def thread_id(value):
    return str(uuid.UUID(value))


def recover_inline_image(req):
    """Read-only repair for raw Base64 registered as a path by an older adapter."""
    from presentation import inline_image_source
    thread = thread_id(req['thread'])
    metadata = rpc('thread/read', dict(threadId=thread))['thread']
    params = dict(threadId=thread, limit=80, sortDirection='desc')
    cursors = set()
    while True:
        page = rpc('thread/items/list', params)
        for entry in page.get('data', []):
            item = entry['item']
            raw = item.get('result')
            if item.get('type') not in ('imageGeneration', 'imageView') or not isinstance(raw, str):
                continue
            source = inline_image_source(raw)
            if source == raw or not source.startswith('data:image/'):
                continue
            path = Path(raw).expanduser()
            if not path.is_absolute():
                path = Path(metadata.get('cwd') or str(Path.home())) / path
            legacy_id = hashlib.sha256((thread + '\0' + str(path.resolve())).encode()).hexdigest()
            if legacy_id == req['asset']:
                return dict(base64=source.split(',', 1)[1])
        cursor = page.get('nextCursor')
        if not cursor or cursor in cursors:
            raise ValueError('图片引用已更新，请重新打开对话后重试。')
        cursors.add(cursor)
        params['cursor'] = cursor


def update_model_settings(req):
    from runtime import RPCConnection, Session
    thread = thread_id(req['thread'])
    connection = RPCConnection(['codex', 'app-server', 'proxy'], lambda _: None, websocket=True)
    try:
        session = Session()
        session.rpc = connection.request
        # This endpoint intentionally cannot change permissions or start a turn.
        options = session.options({key: req[key] for key in ('model', 'effort', 'tier') if key in req})
        if not options.get('model'):
            raise ValueError('请选择模型后重试。')
        settings_ack(connection.request('thread/settings/update', dict(threadId=thread, **options)))
        note = '已同步会话设置'
        if req.get('expectedTurnID'):
            try:
                status = connection.request('turn/settings/update', dict(threadId=thread,
                                            turnId=thread_id(req['expectedTurnID']), **options))
                if status.get('status') == 'applied':
                    note = '已同步；当前任务后续推理使用新设置'
                elif status.get('status') == 'targetUnavailable':
                    note = '已同步；当前轮次已结束，新设置用于后续任务'
                else:
                    note = '会话设置已保存；当前轮次返回了未知状态，请刷新确认'
            except ValueError:
                note = '会话设置已保存；当前轮次未能更新，新设置用于后续任务'
        return dict(note=note, model=options['model'], effort=options.get('effort', ''),
                    tier=options.get('serviceTier', ''))
    finally:
        connection.close()


def message_text(value):
    if not isinstance(value, str) or not value.strip() or len(value.encode()) > 32_000:
        raise ValueError('Message must be 1–32000 bytes')
    if any(ord(c) < 32 and c not in '\n\t' for c in value) or '\x7f' in value:
        raise ValueError('Control characters are not allowed in messages')
    return value


def history_messages(thread):
    messages = []
    for turn in thread.get('turns', []):
        for item in turn.get('items', []):
            kind = item.get('type')
            if kind == 'userMessage':
                text = '\n'.join(c.get('text', '') for c in item.get('content', []) if c.get('type') == 'text')
                role = 'user'
            elif kind == 'agentMessage':
                text, role = item.get('text', ''), 'assistant'
            else:
                continue
            messages.append(dict(id=item.get('id', str(len(messages))), role=role, text=text))
    # Keep SSH response comfortably bounded. Full history remains on server.
    return messages[-300:]


def enrich_message_phases(result, req):
    """Keep a running older adapter compatible without restarting any task."""
    messages = [i for i in result.get('items', []) if i.get('kind') == 'agentMessage' and not i.get('phase')]
    if not messages:
        return
    cache_file = Path.home() / '.cache/codex-pocket/message-phases' / (thread_id(req['thread']) + '.json')
    try:
        cache = json.loads(cache_file.read_text())
    except (OSError, ValueError):
        cache = {}
    def signature(item):
        return hashlib.sha256(json.dumps([item.get('text'), item.get('completedAtMs'), item.get('status')], ensure_ascii=False).encode()).hexdigest()
    missing = []
    for item in messages:
        saved = cache.get(item['id'], {})
        if saved.get('signature') == signature(item):
            item['phase'] = saved.get('phase')
        else:
            missing.append(item)
    if not missing:
        return
    try:
        params = dict(threadId=thread_id(req['thread']), limit=80, sortDirection='desc')
        if req.get('cursor'):
            params['cursor'] = req['cursor']
        if str(req.get('cursor', '')).startswith('fallback:'):
            raise ValueError('fallback')
        entries = rpc('thread/items/list', params).get('data', [])
    except ValueError:
        try:
            full = rpc('thread/read', dict(threadId=thread_id(req['thread']), includeTurns=True))['thread']
            entries = [dict(item=i) for t in full.get('turns', []) for i in t.get('items', [])]
        except ValueError:
            return
    by_id = {e['item']['id']: e['item'] for e in entries}
    for item in missing:
        raw = by_id.get(item['id'])
        if raw is not None:
            item['phase'] = raw.get('phase')
            cache[item['id']] = dict(signature=signature(item), phase=item['phase'])
    try:
        cache_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temporary = cache_file.with_suffix('.' + uuid.uuid4().hex + '.tmp')
        temporary.write_text(json.dumps(cache))
        temporary.chmod(0o600)
        temporary.replace(cache_file)
    except OSError:
        pass


def project_names():
    try:
        data = json.loads((Path.home() / '.config/codex-pocket/projects.json').read_text())
        return {path: name for path, name in data.items()
                if isinstance(path, str) and path.startswith('/') and isinstance(name, str) and name.strip()}
    except (OSError, ValueError, AttributeError):
        return {}


def current_permission(thread):
    # Read the latest actual turn policy; do not infer access from client defaults.
    metadata = rpc('thread/read', dict(threadId=thread))['thread']
    source_path = metadata.get('path')
    if isinstance(source_path, str) and Path(source_path).is_file():
        paths = [Path(source_path)]
    else:
        paths = list((Path.home() / '.codex' / 'sessions').glob('**/*' + thread + '*.jsonl'))
        paths += list((Path.home() / '.codex' / 'archived_sessions').glob('**/*' + thread + '*.jsonl'))
    for path in sorted(paths, key=lambda p: p.stat().st_mtime, reverse=True):
        with path.open('rb') as source:
            source.seek(0, 2)
            end = source.tell()
            tail = b''
            minimum = max(0, end - 2 * 1024 * 1024)
            while end > minimum:
                start = max(minimum, end - 65536)
                source.seek(start)
                parts = (source.read(end - start) + tail).split(b'\n')
                tail = parts[0]
                lines = parts[1:] if start else parts
                for line in reversed(lines):
                    if b'"turn_context"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if event.get('type') != 'turn_context':
                        continue
                    policy = event.get('payload', {})
                    value = permission_value(policy)
                    return dict(permission=value)
                end = start
    return dict(permission=None)


def dispatch(req):
    op = req.get('op')
    if op == 'queue_manage' and str(req.get('id', '')).startswith('held:'):
        if req.get('action') != 'dismiss': raise ValueError('请先核对这条待确认消息')
        path = Path.home() / '.local/state/codex-pocket/held-queue' / (str(uuid.UUID(req['id'][5:])) + '.json')
        if path.exists():
            if json.loads(path.read_text()).get('thread') != thread_id(req['thread']): raise ValueError('消息不属于当前对话')
            path.unlink()
        return dict(note='已移除待确认提示')
    if op in ('queue_list', 'queue_promote', 'queue_update', 'queue_delete', 'manage_thread', 'sections', 'section_create', 'watch'):
        # Use the existing shared-daemon controls consistently. Older persistent
        # adapters expose a different queue shape and cannot handle these ops.
        from mobile_controls import dispatch as mobile_dispatch
        return mobile_dispatch(req)
    if op == 'image_info':
        from presentation import present, inline_image_source
        thread, asset_id = thread_id(req['thread']), str(req['asset'])
        if not re.fullmatch(r'[a-f0-9]{64}', asset_id):
            raise ValueError('Invalid image reference')
        cache_path = Path.home() / '.cache/codex-pocket/media-links' / (thread + '.json')
        try:
            cache = json.loads(cache_path.read_text())
        except (OSError, ValueError):
            cache = {}
        if asset_id in cache:
            return dict(link=cache[asset_id])
        metadata = rpc('thread/read', dict(threadId=thread))['thread']
        def register(source):
            source = inline_image_source(source)
            if not source.startswith(('data:', 'https:', 'http:')):
                path = Path(source).expanduser()
                if not path.is_absolute():
                    path = Path(metadata.get('cwd') or str(Path.home())) / path
                source = str(path.resolve())
            return dict(id=hashlib.sha256((thread + '\0' + source).encode()).hexdigest())
        params, seen = dict(threadId=thread, limit=80, sortDirection='desc'), set()
        for _ in range(150):
            page = rpc('thread/items/list', params)
            for entry in page.get('data', []):
                raw = entry['item']
                if raw.get('type') not in ('agentMessage', 'userMessage', 'imageView', 'imageGeneration', 'mcpToolCall', 'dynamicToolCall'):
                    continue
                for image in present(raw, register_asset=register)['images']:
                    if image['id'] == asset_id:
                        return dict(link=image.get('sourceLink'))
            cursor = page.get('nextCursor')
            if not cursor or cursor in seen:
                break
            seen.add(cursor)
            params['cursor'] = cursor
        raise ValueError('未找到原始图片链接，请重新同步这段历史后重试')
    if op in ('file_stat', 'file_chunk'):
        from documents import dispatch as read_document
        return read_document(req)
    if op in ('reset_cards', 'reset_card_use'):
        # Disposable proxy to the existing daemon: no owner restart, no thread changes.
        params = {}
        if op == 'reset_card_use':
            if req.get('confirmed') != 'true':
                raise ValueError('使用重置卡需要确认')
            credit = req.get('creditID')
            if not isinstance(credit, str) or not credit.strip() or len(credit) > 512:
                raise ValueError('Invalid reset credit ID')
            params = dict(creditId=credit, idempotencyKey=str(uuid.UUID(req['requestID'])))
        from runtime import RPCConnection
        connection = RPCConnection(['codex', 'app-server', 'proxy'], lambda _: None, websocket=True)
        try:
            if op == 'reset_card_use':
                return connection.request('account/rateLimitResetCredit/consume', params)
            result = connection.request('account/rateLimits/read', {})
            buckets = result.get('rateLimitsByLimitId') or {'codex': result.get('rateLimits') or {}}
            windows = []
            for key, bucket in buckets.items():
                for kind in ('primary', 'secondary'):
                    window = bucket.get(kind)
                    if window:
                        windows.append(dict(id=key + ':' + kind, name=bucket.get('limitName') or key,
                                            usedPercent=window.get('usedPercent'),
                                            minutes=window.get('windowDurationMins'), resetsAt=window.get('resetsAt')))
            return dict(credits=result.get('rateLimitResetCredits'), windows=windows)
        finally:
            connection.close()
    if op == 'manage_thread':
        from runtime import RPCConnection
        thread = thread_id(req['thread'])
        action = req.get('action')
        if action not in ('rename', 'archive'):
            raise ValueError('Unsupported conversation action')
        # A short-lived proxy attaches to the existing daemon; never starts an owner.
        connection = RPCConnection(['codex', 'app-server', 'proxy'], lambda _: None, websocket=True)
        try:
            if action == 'rename':
                name = str(req.get('name', '')).strip()
                if not name or len(name) > 200:
                    raise ValueError('Invalid conversation name')
                connection.request('thread/name/set', dict(threadId=thread, name=name))
            else:
                metadata = connection.request('thread/read', dict(threadId=thread))['thread']
                if metadata.get('status', {}).get('type') == 'active':
                    raise ValueError('请等当前任务完成后再归档')
                connection.request('thread/archive', dict(threadId=thread))
            return dict(note='已保存')
        finally:
            connection.close()
    if op == 'permission_set':
        from runtime import RPCConnection, Session
        connection = RPCConnection(['codex', 'app-server', 'proxy'], lambda _: None, websocket=True)
        try:
            options = Session().options(dict(permission=req['permission']))
            if not options: raise ValueError('请选择访问权限')
            settings_ack(connection.request('thread/settings/update', dict(threadId=thread_id(req['thread']), **options)))
            return dict(permission=req['permission'])
        finally: connection.close()
    if op == 'permission':
        from runtime import request
        known = request(dict(op='permission_read', thread=thread_id(req['thread'])))
        if known.get('known'): return dict(permission=known['permission'])
        return current_permission(thread_id(req['thread']))
    if op == 'thread_activity':
        from runtime import RPCConnection
        connection = RPCConnection(['codex', 'app-server', 'proxy'], lambda _: None, websocket=True)
        try:
            # Listing every persisted transcript is expensive. Loaded IDs and
            # metadata are in-memory; never fetch turns or resume a thread here.
            loaded, cursor, visited = set(), None, set()
            while True:
                params = dict(limit=100)
                if cursor:
                    params['cursor'] = cursor
                page = connection.request('thread/loaded/list', params)
                loaded.update(page.get('data', []))
                cursor = page.get('nextCursor')
                if not cursor:
                    break
                if cursor in visited:
                    raise ValueError('Repeated activity cursor')
                visited.add(cursor)
            known = {thread_id(t) for t in req.get('threads', '').split(',') if t}
            states = {tid: False for tid in known - loaded}
            for tid in loaded:
                metadata = connection.request('thread/read', dict(threadId=tid, includeTurns=False))['thread']
                status = metadata.get('status', {}).get('type')
                if status and status != 'notLoaded':
                    states[tid] = status == 'active'
            return dict(states=states, nextCursor=None)
        finally:
            connection.close()
    if op == 'model_settings':
        return update_model_settings(req)
    if op in ('queue_list', 'queue_manage', 'steer', 'resume_thread', 'goal_get', 'goal_set', 'goal_clear', 'compact', 'models', 'usage', 'history_v2', 'new_thread', 'turn', 'interrupt', 'answer', 'image', 'image_file', 'upload_prepare', 'upload_chunk'):
        from runtime import request
        try:
            result = request(req)
        except ValueError as error:
            if op != 'image' or 'File name too long' not in str(error):
                raise
            return recover_inline_image(req)
        if op == 'history_v2':
            enrich_message_phases(result, req)
            # Older adapters may already include a public turn error. Reuse
            # that payload without additional history reads on every poll.
            if not req.get('cursor') and not result.get('networkStatusVersion'):
                from presentation import network_issue
                for item in reversed(result.get('items', [])):
                    if item.get('kind') != 'error':
                        continue
                    error = item.get('text', '')
                    try: error = json.loads(error)
                    except (ValueError, TypeError): pass
                    result['networkStatus'] = network_issue(error, item.get('turnID', ''))
                    break
            # Old adapters expose savedPath and encoded result as two pictures.
            # Keep the first real file reference until the adapter next starts.
            for item in result.get('items', []):
                if item.get('kind') in ('imageGeneration', 'imageView') and len(item.get('images', [])) > 1:
                    item['images'] = item['images'][:1]
            entries = None
            # Hot compatibility repair for the already-running adapter. Do not
            # restart its subscriptions or the shared Codex daemon.
            if (not req.get('cursor') and result.get('items') and result.get('mode') == 'shared'
                    and not str(result.get('nextCursor', '')).startswith('fallback:')
                    and not result.get('historyOrderVersion')):
                canonical = rpc('thread/items/list', dict(threadId=thread_id(req['thread']), limit=200, sortDirection='desc'))
                entries = list(reversed(canonical.get('data', [])))
                by_id = {item['id']: item for item in result['items']}
                ordered = [by_id[e['item']['id']] for e in entries if e['item']['id'] in by_id]
                known = {e['item']['id'] for e in entries}
                watermark = max((e.get('startedAtMs') or e['item'].get('startedAtMs') or 0 for e in entries), default=0)
                ordered += sorted((item for item in result['items'] if item['id'] not in known and
                                   (item.get('startedAtMs') or 0) > watermark),
                                  key=lambda item: item['startedAtMs'])
                result['items'] = ordered
                result['historyOrderVersion'] = 1
            media_cache_file = Path.home() / '.cache/codex-pocket/media-links' / (thread_id(req['thread']) + '.json')
            try:
                media_cache = json.loads(media_cache_file.read_text())
            except (OSError, ValueError):
                media_cache = {}
            for item in result.get('items', []):
                for image in item.get('images', []):
                    if not image.get('sourceLinkResolved') and image['id'] in media_cache:
                        image.update(sourceLink=media_cache[image['id']], sourceLinkResolved=True)
            missing = {item['id']: item for item in result.get('items', [])
                       if item.get('id') and item.get('images') and ((item.get('role') == 'assistant' and not item.get('bodyBlocks')) or any(not image.get('sourceLinkResolved') for image in item['images']))}
            if missing:
                from presentation import inline_image_blocks, present
                # Older live runtimes already registered the SSH image assets.
                # Recover only the original placement; never replace their asset IDs.
                try:
                    if entries is None:
                        if str(req.get('cursor', '')).startswith('fallback:'):
                            full = rpc('thread/read', dict(threadId=thread_id(req['thread']), includeTurns=True))['thread']
                            entries = [dict(item=item) for turn in full.get('turns', []) for item in turn.get('items', [])]
                        else:
                            params = dict(threadId=thread_id(req['thread']), limit=200, sortDirection='desc')
                            if req.get('cursor'):
                                params['cursor'] = req['cursor']
                            entries = rpc('thread/items/list', params).get('data', [])
                    for entry in entries:
                        raw = entry['item']
                        rendered = missing.get(raw.get('id'))
                        if rendered is not None:
                            blocks = inline_image_blocks(raw.get('text', ''), rendered['images'])
                            if blocks and not rendered.get('bodyBlocks'):
                                rendered['bodyBlocks'] = blocks
                            if not raw.get('type'):
                                continue
                            def asset(source):
                                if not source.startswith(('data:', 'https:', 'http:')):
                                    path = Path(source).expanduser()
                                    if not path.is_absolute():
                                        metadata = rpc('thread/read', dict(threadId=thread_id(req['thread'])))['thread']
                                        path = Path(metadata.get('cwd', str(Path.home()))) / path
                                    source = str(path.resolve())
                                ident = hashlib.sha256((req['thread'] + '\0' + source).encode()).hexdigest()
                                return dict(id=ident, source=ident, local=True)
                            repaired = present(raw, entry.get('turnId', ''), asset)
                            by_asset = {i['id']: i for i in repaired['images']}
                            for image in rendered['images']:
                                info = by_asset.get(image['id'])
                                if info:
                                    image.update(sourceLink=info.get('sourceLink'), sourceLinkResolved=True)
                            if raw.get('type') == 'agentMessage' and isinstance(raw.get('text'), str):
                                rendered.update(text=repaired['text'], bodyBlocks=repaired.get('bodyBlocks'), images=repaired['images'])
                    for item in result.get('items', []):
                        for image in item.get('images', []):
                            if image.get('sourceLinkResolved'):
                                media_cache[image['id']] = image.get('sourceLink')
                    try:
                        media_cache_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                        temporary = media_cache_file.with_suffix('.' + uuid.uuid4().hex + '.tmp')
                        temporary.write_text(json.dumps(media_cache, ensure_ascii=False))
                        temporary.chmod(0o600)
                        temporary.replace(media_cache_file)
                    except OSError:
                        pass  # A metadata cache failure must not hide the conversation.
                except (ValueError, KeyError):
                    # Keep existing content readable during a transient read error.
                    pass
            # Also filter records retained by an older running adapter.
            result['approvals'] = [a for a in result.get('approvals', []) if a.get('method') != 'item/tool/call']
        return result
    if op == 'status':
        version = run(['codex', '--version']).strip()
        help_text = subprocess.run(['codex', 'queue', '--help'], capture_output=True,
                                   text=True, timeout=10)
        return dict(version=version, queue=help_text.returncode == 0 and '--thread' in help_text.stdout,
                    panes=panes())
    if op == 'panes':
        return dict(panes=panes())
    if op == 'screen':
        pane = req.get('pane')
        require_pane(pane)
        return dict(text=tmux('capture-pane', '-p', '-J', '-t', pane, '-S', '-200'))
    if op == 'threads':
        params = dict(limit=100 if req.get('cursor') else 20, sortKey='updated_at', sourceKinds=[])
        if req.get('cursor'):
            params['cursor'] = str(req['cursor'])
        result = rpc('thread/list', params)
        values, cursor = page_values(result, 'thread/list')
        return dict(threads=[dict(id=t['id'], title=t.get('name') or t.get('preview') or t['id'],
                                  cwd=t.get('cwd', ''), updatedAt=t.get('updatedAt', 0))
                             for t in values], nextCursor=cursor, projectNames=project_names())
    if op == 'history':
        ident = thread_id(req['thread'])
        try:
            # 0.167 paginated history: read recent items across all turns.
            result = rpc('thread/items/list', dict(threadId=ident, limit=300, sortDirection='desc'))
            items = [entry['item'] for entry in result.get('data', [])]
            return dict(messages=history_messages({'turns': [{'items': list(reversed(items))}]}))
        except ValueError as exc:
            # Older servers may not implement pagination. Other failures stay visible.
            if not any(marker in str(exc).lower() for marker in ('method not found', '-32601', 'unknown method')):
                raise
            result = rpc('thread/read', dict(threadId=ident, includeTurns=True))
            return dict(messages=history_messages(result.get('thread', {})))
    if op == 'queue':
        # Intentionally do not --resume: never start another owner of a running thread.
        text = message_text(req.get('text'))
        output = run(['codex', 'queue', '--thread', thread_id(req['thread']), '--message', text], timeout=25)
        return dict(note=output.strip() or 'Message queued. A stopped thread must be resumed separately.')
    if op in ('send', 'key'):
        pane = req.get('pane')
        require_pane(pane, writing=True)
        if op == 'key':
            key = req.get('key')
            if key not in ('Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'C-c'):
                raise ValueError('Unsupported key')
            tmux('send-keys', '-t', pane, key)
        else:
            text = message_text(req.get('text'))
            # Bracketed paste keeps multiline prompts and key names literal.
            tmux('send-keys', '-t', pane, '-H', '1b', '5b', '32', '30', '30', '7e')
            for offset in range(0, len(text), 2000):
                tmux('send-keys', '-t', pane, '-l', '--', text[offset:offset + 2000])
            tmux('send-keys', '-t', pane, '-H', '1b', '5b', '32', '30', '31', '7e')
            tmux('send-keys', '-t', pane, 'Enter')
        return dict(note='Sent to terminal')
    raise ValueError('Unknown operation')


def handle(req):
    if not isinstance(req, dict):
        raise ValueError('Expected JSON object')
    version = req.get('protocolVersion')
    if version is not None and not (version == '1' or (type(version) is int and version == 1)):
        raise ProtocolCompatibilityError('Pocket protocol version')
    if req.get('op') not in ('permission_set', 'queue_promote', 'queue_update', 'queue_delete', 'manage_thread', 'section_create', 'queue_manage', 'send', 'key', 'queue', 'steer', 'turn', 'new_thread', 'answer', 'interrupt', 'goal_set', 'goal_clear', 'compact', 'model_settings'):
        return dispatch(req)
    # Record before sending: interrupted requests are never silently replayed.
    if not req.get('requestID'):
        raise ValueError('客户端缺少操作标识，请更新 App 后重试')
    request_id = str(uuid.UUID(req['requestID']))
    digest = hashlib.sha256(json.dumps(req, sort_keys=True).encode()).hexdigest()
    state = Path.home() / '.local/state/codex-pocket'
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(state, 0o700)
    # Keep operations ordered within each chat. A slow Codex acknowledgement
    # must not block a write to another chat using the same SSH account.
    target = str(req.get('thread') or req.get('pane') or 'global').lower()
    scope = hashlib.sha256(target.encode()).hexdigest()
    with (state / ('operations-' + scope + '.lock')).open('a') as operations:
        fcntl.flock(operations, fcntl.LOCK_EX)
        log = state / (request_id + '.json')
        with (state / 'requests.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if log.exists():
                old = json.loads(log.read_text())
                if old['digest'] != digest:
                    raise ValueError('Request ID reused for different input')
                if old.get('done'):
                    return old['result']
                raise ValueError('Previous send may have completed. Check the conversation before sending again.')
            record = dict(digest=digest, done=False)
            log.write_text(json.dumps(record))
        result = dispatch(req)
        record.update(done=True, result=result)
        temporary = log.with_suffix('.tmp')
        temporary.write_text(json.dumps(record))
        temporary.replace(log)
        return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('request', nargs='?')
    parser.add_argument('--adopt', metavar='%PANE')
    args = parser.parse_args()
    if args.adopt:
        entry = require_pane(args.adopt)
        if not foreground_codex(entry['pid']):
            raise ValueError('Codex must be running in the foreground of this pane')
        tmux('set-option', '-p', '-t', args.adopt, '@codex_pocket', '1')
        print('Enabled mobile input for ' + args.adopt)
        return
    try:
        if not args.request or len(args.request) > MAX_REQUEST:
            raise ValueError('Invalid request size')
        req = json.loads(base64.b64decode(args.request, validate=True))
        if req.get('op') == 'stream':
            from streaming import serve_stream
            serve_stream(req)
            return
        result = success(handle(req))
    except Exception as e:
        result = failure(e)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
