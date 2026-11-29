import json
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import Mock, patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from handoff import ApprovalRelay, key
from runtime import Session, RPCError
from presentation import merge_live_entries
import update_support


class RollingHandoffTests(unittest.TestCase):
    def approval(self, token='old'):
        return dict(id=token,threadID='t',method='item/tool/requestUserInput',params=dict(itemId='question',questions=[dict(id='q')]))

    def relay(self):
        return ApprovalRelay([dict(socket='/tmp/test-old.sock',threads=['t'],handoffVersion=1)])

    def test_shared_attach_does_not_read_goal_or_mutate_running_task(self):
        with patch('runtime.RPCConnection') as factory:
            client=factory.return_value
            client.request.return_value=dict(data=['running-thread'])
            result=update_support.shared_check(Path('/old'))
            self.assertTrue(result['ready'])
            client.request.assert_called_once_with('thread/loaded/list',dict(limit=100),timeout=3)
            self.assertEqual(result['predecessor']['threads'],['running-thread'])
            client.close.assert_called_once()

    def test_existing_approval_reply_routes_once_to_original_connection(self):
        relay=self.relay();ident=next(iter(relay.sources))
        with patch('handoff.call',side_effect=[dict(approvals=[self.approval()]),dict(note='ok')]) as call:
            result=relay.answer(dict(op='answer',thread='t',approval='relay:'+ident+':old',answers='{}',requestID='same-id'))
            self.assertEqual(result,dict(note='ok'))
            self.assertEqual(call.call_count,2)
            sent=call.call_args.args[1]
            self.assertEqual(sent['approval'],'old');self.assertEqual(sent['requestID'],'same-id')
        self.assertEqual(relay.cache[(ident,'t')],[])

    def test_uncertain_answer_is_never_replayed(self):
        relay=self.relay()
        with patch('handoff.call',side_effect=[dict(approvals=[self.approval()]),TimeoutError('unknown write outcome')]) as call:
            with self.assertRaises(TimeoutError):relay.answer(dict(op='answer',thread='t',approval='old'))
            self.assertEqual(call.call_count,2)

    def test_slow_old_snapshot_does_not_block_new_history(self):
        relay=self.relay();entered=threading.Event();finish=threading.Event()
        def slow(*args,**kwargs):
            entered.set();finish.wait(2);return dict(approvals=[self.approval()])
        with patch('handoff.call',side_effect=slow):
            start=time.monotonic();result,_=relay.approvals('t')
            self.assertLess(time.monotonic()-start,.1);self.assertEqual(result,[])
            self.assertTrue(entered.wait(1));finish.set()
            deadline=time.monotonic()+1
            while relay.busy and time.monotonic()<deadline:time.sleep(.01)
            values,_=relay.approvals('t');self.assertEqual(len(values),1)
            self.assertTrue(values[0]['id'].startswith('relay:'))
        self.assertEqual(key(values[0]),key(self.approval('new-connection-token')))

    def test_resolved_reply_not_resurrected_by_stale_snapshot(self):
        relay=self.relay();ident,source=next(iter(relay.sources.items()))
        def stale(*args,**kwargs):
            with relay.lock:
                relay.revisions[(ident,'t')]=1;relay.cache[(ident,'t')]=[]
            return dict(approvals=[self.approval()])
        with patch('handoff.call',side_effect=stale):self.assertEqual(relay.snapshot(ident,source,'t'),[])

    def test_legacy_relay_is_bounded_and_new_threads_not_attached(self):
        relay=ApprovalRelay([dict(socket='/tmp/legacy.sock',threads=['old-thread'],handoffVersion=0)])
        with patch('handoff.call') as call:
            self.assertEqual(relay.approvals('new-thread'),([],False));call.assert_not_called()

    def test_handoff_exports_only_original_pending_requests(self):
        session=Session();session.approvals={'a':dict(self.approval(),rpcID='private-rpc'),'b':dict(self.approval('b'),threadID='other',rpcID=99)}
        self.assertEqual(session.handle(dict(op='_handoff_approvals',thread='t')),dict(approvals=[self.approval()]))

    def test_visible_old_image_resolves_without_reloading_history(self):
        session=Session();session.relay=self.relay()
        with patch('handoff.call',return_value=dict(path='/remote/image.png')) as call:
            result=session.handle(dict(op='image_file',thread='t',asset='cached-old-id'))
            self.assertEqual(result['path'],'/remote/image.png')
            self.assertEqual(call.call_args.args[1]['op'],'image_file')

    def test_mid_message_delta_never_truncates_complete_history(self):
        persisted=[dict(item=dict(id='m',type='agentMessage',text='complete prefix and suffix'),turnId='turn')]
        delta=dict(id='m',type='agentMessage',text='suffix',_partialDelta=True)
        self.assertEqual(merge_live_entries(persisted,{'m':delta},'turn')[0]['item']['text'],'complete prefix and suffix')
        self.assertEqual(merge_live_entries([],{'m':delta},'turn'),[])
        delta.pop('_partialDelta');delta['text']='new complete message'
        self.assertEqual(merge_live_entries(persisted,{'m':delta},'turn')[0]['item']['text'],'new complete message')
