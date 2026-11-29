"""Short-lived connections to the existing daemon. Never restarts its owner."""
import json
import uuid
from pathlib import Path
from runtime import RPCError, request
from protocol import queue_page


def ident(value):
    return str(uuid.UUID(value))


def dispatch(req):
    from runtime import RPCConnection
    op = req['op']
    connection = RPCConnection(['codex', 'app-server', 'proxy'], lambda _: None, websocket=True)
    try:
        rpc = connection.request
        if op == 'sections':
            return rpc('thread/section/list', dict(limit=100))
        if op == 'manage_thread':
            thread = ident(req['thread'])
            action = req.get('action')
            if action == 'rename':
                name = str(req.get('name', '')).strip()
                if not name or len(name) > 200:
                    raise ValueError('对话名称需要 1–200 个字符')
                rpc('thread/name/set', dict(threadId=thread, name=name))
            elif action in ('archive', 'delete', 'fork'):
                metadata = rpc('thread/read', dict(threadId=thread))['thread']
                if metadata.get('status', {}).get('type') == 'active':
                    raise ValueError('请等当前任务完成后再操作')
                if action == 'delete' and req.get('confirmed') != 'true':
                    raise ValueError('删除需要明确确认')
                result = rpc('thread/' + action, dict(threadId=thread, **({'excludeTurns': True} if action == 'fork' else {})))
                if action == 'fork':
                    t = result['thread']
                    return dict(note='已创建分支', thread=dict(id=t['id'], title=t.get('name') or '分支对话', cwd=t.get('cwd', '')))
            elif action == 'move':
                section = req.get('section') or None
                rpc('thread/section/move', dict(threadId=thread, sectionId=section))
            else:
                raise ValueError('Unsupported conversation action')
            return dict(note='已保存')
        if op == 'section_create':
            name = str(req.get('name', '')).strip()
            if not name or len(name) > 80:
                raise ValueError('分区名称需要 1–80 个字符')
            return rpc('thread/section/create', dict(name=name))
        if op.startswith('queue_'):
            thread = ident(req['thread'])
            if op == 'queue_list':
                entries, cursor, seen = [], None, set()
                while True:
                    params = dict(threadId=thread, limit=100)
                    if cursor: params['cursor'] = cursor
                    page = rpc('thread/queue/list', params)
                    values, cursor = queue_page(page)
                    entries.extend(values)
                    if not cursor: break
                    if cursor in seen: raise ValueError('Repeated queue cursor')
                    seen.add(cursor)
                result = dict(data=entries, nextCursor=None)
                held = []
                folder = Path.home() / '.local/state/codex-pocket/held-queue'
                for f in folder.glob('*.json'):
                    value = json.loads(f.read_text())
                    if value.get('thread') == thread:
                        if any(q['id'] == value['submission']['id'] for q in result['data']):
                            continue
                        # An accepted steer may have outlived the SSH response.
                        history = rpc('thread/items/list', dict(threadId=thread, limit=100, sortDirection='desc'))
                        if any(e.get('item', {}).get('clientId') == value['submission']['clientUserMessageId'] for e in history.get('data', [])):
                            f.unlink(missing_ok=True)
                            continue
                        held.append(dict(id=f.stem, input=value['submission']['input'], state=value['state']))
                result['held'] = held
                from runtime import Session, STATE
                result['messages'] = [Session.queue_card(e) for e in result['data']]
                result['messages'] += [Session.queue_card(dict(e, id='held:' + e['id']), uncertain=True) for e in held]
                recovery = STATE / 'queue-recovery' / thread
                for path in sorted(recovery.glob('*.json')):
                    entry = json.loads(path.read_text())
                    if not any(e['id'] == entry['id'] for e in result['data']):
                        result['messages'].append(Session.queue_card(entry, uncertain=True))
                return result
            submission = str(req['submission'])
            if len(submission) > 200:
                raise ValueError('Invalid queued submission')
            if op == 'queue_delete':
                result = rpc('thread/queue/delete', dict(threadId=thread, queuedSubmissionId=submission))
                if result.get('deleted'):
                    for f in (Path.home() / '.local/state/codex-pocket/held-queue').glob('*.json'):
                        value = json.loads(f.read_text())
                        if value.get('thread') == thread and value['submission']['id'] == submission:
                            f.unlink(missing_ok=True)
                return result
            queue = rpc('thread/queue/list', dict(threadId=thread, limit=100))['data']
            item = next((q for q in queue if q['id'] == submission), None)
            if not item:
                raise ValueError('这条消息已不在队列中，请刷新确认')
            if op == 'queue_update':
                text = str(req.get('text', ''))
                if not text.strip() or len(text.encode()) > 32000:
                    raise ValueError('消息为空或过长')
                inputs = [dict(type='text', text=text)] + [v for v in item['input'] if v.get('type') != 'text']
                return rpc('thread/queue/update', dict(threadId=thread, queuedSubmissionId=submission, input=inputs))
            if op == 'queue_promote':
                expected = ident(req['expectedTurnID'])
                # The daemon has no queue-to-steer transaction. Claim this exact
                # submission first. A false delete means it was already consumed.
                folder = Path.home() / '.local/state/codex-pocket/held-queue'
                folder.mkdir(parents=True, exist_ok=True, mode=0o700)
                backup = folder / (ident(req['requestID']) + '.json')
                backup.write_text(json.dumps(dict(thread=thread, submission=item, state='prepared')))
                backup.chmod(0o600)
                removed = rpc('thread/queue/delete', dict(threadId=thread, queuedSubmissionId=submission))
                if not removed.get('deleted'):
                    backup.unlink(missing_ok=True)
                    raise ValueError('队列已更新，请刷新确认；没有重复引导')
                try:
                    result = rpc('turn/steer', dict(threadId=thread, expectedTurnId=expected,
                                 input=item['input'], clientUserMessageId=item['clientUserMessageId']))
                except Exception as error:
                    # Never automatically replay after an uncertain write. The
                    # original message remains visible as a held server record.
                    backup.write_text(json.dumps(dict(thread=thread, submission=item, state='uncertain')))
                    return dict(uncertain=True, held=dict(id=backup.stem, input=item['input']),
                                note='引导结果待确认。原消息已备份，请刷新历史核对，勿重复发送。')
                backup.unlink(missing_ok=True)
                return dict(note='已引导当前任务', turnID=result.get('turnId'))
            raise ValueError('Unsupported queue action')
        if op == 'watch':
            values = rpc('thread/list', dict(limit=100, useStateDbOnly=True, sourceKinds=[], sortKey='updated_at')).get('data', [])
            watched = set(json.loads(req.get('threads', '[]')))
            result = []
            for t in values:
                busy = t.get('status', {}).get('type') == 'active'
                events = []
                if busy:
                    h = request(dict(op='history_v2', thread=t['id']))
                    for a in h.get('approvals', []):
                        kind = 'question' if a.get('method') == 'item/tool/requestUserInput' else 'approval'
                        events.append(dict(id=str(a['id']), kind=kind))
                    items = h.get('items', [])
                    replies = '\n'.join(x.get('text', '') for x in items if x.get('role') == 'user')
                    for item in items:
                        if item.get('questions') and item['id'] not in replies:
                            events.append(dict(id=item['id'], kind='question'))
                if busy or t['id'] in watched:
                    result.append(dict(id=t['id'], title=t.get('name') or t.get('preview') or '会话', busy=busy, events=events))
            return dict(threads=result)
        raise ValueError('Unsupported mobile control')
    finally:
        connection.close()
