"""Keep a loopback MCP endpoint available when the desktop SSH tunnel reconnects."""

import fcntl
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import subprocess
import sys
from threading import BoundedSemaphore
import time


root = Path(__file__).resolve().parent
target = root / "target"
endpoint = root / "endpoint"
instance = root.name.encode()
slots = BoundedSemaphore(24)


def store(path, value):
    scratch = path.with_suffix(".tmp")
    scratch.write_text(str(value), encoding="ascii")
    scratch.replace(path)


class Relay(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def send_body(self, status, body=b"", content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def log_message(self, *_args):
        pass

    def do_GET(self):
        if self.path == "/relay-health":
            self.send_body(200, instance, "text/plain")
        else:
            self.send_body(405)

    def backend(self, deadline):
        while time.monotonic() < deadline:
            client = None
            try:
                port = int(target.read_text(encoding="ascii"))
                client = HTTPConnection("127.0.0.1", port, timeout=2)
                client.request("GET", "/agent-health")
                health = client.getresponse()
                health.read()
                if health.status == 204:
                    return client
            except (OSError, ValueError, HTTPException):
                pass
            if client:
                client.close()
            time.sleep(0.4)
        return None

    def do_POST(self):
        if self.path != "/agent" or self.headers.get("Transfer-Encoding"):
            self.send_body(404)
            return
        try:
            count = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            count = 0
        if not 0 < count <= 64 * 1024:
            self.send_body(413)
            return
        if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}", self.headers.get("Authorization", "")):
            self.send_body(401)
            return
        if not slots.acquire(blocking=False):
            self.send_body(503)
            return
        try:
            self.connection.settimeout(12)
            self.forward(count)
        finally:
            slots.release()

    def forward(self, count):
        body = self.rfile.read(count)
        headers = {key: self.headers[key] for key in ("Authorization", "Content-Type", "Accept", "MCP-Protocol-Version")
                   if key in self.headers}
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            client = self.backend(deadline)
            if client is None:
                break
            try:
                client.timeout = 300
                if client.sock is not None:
                    client.sock.settimeout(300)
                client.request("POST", "/agent", body, headers)
                response = client.getresponse()
                payload = response.read()
                if response.status == 503 and response.getheader("X-Pocket-Not-Dispatched") == "1":
                    continue
                self.send_body(response.status, payload, response.getheader("Content-Type", "application/json"))
                return
            except (OSError, HTTPException):
                # A request already forwarded to the desktop is never replayed without its explicit refusal.
                self.send_body(502, b'{"error":"Pocket could not confirm the operation result."}')
                return
            finally:
                client.close()
        self.send_body(503, b'{"error":"Pocket desktop is reconnecting."}')


def healthy(port):
    client = HTTPConnection("127.0.0.1", port, timeout=1)
    try:
        client.request("GET", "/relay-health")
        response = client.getresponse()
        return response.status == 200 and response.read(128) == instance
    except (OSError, HTTPException):
        return False
    finally:
        client.close()


def configure(port):
    with (root / "launch.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Don't replace a working route with a port that SSH allocated but
        # cannot actually forward back to the new Pocket process.
        client = HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            client.request("GET", "/agent-health")
            if client.getresponse().status != 204:
                raise OSError("Pocket is not ready")
        except (OSError, HTTPException):
            sys.exit("POCKET_FORWARD_UNAVAILABLE")
        finally:
            client.close()
        store(target, port)
        listener = int(endpoint.read_text(encoding="ascii")) if endpoint.exists() else 0
        if listener and healthy(listener):
            return listener
        with (root / "relay.log").open("ab") as log:
            child = subprocess.Popen([sys.executable, __file__, "serve", str(listener)], stdin=subprocess.DEVNULL,
                                     stdout=log, stderr=log, start_new_session=True)
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline and child.poll() is None:
            if endpoint.exists():
                listener = int(endpoint.read_text(encoding="ascii"))
                if healthy(listener):
                    return listener
            time.sleep(0.1)
        raise RuntimeError("Pocket MCP relay could not start.")


if __name__ == "__main__":
    command, argument = sys.argv[1:]
    if command == "configure":
        print(json.dumps({"port": configure(int(argument))}))
    elif command == "serve":
        with ThreadingHTTPServer(("127.0.0.1", int(argument)), Relay) as server:
            store(endpoint, server.server_port)
            server.serve_forever()
