"""Display policy derived from public Codex TUI item types; never changes stored history."""
import base64
import hashlib
import json
import re

# Skip literal Markdown examples while scanning the visible assistant prose.
MARKDOWN_TOKEN = re.compile(
    r'(?P<fence>^[ ]{0,3}(?P<marker>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ ]{0,3}(?P=marker)[ \t]*(?=\n|$)|\Z))'
    r'|(?P<code>(?P<ticks>`+)[^`]*?(?P=ticks))'
    r'|(?<!\\)(?P<embed>!)?\[(?P<label>[^\[\]\n]*)\]\(\s*(?:<(?P<angle>[^>\n]+)>|'
    r'(?P<url>(?:[^()\s]|\([^()\n]*\))+))(?:\s+"[^"\n]*")?\s*\)', re.MULTILINE)
RASTER = re.compile(r'\.(?:png|jpe?g|gif|webp)(?:[?#].*)?$', re.I)
DOCUMENT = re.compile(r'\.(?:pdf|md|json|txt|csv|py|html?|zip)(?:[?#].*)?$', re.I)


def image_links(text):
    if '](' not in text:
        return
    for match in MARKDOWN_TOKEN.finditer(text):
        url = match['angle'] or match['url']
        if url and (RASTER.search(url) or (match['embed'] and not DOCUMENT.search(url)
                                          and url not in ('.', '..', '...'))):
            yield match


def inline_image_source(source):
    """Normalize encoded image results without mistaking ordinary paths for data."""
    if not isinstance(source, str) or not source.startswith(('iVBOR', '/9j/', 'R0lGOD', 'UklGR')):
        return source
    try:
        data = base64.b64decode(source[:32], validate=True)
    except ValueError:
        return source
    mime = ('image/png' if data.startswith(b'\x89PNG\r\n\x1a\n') else
            'image/jpeg' if data.startswith(b'\xff\xd8\xff') else
            'image/gif' if data.startswith((b'GIF87a', b'GIF89a')) else
            'image/webp' if data.startswith(b'RIFF') and data[8:12] == b'WEBP' else None)
    return 'data:' + mime + ';base64,' + source if mime else source


def inline_image_blocks(text, images):
    """Preserve Markdown image locations while retaining native image loading."""
    matches = list(image_links(text))
    if not matches or len(matches) != len(images):
        return None
    blocks, start = [], 0
    for match, image in zip(matches, images):
        if text[start:match.start()].strip():
            blocks.append(dict(text=text[start:match.start()]))
        blocks.append(dict(imageID=image['id']))
        start = match.end()
    if text[start:].strip():
        blocks.append(dict(text=text[start:]))
    return blocks


def compact(value, limit=12000):
    if isinstance(value, str):
        return value[:limit]
    return json.dumps(value, ensure_ascii=False, indent=2)[:limit]


def network_issue(error, turn_id='', retrying=False, attempt=None):
    """Only inference transport/service errors, never ordinary tool failures."""
    if not error:
        return None
    value = error if isinstance(error, dict) else {'message': str(error)}
    message = str(value.get('message') or '')
    details = str(value.get('additionalDetails') or '')
    info = value.get('codexErrorInfo') or ''
    codes = set(info) if isinstance(info, dict) else {str(info)}
    known = {'httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected',
             'responseTooManyFailedAttempts', 'serverOverloaded'}
    transport = ('stream disconnected', 'network error', 'transport error', 'connection reset',
                 'connection refused', 'connection timed out', 'error sending request',
                 'error decoding response body', 'dns error', 'unable to connect', 'failed to connect')
    if not codes.intersection(known) and not any(t in (message + ' ' + details).lower() for t in transport):
        return None
    text = message + (('\n' + details) if details and details not in message else '')
    return dict(turnID=turn_id, message=text[:3000], retrying=bool(retrying), attempt=attempt)


def present(item, turn_id='', register_asset=None):
    kind = item.get('type', 'unknown')
    ident = str(item['id']) if 'id' in item else hashlib.sha256(compact(item).encode()).hexdigest()[:20]
    result = dict(id=ident, kind=kind, turnID=turn_id, role='activity', title='', text='',
                  detail='', images=[], importance='collapsed', status=item.get('status', 'completed'), phase=item.get('phase'),
                  startedAtMs=item.get('startedAtMs'), completedAtMs=item.get('completedAtMs'))

    def image(source):
        if not isinstance(source, str) or not source:
            return
        if source.startswith(('https://', 'http://')) or (source.startswith('data:image/') and not register_asset):
            ref = dict(id=hashlib.sha256(source.encode()).hexdigest(), source=source, local=False)
        elif register_asset:
            ref = register_asset(source)
        else:
            return
        ref['sourceLink'] = source if not source.startswith('data:') else None
        ref['sourceLinkResolved'] = True
        result['images'].append(ref)

    if kind == 'userMessage':
        result.update(role='user', title='你', importance='visible')
        parts = []
        for content in item.get('content', []):
            if content.get('type') == 'text':
                parts.append(content.get('text', ''))
            elif content.get('type') == 'image':
                image(content.get('url'))
            elif content.get('type') == 'localImage':
                image(content.get('path'))
        result['text'] = '\n'.join(parts)
    elif kind == 'agentMessage':
        result.update(role='assistant', title='Codex', text=item.get('text', ''), importance='visible')
        if item.get('questions'):
            result['questions'] = item['questions']

    elif kind == 'reasoning':
        # Only summaries that Codex exposes. Do not attempt to recover hidden reasoning.
        result.update(title='思考摘要', text='\n'.join(item.get('summary', [])))
    elif kind == 'plan':
        result.update(title='计划', text=item.get('text', ''), importance='visible')
    elif kind == 'commandExecution':
        result.update(title=item.get('command', '执行命令'), text=item.get('aggregatedOutput') or '',
                      detail=compact({k: item[k] for k in ('cwd', 'exitCode', 'durationMs') if k in item}))
        if item.get('exitCode') not in (None, 0) or item.get('status') in ('failed', 'declined'):
            result.update(importance='attention', title='命令执行失败 · ' + result['title'])
    elif kind == 'fileChange':
        changes = item.get('changes', [])
        result.update(title=f'修改了 {len(changes)} 个文件', text=compact(changes), importance='visible')
    elif kind in ('mcpToolCall', 'dynamicToolCall'):
        result.update(title=str(item.get('tool', item.get('toolName', '工具调用'))),
                      text=compact(item.get('result', item.get('contentItems', ''))))
        if item.get('error') or item.get('success') is False or item.get('status') == 'failed':
            result.update(importance='attention', detail=compact(item.get('error', '工具执行失败')))
        def find_images(value):
            if isinstance(value, dict):
                if value.get('type') == 'image' and value.get('data'):
                    image('data:' + value.get('mimeType', 'image/png') + ';base64,' + value['data'])
                elif value.get('type') in ('input_image', 'image') and isinstance(value.get('image_url') or value.get('imageUrl'), str):
                    image(value.get('image_url') or value['imageUrl'])
                for child in value.values():
                    find_images(child)
            elif isinstance(value, list):
                for child in value:
                    find_images(child)
        find_images(item.get('result') or item.get('contentItems', []))
        if result['images']:
            result['importance'] = 'visible'
    elif kind in ('imageGeneration', 'imageView'):
        result.update(title='图片', importance='visible')
        # These are alternative representations of ONE image, not attachments.
        source = next((item[k] for k in ('savedPath', 'path', 'imagePath', 'url', 'result')
                       if isinstance(item.get(k), str) and item[k]), None)
        image(inline_image_source(source))
    elif kind in ('error', 'warning'):
        result.update(title='需要注意', text=compact(item.get('message', item)), importance='attention')
    elif kind == 'webSearch':
        result.update(title='搜索了网页', text=compact(item.get('action', item.get('query', ''))))
    elif kind == 'subAgentActivity':
        name = item.get('agentNickname') or item.get('agentName') or str(item.get('agentPath', '')).rsplit('/', 1)[-1].replace('_', ' ') or '子任务'
        name += {'started': ' 开始工作', 'completed': ' 已完成', 'interacted': ' 更新进展'}.get(item.get('kind'), '')
        result.update(title=str(name), text=compact(item), importance='visible')
    elif kind == 'contextCompaction':
        result.update(title='上下文已压缩', text='较早的上下文已由 Codex 整理。完整记录仍可按页查看。')
    else:
        # Unknown item types remain accessible rather than silently disappearing.
        result.update(title=kind, text=compact(item))
    if kind == 'agentMessage':
        text = result['text']
        # A PDF occasionally arrives with Markdown's image prefix.
        if '![' in text:
            text = MARKDOWN_TOKEN.sub(lambda m: m.group()[1:] if m['embed'] and
                                      DOCUMENT.search(m['angle'] or m['url']) else m.group(), text)
        start, visible, blocks = 0, [], []
        for match in image_links(text):
            count = len(result['images'])
            image(match['angle'] or match['url'])
            if len(result['images']) == count:
                continue
            preceding = text[start:match.start()]
            if preceding.strip():
                blocks.append(dict(text=preceding))
            blocks.append(dict(imageID=result['images'][-1]['id']))
            visible.extend((preceding, match['label']))
            start = match.end()
        if text[start:].strip():
            blocks.append(dict(text=text[start:]))
        result.update(text=''.join(visible) + text[start:], bodyBlocks=blocks if visible else None)
    if result['status'] in ('failed', 'declined') or item.get('failure'):
        result['importance'] = 'attention'
    if result['status'] in ('inProgress', 'running'):
        result['importance'] = 'visible'
    return result


def merge_live_entries(entries, live, turn_id):
    """Persisted page order wins; cached earlier items are not a new suffix."""
    known = {e['item']['id'] for e in entries}
    def started(entry):
        return entry.get('startedAtMs') or entry['item'].get('startedAtMs') or 0
    watermark = max((started(e) for e in entries), default=0)
    # A new subscriber can first see a delta from the middle of a running
    # message. That suffix must never overwrite the authoritative full text.
    result = [dict(e, item=dict(e['item'], **({} if live.get(e['item']['id'], {}).get('_partialDelta')
                                            else live.get(e['item']['id'], {})))) for e in entries]
    suffix = [dict(item=v, turnId=turn_id) for key, v in live.items()
              if key not in known and not v.get('_partialDelta') and (not entries or (v.get('startedAtMs') or 0) > watermark)]
    result.extend(sorted(suffix, key=started))
    return result
