import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from protocol import ProtocolCompatibilityError, queue_page, success, failure
from runtime import RPCError
import bridge


class ProtocolTests(unittest.TestCase):
    def test_additive_fields_are_allowed_and_empty_queue_is_explicit(self):
        self.assertEqual(queue_page(dict(data=[], newField='future')), ([], None))
        entry = dict(id='q', input=[dict(type='text', text='hello', future=True)], future=True)
        self.assertEqual(queue_page(dict(data=[entry], nextCursor='next', future={})), ([entry], 'next'))

    def test_unknown_shapes_never_become_empty_queue(self):
        for page in ({}, dict(entries=[]), dict(data=None), dict(data={}), dict(data=[{}]),
                     dict(data=[dict(id='q', input=None)]), dict(data=[dict(id='q', input=[dict(type='text')])]),
                     dict(data=[], nextCursor=42)):
            with self.subTest(page=page), self.assertRaises(ProtocolCompatibilityError):
                queue_page(page)

    def test_future_queue_shape_fails_without_attempting_mutations(self):
        with tempfile.TemporaryDirectory() as folder, patch('runtime.RPCConnection') as factory, patch('mobile_controls.Path.home', return_value=Path(folder)):
            factory.return_value.request.return_value = dict(entries=[])
            with self.assertRaises(ProtocolCompatibilityError):
                bridge.dispatch(dict(op='queue_list', thread=str(uuid.uuid4())))
            factory.return_value.request.assert_called_once()
            self.assertEqual(factory.return_value.request.call_args.args[0], 'thread/queue/list')
            factory.return_value.close.assert_called_once()

    def test_incompatible_request_is_rejected_before_any_side_effect(self):
        with patch.object(bridge, 'dispatch') as dispatch:
            with self.assertRaises(ProtocolCompatibilityError):
                bridge.handle(dict(op='manage_thread', protocolVersion='2', action='rename'))
            dispatch.assert_not_called()

    def test_wire_version_and_error_classification(self):
        self.assertEqual(success(dict(messages=[])), dict(protocolVersion=1, ok=True, data=dict(messages=[])))
        self.assertEqual(failure(ProtocolCompatibilityError('queue'))['errorCode'], 'protocol_incompatible')
        self.assertEqual(failure(RPCError('missing method', code=-32601))['errorCode'], 'protocol_incompatible')
        self.assertEqual(failure(RPCError('invalid input', code=-32602))['errorCode'], 'operation_failed')
