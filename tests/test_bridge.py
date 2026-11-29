import base64
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import subprocess
from concurrent.futures import ThreadPoolExecutor
from threading import Event
import tempfile
import sys
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'server'))
spec = importlib.util.spec_from_file_location('bridge', ROOT / 'server/bridge.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class BridgeTests(unittest.TestCase):
    def test_queue_pages_normalize_without_consuming_or_changing_messages(self):
        thread = str(uuid.uuid4())
        with tempfile.TemporaryDirectory() as folder, patch('runtime.RPCConnection') as factory, patch('mobile_controls.Path.home', return_value=Path(folder)), patch('runtime.STATE', Path(folder)):
            factory.return_value.request.side_effect = [dict(data=[dict(id='a', input=[dict(type='text', text='first'), dict(type='image', url='x')])], nextCursor='page2'), dict(data=[dict(id='b', input=[dict(type='text', text='second')])])]
            result = bridge.dispatch(dict(op='queue_list', thread=thread))
            self.assertEqual(result['messages'], [dict(id='a', text='first', attachmentCount=1, uncertain=False), dict(id='b', text='second', attachmentCount=0, uncertain=False)])
            self.assertTrue(all(call.args[0] == 'thread/queue/list' for call in factory.return_value.request.call_args_list))
            factory.return_value.close.assert_called_once()

    def test_rename_idempotent_retry_does_not_send_twice(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(bridge.Path, 'home', return_value=Path(folder)), patch.object(bridge, 'dispatch', return_value=dict(note='saved')) as dispatch:
            req = dict(op='manage_thread', action='rename', thread=str(uuid.uuid4()), name='new', requestID=str(uuid.uuid4()))
            self.assertEqual(bridge.handle(req), bridge.handle(req))
            dispatch.assert_called_once()
        with self.assertRaisesRegex(ValueError, '操作标识'):
            bridge.handle(dict(op='manage_thread'))

    def test_activity_reads_status_without_loading_transcripts(self):
        unloaded = str(uuid.uuid4())
        with patch('runtime.RPCConnection') as factory:
            connection = factory.return_value
            def respond(method, params):
                if method == 'thread/loaded/list':
                    if params.get('cursor'):
                        return dict(data=['finished', 'unknown'], nextCursor=None)
                    return dict(data=['running'], nextCursor='next')
                self.assertEqual(method, 'thread/read')
                self.assertIs(params['includeTurns'], False)
                status = {'running': 'active', 'finished': 'idle', 'unknown': 'notLoaded'}[params['threadId']]
                return dict(thread=dict(status=dict(type=status)))
            connection.request.side_effect = respond
            result = bridge.dispatch(dict(op='thread_activity', threads=unloaded))
        self.assertEqual(result, dict(states={'running': True, 'finished': False, unloaded: False}, nextCursor=None))
        self.assertEqual(connection.request.call_count, 5)
        connection.close.assert_called_once()

    def test_activity_failure_does_not_invent_idle_state(self):
        with patch('runtime.RPCConnection') as factory:
            factory.return_value.request.side_effect = ValueError('disconnected')
            with self.assertRaisesRegex(ValueError, 'disconnected'):
                bridge.dispatch(dict(op='thread_activity'))
        factory.return_value.close.assert_called_once()

    def test_model_selection_updates_shared_settings_and_active_turn_without_sending(self):
        thread, turn = str(uuid.uuid4()), str(uuid.uuid4())
        with patch('runtime.RPCConnection') as factory, patch('runtime.Session.catalog', return_value=[dict(
            model='model', supportedReasoningEfforts=[dict(reasoningEffort='ultra')], serviceTiers=[])]):
            connection = factory.return_value
            connection.request.return_value = dict(status='applied')
            result = bridge.dispatch(dict(op='model_settings', thread=thread, expectedTurnID=turn,
                                          model='model', effort='ultra', tier='default', permission='full'))
        self.assertEqual(result['effort'], 'ultra')
        calls = [(c.args[0], c.args[1]) for c in connection.request.call_args_list]
        self.assertEqual(calls, [
            ('thread/settings/update', dict(threadId=thread, model='model', effort='ultra', serviceTier='default')),
            ('turn/settings/update', dict(threadId=thread, turnId=turn, model='model', effort='ultra', serviceTier='default'))])
        connection.close.assert_called_once()

    def test_model_selection_reports_active_turn_update_failure(self):
        with patch('runtime.RPCConnection') as factory, patch('runtime.Session.catalog', return_value=[dict(
            model='model', supportedReasoningEfforts=[dict(reasoningEffort='high')])]):
            factory.return_value.request.side_effect = [{}, ValueError('unsupported')]
            result = bridge.dispatch(dict(op='model_settings', thread=str(uuid.uuid4()),
                expectedTurnID=str(uuid.uuid4()), model='model', effort='high'))
        self.assertIn('未能更新', result['note'])

    def test_model_selection_does_not_report_success_on_failed_save(self):
        with patch('runtime.RPCConnection') as factory, patch('runtime.Session.catalog', return_value=[dict(model='model')]):
            factory.return_value.request.side_effect = ValueError('save failed')
            with self.assertRaisesRegex(ValueError, 'save failed'):
                bridge.dispatch(dict(op='model_settings', thread=str(uuid.uuid4()), model='model'))

    def test_old_adapter_duplicate_generated_image_is_removed(self):
        item = dict(kind='imageGeneration', images=[dict(id='saved'), dict(id='bad')])
        with patch('runtime.request', return_value=dict(items=[item])):
            result = bridge.dispatch(dict(op='history_v2', thread=str(uuid.uuid4())))
        self.assertEqual(result['items'][0]['images'], [dict(id='saved')])

    def test_old_cached_base64_path_is_recovered_readonly_across_pages(self):
        thread = str(uuid.uuid4())
        raw = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'x' * 300).decode()
        asset = hashlib.sha256((thread + '\0' + str((Path('/tmp') / raw).resolve())).encode()).hexdigest()
        with patch('runtime.request', side_effect=ValueError('File name too long')), patch.object(bridge, 'rpc', side_effect=[
            dict(thread=dict(cwd='/tmp')), dict(data=[], nextCursor='older'),
            dict(data=[dict(item=dict(type='imageGeneration', result=raw))])
        ]) as rpc:
            result = bridge.dispatch(dict(op='image', thread=thread, asset=asset))
        self.assertEqual(result['base64'], raw)
        self.assertTrue(all(c.args[0] in ('thread/read', 'thread/items/list') for c in rpc.call_args_list))

    def test_image_recovery_rejects_unmatched_asset(self):
        with patch.object(bridge, 'rpc', side_effect=[dict(thread=dict(cwd='/tmp')), dict(data=[])]):
            with self.assertRaisesRegex(ValueError, '图片引用已更新'):
                bridge.recover_inline_image(dict(thread=str(uuid.uuid4()), asset='unknown'))

    def test_old_runtime_paginated_images_keep_original_positions(self):
        old = dict(id='answer', role='assistant', text='before caption between caption after',
                   images=[dict(id='one', source='registered-one'), dict(id='two', source='registered-two')])
        raw = dict(data=[dict(item=dict(id='answer', text='before ![caption](a.png) between ![caption](b.png) after'))])
        with patch('runtime.request', return_value=dict(items=[old])), patch.object(bridge, 'rpc', return_value=raw) as rpc:
            result = bridge.dispatch(dict(op='history_v2', thread=str(uuid.uuid4()), cursor='older-page'))
        self.assertEqual(result['items'][0]['bodyBlocks'], [dict(text='before '), dict(imageID='one'),
                         dict(text=' between '), dict(imageID='two'), dict(text=' after')])
        self.assertEqual(rpc.call_args.args[1]['cursor'], 'older-page')
        self.assertEqual(result['items'][0]['images'][0]['source'], 'registered-one')

    def test_reset_cards_reads_real_counts_and_expiration_without_consuming(self):
        cards = dict(availableCount=3, credits=[dict(id='opaque', expiresAt=1900000000)])
        with patch('runtime.RPCConnection') as factory:
            connection = factory.return_value
            connection.request.return_value = dict(rateLimitResetCredits=cards, rateLimits=dict(primary=dict(usedPercent=82, windowDurationMins=10080)))
            result = bridge.dispatch(dict(op='reset_cards'))
            self.assertEqual(result['credits'], cards)
            self.assertEqual(result['windows'][0]['usedPercent'], 82)
            connection.request.assert_called_once_with('account/rateLimits/read', {})
            connection.close.assert_called_once()

    def test_reset_card_requires_confirmation_and_valid_idempotency_key(self):
        with patch('runtime.RPCConnection') as factory:
            for req in [dict(op='reset_card_use'), dict(op='reset_card_use', confirmed='true', creditID=''),
                        dict(op='reset_card_use', confirmed='true', creditID='card', requestID='bad')]:
                with self.assertRaises((ValueError, KeyError)):
                    bridge.dispatch(req)
            factory.assert_not_called()

    def test_reset_card_redemption_is_exactly_one_call_and_closes_on_timeout(self):
        key = str(uuid.uuid4())
        req = dict(op='reset_card_use', confirmed='true', creditID='selected-card', requestID=key)
        with patch('runtime.RPCConnection') as factory:
            connection = factory.return_value
            connection.request.side_effect = TimeoutError('unknown outcome')
            with self.assertRaises(TimeoutError):
                bridge.dispatch(req)
            connection.request.assert_called_once_with('account/rateLimitResetCredit/consume',
                                                       dict(creditId='selected-card', idempotencyKey=key))
            connection.close.assert_called_once()

    def test_running_adapter_order_is_repaired_without_restart(self):
        def item(ident, stamp): return dict(id=ident, startedAtMs=stamp)
        result = dict(mode='shared', approvals=[], items=[item('new', 30), item('old', 10), item('prompt', 20)])
        canonical = dict(data=[dict(item=item('new', 30)), dict(item=item('prompt', 20)), dict(item=item('old', 10))])
        with patch('runtime.request', return_value=result), patch.object(bridge, 'rpc', return_value=canonical):
            repaired = bridge.dispatch(dict(op='history_v2', thread=str(uuid.uuid4())))
        self.assertEqual([i['id'] for i in repaired['items']], ['old', 'prompt', 'new'])

    def test_client_tools_are_not_presented_as_approvals(self):
        approval = dict(method='item/commandExecution/requestApproval', id='approval')
        question = dict(method='item/tool/requestUserInput', id='question')
        with patch('runtime.request', return_value=dict(approvals=[dict(method='item/tool/call'), approval, question])):
            result = bridge.dispatch(dict(op='history_v2', thread=str(uuid.uuid4())))
        self.assertEqual(result['approvals'], [approval, question])

    def test_manage_thread_rename_uses_daemon_and_closes_proxy(self):
        with patch('runtime.RPCConnection') as factory:
            connection = factory.return_value
            thread = str(uuid.uuid4())
            bridge.dispatch(dict(op='manage_thread', thread=thread, action='rename', name='新名称'))
            connection.request.assert_called_once_with('thread/name/set', dict(threadId=thread, name='新名称'))
            connection.close.assert_called_once()

    def test_archive_rejects_running_task(self):
        with patch('runtime.RPCConnection') as factory:
            connection = factory.return_value
            connection.request.return_value = {'thread': {'status': {'type': 'active'}}}
            with self.assertRaises(ValueError):
                bridge.dispatch(dict(op='manage_thread', thread=str(uuid.uuid4()), action='archive'))
            self.assertEqual(connection.request.call_count, 1)
            connection.close.assert_called_once()

    def test_archive_idle_thread(self):
        with patch('runtime.RPCConnection') as factory:
            connection = factory.return_value
            connection.request.return_value = {'thread': {'status': {'type': 'idle'}}}
            thread = str(uuid.uuid4())
            bridge.dispatch(dict(op='manage_thread', thread=thread, action='archive'))
            connection.request.assert_called_with('thread/archive', dict(threadId=thread))

    def test_thread_catalog_includes_all_sources_and_project_names(self):
        with patch.object(bridge, 'rpc', return_value={'data': [], 'nextCursor': 'older'}) as rpc, \
             patch.object(bridge, 'project_names', return_value={'/work/render': 'blender'}):
            result = bridge.dispatch({'op': 'threads', 'cursor': 'next'})
            self.assertEqual(result['projectNames']['/work/render'], 'blender')
            self.assertEqual(result['nextCursor'], 'older')
            self.assertEqual(rpc.call_args.args[1]['cursor'], 'next')
            self.assertEqual(rpc.call_args.args[1]['sourceKinds'], [])

    def test_usage_reaches_shared_runtime(self):
        req = dict(op='usage', thread=str(uuid.uuid4()))
        with patch('runtime.request', return_value={'context': None, 'windows': []}) as request:
            self.assertEqual(bridge.handle(req), {'context': None, 'windows': []})
            request.assert_called_once_with(req)

    def test_literal_queue_no_shell(self):
        text = '中文 hello; $(touch /tmp/nope)\n`whoami`'
        with patch.object(bridge, 'run', return_value='queued') as run:
            bridge.dispatch(dict(op='queue', thread=str(uuid.uuid4()), text=text))
            args = run.call_args.args[0]
            self.assertEqual(args[-1], text)
            self.assertEqual(args[:3], ['codex', 'queue', '--thread'])
            self.assertNotIn('--resume', args)

    def test_invalid_thread_rejected(self):
        with self.assertRaises(ValueError):
            bridge.dispatch(dict(op='queue', thread=';uname', text='hello'))

    def test_control_characters_rejected(self):
        for text in ('', '\x1b[200~', 'abc\x00', 'a\r', 'a\x7f'):
            with self.assertRaises(ValueError):
                bridge.message_text(text)
        self.assertEqual(bridge.message_text('多行\n\t中文'), '多行\n\t中文')

    def test_send_requires_managed_pane(self):
        with patch.object(bridge, 'panes', return_value=[dict(id='%1', managed=False)]):
            with self.assertRaisesRegex(ValueError, 'read-only'):
                bridge.require_pane('%1', writing=True)

    def test_no_input_after_codex_exits(self):
        with patch.object(bridge, 'panes', return_value=[dict(id='%1', managed=True, pid=123)]), \
             patch.object(bridge, 'foreground_codex', return_value=False):
            with self.assertRaisesRegex(ValueError, 'foreground'):
                bridge.require_pane('%1', writing=True)

    def test_terminal_bracketed_paste(self):
        with patch.object(bridge, 'require_pane'), patch.object(bridge, 'tmux') as tmux:
            bridge.dispatch(dict(op='send', pane='%1', text='Enter\n你好'))
            calls = [c.args for c in tmux.call_args_list]
            self.assertEqual(calls[1], ('send-keys', '-t', '%1', '-l', '--', 'Enter\n你好'))
            self.assertEqual(calls[-1], ('send-keys', '-t', '%1', 'Enter'))

    def test_only_known_control_keys(self):
        with patch.object(bridge, 'require_pane'):
            with self.assertRaises(ValueError):
                bridge.dispatch(dict(op='key', pane='%1', key='arbitrary'))

    def test_slow_send_leaves_other_threads_writable(self):
        first = dict(op='turn', thread=str(uuid.uuid4()), requestID=str(uuid.uuid4()))
        other = dict(op='turn', thread=str(uuid.uuid4()), requestID=str(uuid.uuid4()))
        entered, release = Event(), Event()
        def dispatch(req):
            if req == first:
                entered.set()
                self.assertTrue(release.wait(5))
            return {'thread': req['thread']}
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, HOME=home), patch.object(bridge, 'dispatch', side_effect=dispatch) as call, ThreadPoolExecutor(3) as pool:
            pending = pool.submit(bridge.handle, first)
            try:
                self.assertTrue(entered.wait(2))
                duplicate = pool.submit(bridge.handle, first)
                self.assertEqual(pool.submit(bridge.handle, other).result(timeout=2)['thread'], other['thread'])
            finally:
                release.set()
            self.assertEqual(pending.result(), duplicate.result())
            self.assertEqual(call.call_count, 2)

    def test_dedup_and_uncertainty(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, HOME=home):
            req = dict(op='queue', requestID=str(uuid.uuid4()), text='hello')
            with patch.object(bridge, 'dispatch', return_value={'note': 'ok'}) as dispatch:
                self.assertEqual(bridge.handle(req), bridge.handle(req))
                self.assertEqual(dispatch.call_count, 1)
            req['text'] = 'changed'
            with self.assertRaisesRegex(ValueError, 'reused'):
                bridge.handle(req)
            req['requestID'] = str(uuid.uuid4())
            with patch.object(bridge, 'dispatch', side_effect=TimeoutError()):
                with self.assertRaises(TimeoutError):
                    bridge.handle(req)
            with self.assertRaisesRegex(ValueError, 'may have completed'):
                bridge.handle(req)

    def test_goal_and_compact_writes_are_deduplicated(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, HOME=home):
            for op in ('goal_set', 'goal_clear', 'compact'):
                req = dict(op=op, requestID=str(uuid.uuid4()), thread='test-thread')
                with patch.object(bridge, 'dispatch', return_value={'note': 'ok'}) as dispatch:
                    self.assertEqual(bridge.handle(req), bridge.handle(req))
                    self.assertEqual(dispatch.call_count, 1)

    def test_history_mapping(self):
        thread = {'turns': [{'items': [
            {'type': 'userMessage', 'id': '1', 'content': [{'type': 'text', 'text': '你好'}]},
            {'type': 'commandExecution', 'id': '2'},
            {'type': 'agentMessage', 'id': '3', 'text': '收到'}]}]}
        messages = bridge.history_messages(thread)
        self.assertEqual([m['role'] for m in messages], ['user', 'assistant'])
        self.assertEqual(messages[0]['text'], '你好')

    def test_paginated_history_order(self):
        with patch.object(bridge, 'rpc', return_value={'data': [
            {'turnId': 'turn1', 'item': {'type': 'agentMessage', 'id': '2', 'text': 'new'}},
            {'turnId': 'turn1', 'item': {'type': 'agentMessage', 'id': '1', 'text': 'old'}}]}) as rpc:
            result = bridge.dispatch(dict(op='history', thread=str(uuid.uuid4())))
            self.assertEqual([m['text'] for m in result['messages']], ['old', 'new'])
            self.assertEqual(rpc.call_args.args[0], 'thread/items/list')

    def test_wire_error_envelope(self):
        invalid = base64.b64encode(b'{"op":"unknown"}').decode()
        output = subprocess.check_output(['python3', str(ROOT / 'server/bridge.py'), invalid])
        result = json.loads(output)
        self.assertFalse(result['ok'])
        self.assertIn('Unknown', result['error'])


if __name__ == '__main__':
    unittest.main()
