"""RFC 6455 client framing over the raw pipes of `codex app-server proxy`.

The proxy only copies bytes to the existing Unix socket; it does not translate
WebSocket frames into JSONL. No TCP listener or third-party dependency is needed.
"""
import base64
import hashlib
import os
import struct


class PipeWebSocket:
    def __init__(self, reader, writer, lock, max_message=24 * 1024 * 1024):
        self.reader, self.writer, self.lock = reader, writer, lock
        self.max_message = max_message

    def exact(self, size):
        data = bytearray()
        while len(data) < size:
            chunk = self.reader.read(size - len(data))
            if not chunk:
                raise EOFError('Shared Codex WebSocket closed')
            data.extend(chunk)
        return bytes(data)

    def handshake(self):
        key = base64.b64encode(os.urandom(16)).decode('ascii')
        self.writer.write((
            'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n'
            'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
            f'Sec-WebSocket-Key: {key}\r\n\r\n').encode('ascii'))
        self.writer.flush()
        header = bytearray()
        while not header.endswith(b'\r\n\r\n'):
            if len(header) >= 16384:
                raise ValueError('Shared Codex WebSocket headers too large')
            header.extend(self.exact(1))
        lines = header.decode('ascii').split('\r\n')
        fields = dict((k.lower().strip(), v.strip()) for k, v in
                      (line.split(':', 1) for line in lines[1:] if ':' in line))
        expected = base64.b64encode(hashlib.sha1(
            (key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode('ascii')).digest()).decode('ascii')
        if (lines[0].split()[1] != '101' or fields.get('sec-websocket-accept') != expected
                or fields.get('upgrade', '').lower() != 'websocket'
                or 'upgrade' not in fields.get('connection', '').lower().split(', ')):
            raise ValueError('Shared Codex WebSocket upgrade rejected')

    def frame(self, opcode, payload):
        if len(payload) > self.max_message:
            raise ValueError('WebSocket message too large')
        length = len(payload)
        header = bytes([0x80 | opcode])
        if length < 126:
            header += bytes([0x80 | length])
        elif length <= 65535:
            header += bytes([0x80 | 126]) + struct.pack('!H', length)
        else:
            header += bytes([0x80 | 127]) + struct.pack('!Q', length)
        mask = os.urandom(4)
        masked = bytes(value ^ mask[index % 4] for index, value in enumerate(payload))
        with self.lock:
            self.writer.write(header + mask + masked)
            self.writer.flush()

    def write(self, payload):
        self.frame(1, payload)

    def read(self):
        message = bytearray()
        started = False
        while True:
            first, second = self.exact(2)
            final, opcode = bool(first & 0x80), first & 0x0f
            if first & 0x70 or second & 0x80:
                raise ValueError('Invalid server WebSocket frame')
            length = second & 0x7f
            if length == 126:
                length = struct.unpack('!H', self.exact(2))[0]
            elif length == 127:
                length = struct.unpack('!Q', self.exact(8))[0]
            if opcode >= 8 and (not final or length > 125):
                raise ValueError('Invalid WebSocket control frame')
            if length > self.max_message or (opcode < 8 and len(message) + length > self.max_message):
                raise ValueError('WebSocket message too large')
            payload = self.exact(length)
            if opcode == 8:
                self.frame(8, payload)
                raise EOFError('Shared Codex WebSocket closed')
            if opcode == 9:
                self.frame(10, payload)
                continue
            if opcode == 10:
                continue
            if opcode not in (0, 1) or (opcode == 0) != started:
                raise ValueError('Invalid WebSocket text continuation')
            started = True
            message.extend(payload)
            if final:
                return bytes(message)
