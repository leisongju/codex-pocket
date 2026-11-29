import io
import struct
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from runtime import RPCConnection
from websocket_transport import PipeWebSocket


class WebSocketTests(unittest.TestCase):
    def test_fragments_and_ping_interleave_without_losing_json(self):
        reader = io.BytesIO(b'\x01\x05{"id"' + b'\x89\x02hi' + b'\x80\x03:1}')
        writer = io.BytesIO()
        ws = PipeWebSocket(reader, writer, threading.RLock())
        self.assertEqual(ws.read(), b'{"id":1}')
        pong = writer.getvalue()
        self.assertEqual(pong[:2], b'\x8a\x82')
        self.assertEqual(bytes(v ^ pong[2 + i % 4] for i, v in enumerate(pong[6:])), b'hi')

    def test_oversized_and_masked_server_frames_rejected(self):
        for raw in [b'\x81\x7e' + struct.pack('!H', 100), b'\x81\x80']:
            ws = PipeWebSocket(io.BytesIO(raw), io.BytesIO(), threading.RLock(), max_message=10)
            with self.assertRaises(ValueError):
                ws.read()

    def test_real_proxy_style_upgrade_and_masked_rpc(self):
        # Independent tiny WebSocket peer: verifies client masking and upgrade,
        # fragments the initialization reply, and expects a pong before RPC.
        source = r'''
import sys, base64, hashlib, json, struct
r,w=sys.stdin.buffer,sys.stdout.buffer
headers={}
assert r.readline().startswith(b'GET / HTTP/1.1')
while True:
 line=r.readline().strip()
 if not line:break
 k,v=line.split(b':',1);headers[k.lower()]=v.strip()
accept=base64.b64encode(hashlib.sha1(headers[b'sec-websocket-key']+b'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest())
w.write(b'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+b'\r\n\r\n');w.flush()
def frame():
 a,b=r.read(2);assert b&128
 n=b&127
 if n==126:n=struct.unpack('!H',r.read(2))[0]
 if n==127:n=struct.unpack('!Q',r.read(8))[0]
 mask=r.read(4);data=r.read(n)
 return a&15,bytes(v^mask[i%4] for i,v in enumerate(data))
op,payload=frame();req=json.loads(payload);assert op==1 and req['method']=='initialize'
reply=json.dumps({'id':req['id'],'result':{}}).encode()
w.write(bytes([1,5])+reply[:5]+b'\x89\x02hi'+bytes([128,len(reply)-5])+reply[5:]);w.flush()
op,payload=frame();assert op==10 and payload==b'hi'
op,payload=frame();assert json.loads(payload)['method']=='initialized'
op,payload=frame();req=json.loads(payload);assert req['method']=='model/list'
reply=json.dumps({'id':req['id'],'result':{'data':[]}}).encode()
w.write(bytes([129,len(reply)])+reply);w.flush()
r.read()
'''
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / 'peer.py'
            script.write_text(source)
            connection = RPCConnection([sys.executable, str(script)], lambda event: None, websocket=True)
            try:
                self.assertEqual(connection.request('model/list', {}), {'data': []})
            finally:
                connection.close()


if __name__ == '__main__':
    unittest.main()
