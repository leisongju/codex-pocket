"""Stable Pocket wire contract. Upstream Codex values are validated at the boundary.

Additive fields are allowed. Unknown/missing required shapes must fail explicitly,
never become empty snapshots or inferred mutation parameters.
"""
VERSION = 1


class ProtocolCompatibilityError(ValueError):
    def __init__(self, operation, message=None):
        super().__init__(message or ('Codex 接口格式已变化，需更新服务器适配程序（' + operation + '）'))


def queue_card(entry, uncertain=False):
    if (not isinstance(entry, dict) or not isinstance(entry.get('id'), str) or not entry['id']
            or not isinstance(entry.get('input'), list)):
        raise ProtocolCompatibilityError('thread/queue/list')
    for part in entry['input']:
        if (not isinstance(part, dict) or not isinstance(part.get('type'), str)
                or (part['type'] == 'text' and not isinstance(part.get('text'), str))):
            raise ProtocolCompatibilityError('thread/queue/list')
    return dict(id=entry['id'], text='\n'.join(i['text'] for i in entry['input'] if i['type'] == 'text'),
                attachmentCount=sum(i['type'] != 'text' for i in entry['input']), uncertain=uncertain)


def queue_page(page):
    if not isinstance(page, dict) or not isinstance(page.get('data'), list):
        raise ProtocolCompatibilityError('thread/queue/list')
    cursor = page.get('nextCursor')
    if cursor is not None and (not isinstance(cursor, str) or not cursor):
        raise ProtocolCompatibilityError('thread/queue/list cursor')
    seen = set()
    for entry in page['data']:
        queue_card(entry)
        if entry['id'] in seen:
            raise ProtocolCompatibilityError('thread/queue/list duplicate ID')
        seen.add(entry['id'])
    return page['data'], cursor


def success(data):
    return dict(protocolVersion=VERSION, ok=True, data=data)


def failure(error):
    incompatible = isinstance(error, ProtocolCompatibilityError) or getattr(error, 'code', None) == -32601
    message = ('当前 Codex 不支持这个接口，需更新服务器适配程序' if getattr(error, 'code', None) == -32601 else str(error)[:3000])
    return dict(protocolVersion=VERSION, ok=False, error=message,
                errorCode='protocol_incompatible' if incompatible else 'operation_failed')


def object_value(value, operation):
    if not isinstance(value, dict): raise ProtocolCompatibilityError(operation)
    return value


def page_values(page, operation):
    page = object_value(page, operation)
    if not isinstance(page.get('data'), list): raise ProtocolCompatibilityError(operation)
    cursor = page.get('nextCursor')
    if cursor is not None and (not isinstance(cursor, str) or not cursor): raise ProtocolCompatibilityError(operation)
    return page['data'], cursor


def model_value(value):
    value = object_value(value, 'model/list')
    if any(not isinstance(value.get(k), str) or not value[k] for k in ('id', 'model', 'defaultReasoningEffort')):
        raise ProtocolCompatibilityError('model/list')
    efforts = value.get('supportedReasoningEfforts')
    tiers = value.get('serviceTiers', [])
    if tiers is None: tiers = []
    if 'hidden' in value and type(value['hidden']) is not bool: raise ProtocolCompatibilityError('model/list hidden')
    if not isinstance(efforts, list) or not isinstance(tiers, list): raise ProtocolCompatibilityError('model/list')
    def options(entries, key):
        output = []
        for entry in entries:
            if not isinstance(entry, dict) or not isinstance(entry.get(key), str) or not entry[key]: raise ProtocolCompatibilityError('model/list ' + key)
            output.append(dict(entry, description=entry.get('description') or '', **({'name': entry.get('name') or entry[key]} if key == 'id' else {})))
        return output
    # Presentation-only labels may fall back; never invent model IDs or efforts.
    return dict(value, displayName=value.get('displayName') or value['model'], description=value.get('description') or '',
                supportedReasoningEfforts=options(efforts, 'reasoningEffort'), serviceTiers=options(tiers, 'id'))


def history_values(page):
    values, cursor = page_values(page, 'thread/items/list')
    seen = set()
    for entry in values:
        item = object_value(object_value(entry, 'thread/items/list').get('item'), 'thread/items/list item')
        if any(not isinstance(item.get(k), str) or not item[k] for k in ('id', 'type')): raise ProtocolCompatibilityError('thread/items/list item')
        if item['id'] in seen: raise ProtocolCompatibilityError('thread/items/list duplicate ID')
        seen.add(item['id'])
        if item['type'] == 'agentMessage' and not isinstance(item.get('text'), str): raise ProtocolCompatibilityError('agentMessage text')
        if item['type'] == 'userMessage' and not isinstance(item.get('content'), list): raise ProtocolCompatibilityError('userMessage content')
    return values, cursor


def goal_value(result, allow_absent=True):
    result = object_value(result, 'thread/goal')
    # Older documented goal/get accepts an empty object for no goal.
    if not result and allow_absent: return dict(goal=None)
    if 'goal' not in result: raise ProtocolCompatibilityError('thread/goal')
    goal = result['goal']
    if goal is None and allow_absent: return dict(goal=None)
    goal = object_value(goal, 'thread/goal')
    if any(not isinstance(goal.get(k), str) or not goal[k] for k in ('objective', 'status')): raise ProtocolCompatibilityError('thread/goal')
    for key in ('tokensUsed', 'timeUsedSeconds'):
        if type(goal.get(key)) is not int or goal[key] < 0: raise ProtocolCompatibilityError('thread/goal ' + key)
    return dict(goal=goal)


def settings_ack(result):
    result = object_value(result, 'thread/settings/update')
    # The documented response is an empty object. Never treat an explicit
    # rejection in a future response as success.
    if result.get('success') is False or result.get('applied') is False or result.get('error'):
        raise ProtocolCompatibilityError('thread/settings/update rejected')
    if 'status' in result and result['status'] not in ('applied', 'updated', 'success'):
        raise ProtocolCompatibilityError('thread/settings/update status')
    return result


def permission_value(policy):
    policy = object_value(policy, 'permissions')
    sandbox = policy.get('sandboxPolicy', policy.get('sandbox_policy'))
    approval = policy.get('approvalPolicy', policy.get('approval_policy'))
    if sandbox is None: return None
    sandbox = object_value(sandbox, 'sandboxPolicy').get('type')
    if sandbox in ('danger-full-access', 'dangerFullAccess') and approval == 'never': return 'full'
    if sandbox in ('read-only', 'readOnly'): return 'readOnly'
    if sandbox in ('workspace-write', 'workspaceWrite') and approval == 'on-request': return 'ask'
    return None  # Custom policies must never be labelled as a broader preset.
