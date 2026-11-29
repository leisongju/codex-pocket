import base64
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from runtime import RPCConnection, RPCError, Session, validate_image, codex_environment
from presentation import present, merge_live_entries, network_issue

THREAD = str(uuid.uuid4())
MODEL = dict(id='m', model='actual-model', displayName='Available model', description='test',
             defaultReasoningEffort='medium', hidden=False,
             supportedReasoningEfforts=[dict(reasoningEffort='medium', description='normal'),
                                        dict(reasoningEffort='high', description='complex')],
             serviceTiers=[dict(id='priority', name='Fast', description='faster')])


class EnvironmentTests(unittest.TestCase):
    def test_proxy_settings_override_only_the_child_environment(self):
        with tempfile.TemporaryDirectory() as folder, patch('runtime.Path.home', return_value=Path(folder)):
            path = Path(folder) / '.config/codex-pocket/environment.json'
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({'https_proxy': 'http://127.0.0.1:7897'}))
            with patch.dict(os.environ, {'https_proxy': 'http://original'}):
                self.assertEqual(codex_environment()['https_proxy'], 'http://127.0.0.1:7897')
                self.assertEqual(os.environ['https_proxy'], 'http://original')
            path.write_text(json.dumps({'PATH': '/unexpected'}))
            with self.assertRaises(ValueError):
                codex_environment()


class PresentationTests(unittest.TestCase):
    def test_live_cache_cannot_append_earlier_messages_after_latest_page(self):
        def entry(ident, stamp):
            return dict(item=dict(id=ident, type='agentMessage', text=ident, startedAtMs=stamp))
        entries = [entry('latest1', 30), entry('latest2', 40)]
        live = {e['item']['id']: e['item'] for e in
                [entry('prompt', 10), entry('old', 20), entry('latest1', 30), entry('streaming', 50)]}
        merged = merge_live_entries(entries, live, 't')
        self.assertEqual([e['item']['id'] for e in merged], ['latest1', 'latest2', 'streaming'])
        self.assertEqual([e['item']['id'] for e in merge_live_entries([], live, 't')],
                         ['prompt', 'old', 'latest1', 'streaming'])

    def test_image_only_user_is_visible(self):
        value = present(dict(id='1', type='userMessage', content=[dict(type='image', url='https://example.com/a.png')]))
        self.assertEqual(value['importance'], 'visible')
        self.assertEqual(len(value['images']), 1)
        self.assertEqual(value['text'], '')

    def test_success_collapses_error_does_not(self):
        value = dict(id='1', type='commandExecution', command='python tests.py', exitCode=0)
        self.assertEqual(present(value)['importance'], 'collapsed')
        value['exitCode'] = 1
        self.assertEqual(present(value)['importance'], 'attention')

    def test_reasoning_summary_only(self):
        result = present(dict(id='r', type='reasoning', summary=['published summary'], content=['not displayed by compact policy']))
        self.assertEqual(result['text'], 'published summary')
        self.assertEqual(result['importance'], 'collapsed')

    def test_completed_progress_collapses_but_final_does_not(self):
        progress = dict(id='a', type='agentMessage', text='Working on it', phase='commentary')
        self.assertEqual(present(progress)['importance'], 'visible')
        progress['phase'] = 'final_answer'
        self.assertEqual(present(progress)['importance'], 'visible')

    def test_display_preserves_time_and_named_agent_state(self):
        value = present(dict(id='a', type='subAgentActivity', agentPath='/root/gpu_audit',
                             kind='completed', startedAtMs=123000, completedAtMs=124000))
        self.assertEqual(value['title'], 'gpu audit 已完成')
        self.assertEqual(value['startedAtMs'], 123000)
        self.assertEqual(value['completedAtMs'], 124000)
        self.assertEqual(value['importance'], 'visible')

    def test_assistant_questions_remain_visible(self):
        value = present(dict(id='q', type='agentMessage', text='Question', phase='commentary',
                             questions=[dict(title='Choose', options=['A', 'B'])]))
        self.assertEqual(value['importance'], 'visible')
        self.assertEqual(value['questions'][0]['options'], ['A', 'B'])

    def test_generated_image_uses_official_saved_path(self):
        register = Mock(return_value=dict(id='asset', source='asset', local=True))
        result = present(dict(id='i', type='imageGeneration', savedPath='/tmp/output.png'), register_asset=register)
        register.assert_called_once_with('/tmp/output.png')
        self.assertEqual(len(result['images']), 1)

    def test_generated_image_does_not_duplicate_encoded_result(self):
        register = Mock(return_value=dict(id='asset', source='asset', local=True))
        present(dict(type='imageGeneration', savedPath='/tmp/output.png',
                     result=base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'x' * 300).decode()), register_asset=register)
        register.assert_called_once_with('/tmp/output.png')

    def test_generated_image_without_saved_path_is_inline(self):
        raw = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'x' * 300).decode()
        result = present(dict(type='imageGeneration', result=raw))
        self.assertEqual(result['images'][0]['source'], 'data:image/png;base64,' + raw)
        self.assertFalse(result['images'][0]['local'])

    def test_failed_file_change_is_prominent(self):
        value = present(dict(id='f', type='fileChange', changes=[], status='failed'))
        self.assertEqual(value['importance'], 'attention')

    def test_unknown_type_retained(self):
        result = present(dict(id='new', type='futureType', payload='important'))
        self.assertIn('important', result['text'])
        self.assertEqual(result['title'], 'futureType')

    def test_markdown_images_not_lost(self):
        register = Mock(return_value=dict(id='1', source='asset', local=True))
        result = present(dict(id='a', type='agentMessage', text='图：![进度](report/chart.png)'), register_asset=register)
        self.assertEqual(result['text'], '图：进度')
        self.assertEqual(len(result['images']), 1)
        self.assertEqual(result['bodyBlocks'], [dict(text='图：'), dict(imageID='1')])

    def test_picture_links_render_at_source_and_preserve_documents_and_examples(self):
        text = ('before [chart](<plots/a (1).PNG>) after [data](data.json) [report](report.pdf) '
                '`[sample](other.png)`\n```md\n![example](another.png)\n```\nend')
        register = Mock(return_value=dict(id='plot', source='plot', local=True))
        item = present(dict(type='agentMessage', text=text), register_asset=register)
        register.assert_called_once_with('plots/a (1).PNG')
        self.assertEqual(item['bodyBlocks'], [dict(text='before '), dict(imageID='plot'),
                                              dict(text=text[text.index(' after'):])])

    def test_tool_output_markdown_example_is_not_an_attachment(self):
        item = present(dict(type='commandExecution', aggregatedOutput='Use ![plot](...) or ![test](sample.png)'),
                       register_asset=Mock(side_effect=AssertionError))
        self.assertEqual(item['images'], [])
        self.assertIn('![plot](...)', item['text'])

    def test_markdown_images_keep_interleaved_paragraphs(self):
        register = Mock(side_effect=[dict(id='a', source='asset-a', local=True), dict(id='b', source='asset-b', local=True)])
        result = present(dict(id='answer', type='agentMessage',
                              text='先看天空\n\n![对照](sky.png)\n\n再看室内\n\n![对照](room.png)\n\n最终结论'), register_asset=register)
        self.assertEqual(result['bodyBlocks'], [dict(text='先看天空\n\n'), dict(imageID='a'),
                         dict(text='\n\n再看室内\n\n'), dict(imageID='b'), dict(text='\n\n最终结论')])
        self.assertEqual([i['source'] for i in result['images']], ['asset-a', 'asset-b'])


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.session = Session()
        self.session.mode = 'shared'
        self.session.connection = Mock()
        self.session.catalog = Mock(return_value=[MODEL])

    def test_missing_saved_image_uses_inline_copy_from_same_item(self):
        raw = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'x' * 300).decode()
        item = dict(type='imageGeneration', savedPath='/missing-ephemeral-output/chart.png', result=raw)
        output = self.session.render('t', [dict(item=item)])[0]
        self.assertEqual(len(output['images']), 1)
        ref = output['images'][0]
        self.assertIsNone(ref['sourceLink'])
        self.assertEqual(self.session.assets[('t', ref['id'])], 'data:image/png;base64,' + raw)

    def test_large_images_use_file_transport_and_inline_data_materializes_once(self):
        import documents
        with tempfile.TemporaryDirectory() as folder, patch('runtime.STATE', Path(folder)):
            path = Path(folder) / 'large.png'
            payload = b'\x89PNG\r\n\x1a\n' + b'x' * (9 * 1024 * 1024)
            path.write_bytes(payload)
            for source in (str(path), base64.b64encode(payload).decode()):
                ref = self.session.asset(THREAD, source)
                resolved = self.session.handle(dict(op='image_file', thread=THREAD, asset=ref['id']))['link']
                info = documents.dispatch(dict(op='file_stat', path=resolved))
                self.assertEqual(info['size'], len(payload))
                received = bytearray()
                while len(received) < info['size']:
                    part = documents.dispatch(dict(op='file_chunk', path=resolved, version=info['version'], offset=len(received)))
                    chunk = base64.b64decode(part['base64'])
                    self.assertLessEqual(len(chunk), 256 * 1024)
                    received.extend(chunk)
                self.assertEqual(received, payload)
                stamp = Path(resolved).stat().st_mtime_ns
                self.session.handle(dict(op='image_file', thread=THREAD, asset=ref['id']))
                self.assertEqual(Path(resolved).stat().st_mtime_ns, stamp)

    def test_network_retry_then_recovery_and_final_disconnect(self):
        error = dict(message='stream disconnected before completion', codexErrorInfo={'responseStreamDisconnected': {}})
        self.session.notify(dict(method='error', params=dict(threadId=THREAD, turnId='t', error=error, willRetry=True)))
        self.assertTrue(self.session.network_issues[THREAD]['retrying'])
        self.session.notify(dict(method='item/agentMessage/delta', params=dict(threadId=THREAD, itemId='a', delta='恢复了')))
        self.assertNotIn(THREAD, self.session.network_issues)
        self.session.notify(dict(method='turn/completed', params=dict(threadId=THREAD, turn=dict(id='t', error=error))))
        self.assertFalse(self.session.network_issues[THREAD]['retrying'])
        self.session.notify(dict(method='turn/started', params=dict(threadId=THREAD, turn=dict(id='next'))))
        self.assertNotIn(THREAD, self.session.network_issues)

    def test_network_event_history_is_bounded_and_final_updates_last_retry(self):
        for n in range(7):
            self.session.notify(dict(method='error', params=dict(threadId=THREAD, turnId='t',
                error=dict(message=f'network error {n}'), willRetry=True)))
        events = self.session.network_events[THREAD]
        self.assertEqual([e['message'] for e in events], ['network error 4', 'network error 5', 'network error 6'])
        identity = events[-1]['eventID']
        self.session.notify(dict(method='turn/completed', params=dict(threadId=THREAD,
            turn=dict(id='t', error=dict(message='network error final')))))
        self.assertEqual(len(self.session.network_events[THREAD]), 3)
        self.assertEqual(self.session.network_events[THREAD][-1]['eventID'], identity)
        self.assertFalse(self.session.network_events[THREAD][-1]['retrying'])

    def test_network_errors_capture_message_boundaries_before_recovery(self):
        s = self.session
        s.notify(dict(method='turn/started', params=dict(threadId=THREAD, turn=dict(id='t'))))
        s.notify(dict(method='item/started', params=dict(threadId=THREAD, turnId='t',
            item=dict(id='before', type='agentMessage', text='working'))))
        s.notify(dict(method='error', params=dict(threadId=THREAD, turnId='t',
            error=dict(message='network error'), willRetry=True)))
        event = s.network_events[THREAD][0]
        self.assertEqual(event['afterItemID'], 'before')
        self.assertGreater(event['occurredAtMs'], 0)
        s.notify(dict(method='item/agentMessage/delta', params=dict(threadId=THREAD, turnId='t', itemId='after', delta='recovered')))
        self.assertEqual(event['beforeItemID'], 'after')
        s.notify(dict(method='item/started', params=dict(threadId=THREAD, turnId='t', item=dict(id='later', type='agentMessage'))))
        self.assertEqual(event['beforeItemID'], 'after')
        self.assertNotIn(THREAD, s.network_issues)
        s.notify(dict(method='turn/completed', params=dict(threadId=THREAD, turn=dict(id='t', error=dict(message='network error again')))))
        self.assertEqual(len(s.network_events[THREAD]), 2)
        self.assertEqual(s.network_events[THREAD][-1]['afterItemID'], 'later')

    def test_history_merges_live_and_persisted_errors_in_turn_order(self):
        s = self.session
        s.network_events[THREAD] = [dict(eventID='live-old', turnID='t1', message='network error old', retrying=True, afterItemID='a', occurredAtMs=1000)]
        turns = [dict(id='t3', status='completed'),
                 dict(id='t2', status='failed', completedAt=2, error=dict(message='network error newer')),
                 dict(id='t1', status='failed', completedAt=1, error=dict(message='network error old'))]
        def rpc(method, params):
            if method == 'thread/read': return dict(thread=dict(status=dict(type='idle'), canAcceptDirectInput=False))
            if method == 'thread/items/list': return dict(data=[])
            if method == 'thread/turns/list': return dict(data=turns)
            raise AssertionError(method)
        s.rpc = rpc
        page = s.handle(dict(op='history_v2', thread=THREAD))
        self.assertEqual([e['turnID'] for e in page['networkStatuses']], ['t1', 't2'])
        self.assertEqual(page['networkStatuses'][-1]['occurredAtMs'], 2000)
        self.assertIsNone(page['networkStatus'])

    def test_generic_failures_are_not_network_status(self):
        self.assertIsNone(network_issue(dict(message='command failed: exit code 1', codexErrorInfo='sandboxError')))
        self.assertIsNone(network_issue('failed'))
        issue = network_issue(dict(message='request interrupted', codexErrorInfo={'httpConnectionFailed': {'httpStatusCode': 503}}))
        self.assertIsNotNone(issue)
        self.assertIsNotNone(network_issue('Transport error: network error: error decoding response body'))

    def test_model_effort_fast_really_forwarded(self):
        self.session.mode = 'isolated'
        self.session.owned.add(THREAD)
        self.session.rpc = Mock(return_value={'turn': {'id': 'turn-1'}})
        req = dict(op='turn', thread=THREAD, text='你好\n多行', model='actual-model', effort='high',
                   tier='priority', requestID=str(uuid.uuid4()))
        self.session.handle(req)
        method, params = self.session.rpc.call_args.args
        self.assertEqual(method, 'turn/start')
        self.assertEqual(params['model'], 'actual-model')
        self.assertEqual(params['effort'], 'high')
        self.assertEqual(params['serviceTier'], 'priority')
        self.assertEqual(params['input'][0]['text'], '你好\n多行')
        self.assertEqual(params['clientUserMessageId'], req['requestID'])

    def test_invalid_model_capabilities_rejected(self):
        for fields in [dict(model='unavailable'), dict(model='actual-model', effort='ultra'),
                       dict(model='actual-model', tier='made-up-fast')]:
            with self.assertRaises(RPCError):
                self.session.options(fields)

    def test_permissions_without_model_and_invalid_mode(self):
        self.assertEqual(self.session.options(dict(permission='full')),
                         dict(approvalPolicy='never', sandboxPolicy=dict(type='dangerFullAccess')))
        self.assertEqual(self.session.options(dict(permission='ask'))['approvalPolicy'], 'on-request')
        self.assertEqual(self.session.options(dict(permission='readOnly'))['sandboxPolicy']['type'], 'readOnly')
        self.assertEqual(self.session.options({}), {})
        with self.assertRaises(RPCError):
            self.session.options(dict(permission='invalid'))

    def test_new_thread_permission_uses_start_schema(self):
        self.session.rpc = Mock(return_value={'thread': {'id': THREAD}})
        with tempfile.TemporaryDirectory() as cwd:
            self.session.handle(dict(op='new_thread', cwd=cwd, permission='full'))
        method, params = self.session.rpc.call_args.args
        self.assertEqual(method, 'thread/start')
        self.assertEqual(params['sandbox'], 'danger-full-access')
        self.assertEqual(params['approvalPolicy'], 'never')
        self.assertNotIn('sandboxPolicy', params)

    def test_default_tier_resets_fast(self):
        self.assertEqual(self.session.options(dict(model='actual-model', tier='default'))['serviceTier'], 'default')

    def test_streamed_deltas_merge_and_complete(self):
        s = self.session
        s.notify(dict(method='turn/started', params=dict(threadId=THREAD, turn={'id': 't'})))
        for text in ('你', '好'):
            s.notify(dict(method='item/agentMessage/delta', params=dict(threadId=THREAD, itemId='a', delta=text)))
        self.assertEqual(s.live[THREAD]['a']['text'], '你好')
        self.assertEqual(s.active[THREAD], 't')
        s.notify(dict(method='turn/completed', params=dict(threadId=THREAD, turn={'id': 't'})))
        self.assertNotIn(THREAD, s.active)

    def test_envelope_timestamps_survive_rendering(self):
        result = self.session.render(THREAD, [dict(turnId='turn', startedAtMs=123000,
            completedAtMs=125000, item=dict(id='message', type='agentMessage', text='Hi'))])
        self.assertEqual(result[0]['startedAtMs'], 123000)
        self.assertEqual(result[0]['completedAtMs'], 125000)

    def test_paging_order_and_live_update(self):
        s = self.session
        s.rpc = Mock(side_effect=[{'thread': {'cwd': '/home/user/project', 'status': {'type': 'notLoaded'}}}, {'data': [
            dict(turnId='t', startedAtMs=123000, item=dict(id='new', type='agentMessage', text='new', completedAtMs=125000)),
            dict(turnId='t', item=dict(id='old', type='userMessage', content=[]))], 'nextCursor': 'older'}, {'data': []}])
        s.live[THREAD] = {'new': dict(id='new', type='agentMessage', text='streamed')}
        result = s.handle(dict(op='history_v2', thread=THREAD))
        self.assertEqual([x['id'] for x in result['items']], ['old', 'new'])
        self.assertEqual(result['items'][-1]['text'], 'streamed')
        self.assertEqual(result['items'][-1]['startedAtMs'], 123000)
        self.assertEqual(result['items'][-1]['completedAtMs'], 125000)
        self.assertEqual(result['nextCursor'], 'older')
        self.assertEqual(s.cwd[THREAD], '/home/user/project')

    def test_explicit_resume_preserves_identity_and_settings(self):
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'notLoaded'}}}, {}])
        self.session.handle(dict(op='resume_thread', thread=THREAD))
        self.assertEqual([c.args for c in self.session.rpc.call_args_list], [
            ('thread/read', dict(threadId=THREAD)),
            ('thread/resume', dict(threadId=THREAD, excludeTurns=True))])

    def test_resume_refuses_active_or_noninteractive_threads(self):
        for metadata in [dict(status={'type': 'active'}),
                         dict(status={'type': 'notLoaded'}, canAcceptDirectInput=False)]:
            self.session.rpc = Mock(return_value={'thread': metadata})
            with self.assertRaises(RPCError):
                self.session.handle(dict(op='resume_thread', thread=THREAD))
            self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list], ['thread/read'])

    def test_resume_refuses_isolated_transport(self):
        self.session.mode = 'isolated'
        self.session.rpc = Mock()
        with self.assertRaises(RPCError):
            self.session.handle(dict(op='resume_thread', thread=THREAD))
        self.session.rpc.assert_not_called()

    def test_isolated_transport_never_resumes_external_thread(self):
        self.session.mode = 'isolated'
        self.session.rpc = Mock()
        with self.assertRaises(RPCError):
            self.session.ensure_loaded(THREAD)
        self.session.rpc.assert_not_called()

    def test_isolated_transport_can_resume_its_own_thread(self):
        self.session.mode = 'isolated'
        self.session.owned.add(THREAD)
        self.session.rpc = Mock()
        self.session.ensure_loaded(THREAD)
        self.session.rpc.assert_called_once_with('thread/resume', dict(threadId=THREAD, excludeTurns=True))

    def test_new_thread_sends_without_resuming_unpersisted_rollout(self):
        self.session.mode = 'isolated'
        self.session.rpc = Mock(side_effect=[
            {'thread': {'id': THREAD, 'cwd': tempfile.gettempdir()}},
            {'turn': {'id': 'first-turn'}},
        ])
        self.session.handle(dict(op='new_thread', cwd=tempfile.gettempdir()))
        result = self.session.handle(dict(op='turn', thread=THREAD, text='ping', requestID=str(uuid.uuid4())))
        self.assertEqual(result['turnID'], 'first-turn')
        self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list], ['thread/start', 'turn/start'])

    def test_live_thread_history_falls_back_when_paging_is_unsupported(self):
        self.session.rpc = Mock(side_effect=[
            {'thread': {'cwd': '/tmp', 'status': {'type': 'notLoaded'}}},
            RPCError('{"code": -32601, "message": "thread/items/list is not supported yet"}'),
            {'thread': {'turns': [{'id': 'turn', 'items': [
                {'id': 'reply', 'type': 'agentMessage', 'text': 'hello'}]}]}},
        {'data': []}])
        result = self.session.handle(dict(op='history_v2', thread=THREAD))
        self.assertEqual(result['items'][0]['text'], 'hello')
        self.assertIsNone(result['nextCursor'])

    def test_new_owned_thread_uses_live_items_before_history_is_available(self):
        self.session.mode = 'isolated'
        self.session.owned.add(THREAD)
        self.session.live[THREAD] = {'reply': {'id': 'reply', 'type': 'agentMessage', 'text': 'live'}}
        self.session.rpc = Mock(side_effect=[
            {'thread': {'cwd': '/tmp', 'status': {'type': 'notLoaded'}}},
            RPCError('thread/items/list is not supported yet'),
            RPCError('list_turns is not supported yet'),
        {'data': []}])
        result = self.session.handle(dict(op='history_v2', thread=THREAD))
        self.assertEqual(result['items'][0]['text'], 'live')

    def test_compact_rejects_busy_without_interrupting(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(return_value={'thread': {'status': {'type': 'active'}}})
        with self.assertRaises(RPCError):
            self.session.handle(dict(op='compact', thread=THREAD))
        self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list], ['thread/read'])

    def test_compact_uses_native_api_when_idle(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'idle'}}}, {}])
        self.session.handle(dict(op='compact', thread=THREAD))
        self.assertEqual(self.session.rpc.call_args.args, ('thread/compact/start', {'threadId': THREAD}))

    def test_usage_keeps_weekly_primary_and_latest_context_not_total(self):
        self.session.token_usage[THREAD] = dict(last=dict(totalTokens=170000),
            total=dict(totalTokens=900000), modelContextWindow=258000)
        self.session.rpc = Mock(side_effect=[{'thread': {}}, {'rateLimits': {
            'primary': dict(usedPercent=45, windowDurationMins=10080, resetsAt=123)}}])
        result = self.session.handle(dict(op='usage', thread=THREAD))
        self.assertEqual(result['context'], dict(used=170000, capacity=258000))
        self.assertEqual(result['windows'][0]['minutes'], 10080)
        self.assertEqual(result['windows'][0]['usedPercent'], 45)
        self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list],
                         ['thread/read', 'account/rateLimits/read'])

    def test_usage_missing_data_is_unknown_not_zero(self):
        self.session.rpc = Mock(side_effect=[{'thread': {}}, RPCError('offline')])
        result = self.session.handle(dict(op='usage', thread=THREAD))
        self.assertIsNone(result['context'])
        self.assertEqual(result['windows'], [])
        self.assertTrue(result['error'])

    def test_goal_explicit_origin_clears_legacy_budget(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'active'}}}, {'goal': dict(objective='test', status='paused', tokensUsed=0, timeUsedSeconds=0)}])
        self.session.handle(dict(op='goal_set', thread=THREAD, status='paused'))
        self.assertEqual(self.session.rpc.call_args.args,
                         ('thread/goal/set', dict(threadId=THREAD, origin='user', status='paused', tokenBudget=None)))

    def test_goal_budget_validation_and_external_protection(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(return_value={'thread': {'status': {'type': 'idle'}}})
        self.session.mode = 'isolated'
        with self.assertRaises(RPCError):
            self.session.handle(dict(op='goal_clear', thread=THREAD))

    def test_explicit_steer_never_queues(self):
        self.session.connection = Mock()
        self.session.mode = 'shared'
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'active'}}}, {'turnId': THREAD}])
        result = self.session.handle(dict(op='steer', thread=THREAD, expectedTurnID=THREAD,
                                          text='answer', requestID='req'))
        self.assertEqual(self.session.rpc.call_count, 2)
        self.assertEqual(self.session.rpc.call_args.args[0], 'turn/steer')
        self.assertEqual(self.session.rpc.call_args.args[1]['expectedTurnId'], THREAD)

    def test_shared_busy_send_queues_without_steering_or_changing_settings(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[
            {'thread': {'status': {'type': 'active'}, 'canAcceptDirectInput': True}},
            {'queuedSubmission': {'id': 'q'}},
        ])
        result = self.session.handle(dict(op='turn', thread=THREAD, text='later', requestID='req'))
        self.assertIn('已排队', result['note'])
        self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list],
                         ['thread/read', 'thread/queue/add'])

    def test_shared_idle_race_keeps_message_queued(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[
            {'thread': {'status': {'type': 'idle'}, 'canAcceptDirectInput': True}},
            {'queuedSubmission': {'id': 'q'}},
            RPCError('thread already has an active or pending turn'),
            {'data': []},
        ])
        result = self.session.handle(dict(op='turn', thread=THREAD, text='later', requestID='req'))
        self.assertIn('已排队', result['note'])
        self.assertNotIn('turn/start', [c.args[0] for c in self.session.rpc.call_args_list])

    def test_auto_drained_queue_confirms_exact_client_message_without_resending(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[
            {'thread': {'status': {'type': 'idle'}, 'canAcceptDirectInput': True}},
            {'queuedSubmission': {'id': 'q'}},
            RPCError('queued submission not found: q'),
            {'data': [{'turnId': 'started', 'item': {'id': 'msg', 'type': 'userMessage', 'clientId': 'req', 'content': []}}]},
        ])
        result = self.session.handle(dict(op='turn', thread=THREAD, text='test', requestID='req'))
        self.assertEqual(result, dict(note='已发送到原会话', turnID='started'))
        self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list],
                         ['thread/read', 'thread/queue/add', 'thread/queue/start', 'thread/items/list'])
        self.assertEqual(self.session.rpc.call_args.args[1]['limit'], 8)

    def test_queue_start_failure_does_not_claim_another_message_was_sent(self):
        self.session.loaded.add(THREAD)
        for history in ({'data': [{'turnId': 'other', 'item': {'id': 'other', 'type': 'userMessage',
                'clientId': 'other', 'content': [{'type': 'text', 'text': 'test'}]}}]},
                RPCError('history temporarily unavailable')):
            self.session.rpc = Mock(side_effect=[
                {'thread': {'status': {'type': 'idle'}, 'canAcceptDirectInput': True}},
                {'queuedSubmission': {'id': 'q'}},
                RPCError('queued submission not found: q'), history,
            ])
            result = self.session.handle(dict(op='turn', thread=THREAD, text='test', requestID='req'))
            self.assertIsNone(result['turnID'])
            self.assertIn('服务器已接收', result['note'])

    def test_disconnect_after_enqueue_returns_receipt_without_reconnect_or_replay(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[
            {'thread': {'status': {'type': 'idle'}, 'canAcceptDirectInput': True}},
            {'queuedSubmission': {'id': 'q'}}, RPCError('{"message": "Codex transport disconnected"}'),
        ])
        result = self.session.handle(dict(op='turn', thread=THREAD, text='once', requestID='req'))
        self.assertIn('服务器已接收', result['note'])
        self.assertEqual(self.session.rpc.call_count, 3)

    def test_shared_subagent_never_resumes_or_sends(self):
        for status, accepts in [('notLoaded', False), ('active', False), ('systemError', False)]:
            self.session.rpc = Mock(return_value={'thread': {
                'status': {'type': status}, 'canAcceptDirectInput': accepts}})
            with self.assertRaises(RPCError):
                self.session.handle(dict(op='turn', thread=THREAD, text='test', requestID='req'))
            self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list], ['thread/read'])

    def test_send_wakes_unloaded_and_error_threads_in_same_daemon(self):
        for status in ('notLoaded', 'systemError'):
            self.session.loaded.clear()
            self.session.rpc = Mock(side_effect=[
                {'thread': {'status': {'type': status}, 'canAcceptDirectInput': True}},
                {}, {'queuedSubmission': {'id': 'q'}}, {'turn': {'id': 'recovered'}},
            ])
            result = self.session.handle(dict(op='turn', thread=THREAD, text='继续', requestID='recover'))
            self.assertEqual(result['turnID'], 'recovered')
            calls = [c.args for c in self.session.rpc.call_args_list]
            self.assertEqual([c[0] for c in calls], ['thread/read', 'thread/resume', 'thread/queue/add', 'thread/queue/start'])
            self.assertEqual(calls[1][1], dict(threadId=THREAD, excludeTurns=True))
            self.assertEqual(calls[2][1]['clientUserMessageId'], 'recover')

    def test_error_history_clears_stale_turn_and_allows_new_input(self):
        self.session.active[THREAD] = 'stale-turn'
        self.session.rpc = Mock(side_effect=[
            {'thread': {'status': {'type': 'systemError'}, 'canAcceptDirectInput': True}},
            {'data': []}, {'data': []}, {'data': []},
        ])
        page = self.session.handle(dict(op='history_v2', thread=THREAD))
        self.assertTrue(page['controllable'])
        self.assertFalse(page['busy'])
        self.assertIsNone(page['activeTurn'])
        self.assertNotIn('thread/resume', [c.args[0] for c in self.session.rpc.call_args_list])

    def test_stale_steering_after_failed_turn_wakes_without_interrupt(self):
        metadata = {'thread': {'status': {'type': 'systemError'}, 'canAcceptDirectInput': True}}
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[metadata, metadata,
            {'queuedSubmission': {'id': 'q'}}, {'turn': {'id': 'recovered'}}])
        result = self.session.handle(dict(op='steer', thread=THREAD, expectedTurnID=THREAD,
                                         text='继续', requestID='same-client-id'))
        self.assertEqual(result['turnID'], 'recovered')
        calls = [c.args for c in self.session.rpc.call_args_list]
        self.assertEqual([c[0] for c in calls], ['thread/read', 'thread/read', 'thread/queue/add', 'thread/queue/start'])
        self.assertEqual(calls[2][1]['clientUserMessageId'], 'same-client-id')

    def test_recovery_failure_never_submits_message(self):
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'notLoaded'}}}, RPCError('offline')])
        with self.assertRaisesRegex(RPCError, 'offline'):
            self.session.handle(dict(op='turn', thread=THREAD, text='继续', requestID='recover'))
        self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list], ['thread/read', 'thread/resume'])

    def test_immediate_mode_never_silently_falls_back_to_queue(self):
        self.session.mode = 'isolated'
        self.session.rpc = Mock()
        with patch('runtime.subprocess.run') as run:
            with self.assertRaisesRegex(RPCError, '消息尚未提交'):
                self.session.handle(dict(op='turn', thread=THREAD, text='now', sendMode='steer', requestID='client'))
        run.assert_not_called()

    def test_immediate_send_resolves_active_id_on_server(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'active'}}},
            {'data': [{'id': 'actual-live-turn', 'status': 'inProgress'}]}, {'turnId': 'actual-live-turn'}])
        self.session.handle(dict(op='turn', thread=THREAD, text='now', sendMode='steer', requestID='client'))
        calls = [c.args for c in self.session.rpc.call_args_list]
        self.assertEqual([c[0] for c in calls], ['thread/read', 'thread/turns/list', 'turn/steer'])
        self.assertEqual(calls[-1][1]['expectedTurnId'], 'actual-live-turn')

    def test_queue_edit_preserves_attachments_and_server_item(self):
        entry = dict(id='opaque/queue-id', clientUserMessageId='client', input=[
            dict(type='text', text='old'), dict(type='localImage', path='/tmp/picture.png'), dict(type='mention', name='file', path='/tmp/file')])
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'active'}}}, {'data': [entry]}, {}])
        self.session.handle(dict(op='queue_manage', thread=THREAD, id=entry['id'], action='edit', text='edited'))
        method, params = self.session.rpc.call_args.args
        self.assertEqual(method, 'thread/queue/update')
        self.assertEqual(params['input'], [dict(type='text', text='edited')] + entry['input'][1:])
        self.assertEqual(params['queuedSubmissionId'], entry['id'])

    def test_queue_withdraw_refuses_already_consumed_item(self):
        entry = dict(id='q', input=[])
        self.session.rpc = Mock(side_effect=[{'thread': {}}, {'data': [entry]}, {'deleted': False}])
        with self.assertRaisesRegex(RPCError, '无法撤回'):
            self.session.handle(dict(op='queue_manage', thread=THREAD, id='q', action='delete'))
        self.assertEqual(self.session.rpc.call_args.args[0], 'thread/queue/delete')

    def test_queue_promotion_removes_once_and_uses_original_identity(self):
        entry = dict(id='opaque/queue', clientUserMessageId='original-client', input=[dict(type='text', text='now')])
        for fails in (False, True):
            with tempfile.TemporaryDirectory() as temp, patch('runtime.STATE', Path(temp)):
                self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'active'}}},
                    {'data': [entry]}, {'data': [{'id': 'live', 'status': 'inProgress'}]},
                    {'deleted': True}, RPCError('transport disconnected') if fails else {'turnId': 'live'}])
                request = dict(op='queue_manage', thread=THREAD, id=entry['id'], action='steer')
                if fails:
                    with self.assertRaisesRegex(RPCError, '原文已保留'): self.session.handle(request)
                else: self.session.handle(request)
                calls = [c.args for c in self.session.rpc.call_args_list]
                self.assertEqual([c[0] for c in calls][-2:], ['thread/queue/delete', 'turn/steer'])
                self.assertEqual(calls[-1][1]['clientUserMessageId'], entry['clientUserMessageId'])
                self.assertEqual(calls[-1][1]['input'], entry['input'])
                self.session.rpc = Mock(side_effect=[{'thread': {}}, {'data': []}])
                cards = self.session.handle(dict(op='queue_list', thread=THREAD))['messages']
                self.assertEqual(len(cards), int(fails))
                if fails:
                    self.assertTrue(cards[0]['uncertain'])
                    self.assertEqual(cards[0]['text'], 'now')

    def test_idle_queue_promotion_starts_existing_submission_without_copy(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[{'thread': {'status': {'type': 'idle'}}},
            {'data': [dict(id='q', input=[])]}, {'turn': {'id': 'next'}}])
        self.session.handle(dict(op='queue_manage', thread=THREAD, id='q', action='steer'))
        self.assertEqual([c.args[0] for c in self.session.rpc.call_args_list],
                         ['thread/read', 'thread/queue/list', 'thread/queue/start'])

    def test_queue_list_reads_all_pages_in_server_order(self):
        with tempfile.TemporaryDirectory() as temp, patch('runtime.STATE', Path(temp)):
            self.session.rpc = Mock(side_effect=[{'thread': {}},
                {'data': [dict(id='first', input=[])], 'nextCursor': 'next'},
                {'data': [dict(id='second', input=[])]}])
            cards = self.session.handle(dict(op='queue_list', thread=THREAD))['messages']
            self.assertEqual([c['id'] for c in cards], ['first', 'second'])

    def test_busy_permission_change_never_updates_or_queues(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(return_value={'thread': {
            'status': {'type': 'active'}, 'canAcceptDirectInput': True}})
        with self.assertRaises(RPCError):
            self.session.handle(dict(op='turn', thread=THREAD, text='test',
                                     permission='full', requestID='permission-busy'))
        self.assertEqual([call.args[0] for call in self.session.rpc.call_args_list], ['thread/read'])

    def test_shared_settings_only_change_subsequent_turns(self):
        self.session.loaded.add(THREAD)
        self.session.rpc = Mock(side_effect=[
            {'thread': {'status': {'type': 'idle'}, 'canAcceptDirectInput': True}}, {},
            {'queuedSubmission': {'id': 'q'}}, {'turn': {'id': 'next'}},
        ])
        result = self.session.handle(dict(op='turn', thread=THREAD, text='next', requestID='req',
                                        model='actual-model', effort='high', tier='priority'))
        self.assertEqual(result['turnID'], 'next')
        self.assertEqual(self.session.rpc.call_args_list[1].args, ('thread/settings/update',
                         dict(threadId=THREAD, model='actual-model', effort='high', serviceTier='priority')))
        self.assertNotIn('turn/start', [c.args[0] for c in self.session.rpc.call_args_list])

    def test_shared_history_joins_same_running_turn_without_overrides(self):
        metadata = {'status': {'type': 'active'}, 'canAcceptDirectInput': True, 'cwd': '/tmp'}
        self.session.rpc = Mock(side_effect=[{'thread': metadata}, {'thread': metadata},
            {'data': [{'id': 'original-turn', 'status': 'inProgress'}]}, {'data': []}, {'data': [{'id': 'q', 'input': []}]}, {'data': []}])
        result = self.session.handle(dict(op='history_v2', thread=THREAD))
        self.assertTrue(result['busy'])
        self.assertEqual(result['activeTurn'], 'original-turn')
        self.assertEqual(result['queuedCount'], 1)
        self.assertEqual(self.session.rpc.call_args_list[1].args,
                         ('thread/resume', dict(threadId=THREAD, excludeTurns=True)))

    def test_approval_preserves_original_rpc_id(self):
        s = self.session
        s.notify(dict(id=42, method='item/commandExecution/requestApproval', params=dict(threadId=THREAD, command='ls')))
        token = next(iter(s.approvals))
        s.handle(dict(op='answer', thread=THREAD, approval=token, decision='decline'))
        s.connection.write.assert_called_once_with(dict(id=42, result=dict(decision='decline')))
        self.assertFalse(s.approvals)

    def test_question_requires_every_answer(self):
        s = self.session
        s.notify(dict(id='q', method='item/tool/requestUserInput', params=dict(threadId=THREAD, questions=[dict(id='one'), dict(id='two')])) )
        token = next(iter(s.approvals))
        req = dict(op='answer', thread=THREAD, approval=token, answers=json.dumps({'one': {'answers': ['yes']}}))
        with self.assertRaises(RPCError):
            s.handle(req)
        req['answers'] = json.dumps({'one': {'answers': ['yes']}, 'two': {'answers': ['free text']}})
        s.handle(req)
        self.assertEqual(s.connection.write.call_args.args[0]['result']['answers']['two']['answers'], ['free text'])

    def test_relative_image_is_project_relative(self):
        with tempfile.TemporaryDirectory() as project:
            self.session.cwd[THREAD] = project
            ref = self.session.asset(THREAD, 'images/chart.png')
            expected = str(Path(project).resolve() / 'images/chart.png')
            self.assertEqual(self.session.assets[(THREAD, ref['id'])], expected)

    def test_raw_image_bytes_never_become_a_filesystem_path(self):
        for data in (b'\x89PNG\r\n\x1a\n' + b'x' * 300, b'\xff\xd8\xff' + b'x' * 300):
            raw = base64.b64encode(data).decode()
            ref = self.session.asset(THREAD, raw)
            result = self.session.handle(dict(op='image', thread=THREAD, asset=ref['id']))
            self.assertEqual(base64.b64decode(result['base64']), data)

    def test_image_cannot_be_read_under_another_thread(self):
        ref = self.session.asset(THREAD, '/tmp/chart.png')
        with self.assertRaises(RPCError):
            self.session.handle(dict(op='image', thread=str(uuid.uuid4()), asset=ref['id']))

    def test_upload_offsets_and_image_signature(self):
        import runtime
        with tempfile.TemporaryDirectory() as directory, patch.object(runtime, 'STATE', Path(directory)):
            token = self.session.handle(dict(op='upload_prepare'))['token']
            chunk = base64.b64encode(b'not an image').decode()
            self.session.handle(dict(op='upload_chunk', token=token, data=chunk, offset='0'))
            with self.assertRaises(RPCError):
                self.session.handle(dict(op='upload_chunk', token=token, data=chunk, offset='0'))
            with self.assertRaises(RPCError):
                validate_image(Path(directory) / 'uploads' / (token + '.jpg'))


class TransportTests(unittest.TestCase):
    def test_real_child_process_notifications_and_server_requests(self):
        with tempfile.TemporaryDirectory() as directory:
            fake = Path(directory) / 'fake.py'
            fake.write_text('''import json, sys
for line in sys.stdin:
 r=json.loads(line)
 if r.get('method')=='initialize':
  print(json.dumps({'id':r['id'],'result':{}}),flush=True)
 elif r.get('method')=='model/list':
  print(json.dumps({'method':'turn/started','params':{'threadId':'test','turn':{'id':'turn'}}}),flush=True)
  print(json.dumps({'id':99,'method':'item/commandExecution/requestApproval','params':{'threadId':'test'}}),flush=True)
  print(json.dumps({'id':r['id'],'result':{'data':[]}}),flush=True)
''')
            events = []
            connection = RPCConnection([sys.executable, str(fake)], events.append)
            try:
                self.assertEqual(connection.request('model/list', {}), {'data': []})
                self.assertEqual(len(events), 2)
                self.assertEqual(events[-1]['id'], 99)
            finally:
                connection.close()


if __name__ == '__main__':
    unittest.main()
