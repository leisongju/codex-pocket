import sys
import time
from pathlib import Path
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from protocol import ProtocolCompatibilityError, goal_value, history_values, model_value, permission_value, settings_ack
from runtime import Session, RPCError
import bridge


class InterfaceAuditTests(unittest.TestCase):
    def test_model_required_capabilities_and_optional_labels(self):
        model = dict(id='m', model='m', defaultReasoningEffort='high', supportedReasoningEfforts=[dict(reasoningEffort='high')])
        result=model_value(model)
        self.assertEqual(result['displayName'],'m')
        self.assertEqual(result['supportedReasoningEfforts'][0]['description'],'')
        for bad in [dict(model, supportedReasoningEfforts=None), dict(model, serviceTiers={}), dict(model, hidden='false'), dict(model, model=None)]:
            with self.assertRaises(ProtocolCompatibilityError):model_value(bad)

    def test_catalog_unknown_shape_does_not_replace_existing_cache(self):
        s=Session();s.models_cache=(time.monotonic()-61,[dict(model='known')]);s.rpc=Mock(return_value=dict(models=[]))
        with self.assertRaises(ProtocolCompatibilityError):s.catalog()
        self.assertEqual(s.models_cache[1],[dict(model='known')])
        s.rpc=Mock(return_value=dict(data=[],nextCursor='same'))
        with self.assertRaises(ProtocolCompatibilityError):s.catalog()
        self.assertEqual(s.rpc.call_count,2)

    def test_goal_empty_is_distinct_from_malformed_and_writes_require_result(self):
        self.assertEqual(goal_value({}),dict(goal=None))
        self.assertEqual(goal_value(dict(goal=None)),dict(goal=None))
        for bad in [dict(value=None),dict(goal={}),dict(goal=dict(objective='x',status='active',tokensUsed='0',timeUsedSeconds=0))]:
            with self.assertRaises(ProtocolCompatibilityError):goal_value(bad)
        with self.assertRaises(ProtocolCompatibilityError):goal_value({},allow_absent=False)

    def test_history_unknown_shape_does_not_become_empty_and_unknown_kind_survives(self):
        history_values(dict(data=[dict(item=dict(id='new',type='futureTool',data='new'))]))
        for page in [dict(items=[]),dict(data=None),dict(data=[dict(item=dict(id='a',type='agentMessage'))])]:
            with self.assertRaises(ProtocolCompatibilityError):history_values(page)

    def test_optional_queue_failure_does_not_block_history(self):
        s=Session();s.mode='shared';thread=str(uuid.uuid4());s.loaded.add(thread)
        s.rpc=Mock(side_effect=[dict(thread=dict(status=dict(type='idle'),cwd='/tmp')),dict(data=[]),RPCError('method missing',code=-32601),dict(data=[])])
        result=s.handle(dict(op='history_v2',thread=thread))
        self.assertEqual(result['items'],[])
        self.assertIsNone(result['queuedCount'])
        self.assertTrue(result['warnings'])

    def test_policy_aliases_and_custom_policy_never_claim_full_access(self):
        self.assertEqual(permission_value(dict(sandbox_policy=dict(type='workspace-write'),approval_policy='on-request')),'ask')
        self.assertEqual(permission_value(dict(sandboxPolicy=dict(type='dangerFullAccess'),approvalPolicy='never')),'full')
        self.assertIsNone(permission_value(dict(sandboxPolicy=dict(type='dangerFullAccess'),approvalPolicy='on-request')))
        self.assertIsNone(permission_value(dict(sandboxPolicy=dict(type='futureCustom'),approvalPolicy='never')))

    def test_settings_ack_and_live_unknown_status_are_not_success(self):
        settings_ack({})
        for value in [None,dict(success=False),dict(status='rejected')]:
            with self.assertRaises(ProtocolCompatibilityError):settings_ack(value)
        with patch('runtime.RPCConnection') as factory,patch('runtime.Session.catalog',return_value=[dict(model='m')]):
            factory.return_value.request.side_effect=[{},dict(status='futureState')]
            result=bridge.update_model_settings(dict(thread=str(uuid.uuid4()),model='m',expectedTurnID=str(uuid.uuid4())))
            self.assertIn('未知状态',result['note'])
            self.assertNotIn('轮次已结束',result['note'])

    def test_permission_save_only_changes_future_settings(self):
        thread=str(uuid.uuid4())
        with patch('runtime.RPCConnection') as factory:
            factory.return_value.request.return_value={}
            self.assertEqual(bridge.dispatch(dict(op='permission_set',thread=thread,permission='readOnly')),dict(permission='readOnly'))
            factory.return_value.request.assert_called_once_with('thread/settings/update',dict(threadId=thread,approvalPolicy='never',sandboxPolicy=dict(type='readOnly')))

    def test_permission_notification_updates_authoritative_policy(self):
        s=Session();thread=str(uuid.uuid4())
        s.notify(dict(method='thread/settings/updated',params=dict(threadId=thread,threadSettings=dict(sandboxPolicy=dict(type='readOnly'),approvalPolicy='never'))))
        self.assertEqual(s.handle(dict(op='permission_read',thread=thread)),dict(known=True,permission='readOnly'))
