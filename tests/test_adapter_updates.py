import base64
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch, mock_open
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
import bootstrap
import runtime
import update_support


class AdapterUpdateTests(unittest.TestCase):
    def package(self, marker=''):
        root = Path(__file__).resolve().parents[1] / 'server'
        files = {name: (root/name).read_text() for name in bootstrap.FILES}
        files['bridge.py'] += '\n# ' + marker + '\n'
        data = json.dumps(files, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
        return base64.b64encode(zlib.compress(data)).decode(), bootstrap.fingerprint(files)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for p in (patch('bootstrap.Path.home', return_value=self.root), patch('bootstrap.prerequisite')):
            p.start(); self.addCleanup(p.stop)
        self.path = self.root / '.local/lib/codex-pocket/bridge.py'
        self.old = self.package('old'); self.new = self.package('new')
        bootstrap.install(str(self.path), *self.old, revision=1)
        self.original = self.path.read_bytes()

    def test_busy_update_waits_then_activates_without_reupload_or_history_change(self):
        history = self.root/'sessions.jsonl'; history.write_bytes(b'private conversation\n')
        cache = self.root/'cached.png'; cache.write_bytes(b'cached image')
        with patch('bootstrap.ready', return_value=dict(ready=False)):
            self.assertEqual(bootstrap.install(str(self.path), *self.new, revision=2)['state'], 'pending')
            self.assertEqual(self.path.read_bytes(), self.original)
            self.assertEqual(bootstrap.probe(str(self.path), self.new[1], 2)['state'], 'pending')
        with patch('bootstrap.ready', return_value=dict(ready=True, sharedRequired=True)):
            self.assertEqual(bootstrap.probe(str(self.path), self.new[1], 2)['state'], 'installed')
        self.assertEqual(bootstrap.current(self.path)['digest'], self.new[1])
        self.assertEqual(history.read_bytes(), b'private conversation\n')
        self.assertEqual(cache.read_bytes(), b'cached image')
        self.assertTrue((self.path.parent/'releases'/self.old[1]/'runtime.py').is_file())
        self.assertEqual((self.path.parent/('previous-'+self.old[1]+'.py')).read_bytes(), self.original)
        manifest=json.loads((self.path.parent/'releases'/self.new[1]/'manifest.json').read_text())
        self.assertTrue(manifest['sharedRequired'])

    def test_corruption_and_failed_health_keep_original(self):
        with self.assertRaises(ValueError): bootstrap.install(str(self.path), self.new[0][:-10], self.new[1], 2)
        self.assertEqual(self.path.read_bytes(), self.original)
        with patch('bootstrap.ready', return_value=dict(ready=True)), patch('bootstrap.subprocess.run', side_effect=subprocess.CalledProcessError(1, 'health')):
            with self.assertRaises(subprocess.CalledProcessError): bootstrap.install(str(self.path), *self.new, revision=2)
        self.assertEqual(self.path.read_bytes(), self.original)
        with patch('bootstrap.ready', return_value=dict(ready=True)):
            self.assertEqual(bootstrap.probe(str(self.path), self.new[1], 2)['state'], 'installed')

    def test_concurrent_connections_and_older_app_cannot_downgrade(self):
        with patch('bootstrap.ready', return_value=dict(ready=True)):
            with ThreadPoolExecutor(max_workers=4) as executor:
                results=list(executor.map(lambda _: bootstrap.install(str(self.path), *self.new, revision=2), range(4)))
        self.assertTrue(all(r['state']=='installed' for r in results))
        updated=self.path.read_bytes()
        self.assertEqual(bootstrap.install(str(self.path), *self.old, revision=1)['state'],'installed')
        self.assertEqual(self.path.read_bytes(),updated)
        self.assertEqual(list((self.path.parent/'releases').glob('.stage-*')),[])

    def test_same_revision_different_content_rejected(self):
        with patch('bootstrap.ready', return_value=dict(ready=True)):
            with self.assertRaisesRegex(ValueError,'序号'): bootstrap.install(str(self.path), *self.new, revision=1)
        self.assertEqual(self.path.read_bytes(),self.original)

    def test_corrupt_staging_recovers_on_next_upload(self):
        with patch('bootstrap.ready', return_value=dict(ready=False)):
            bootstrap.install(str(self.path), *self.new, revision=2)
        staged=self.path.parent/'releases'/self.new[1]/'runtime.py'
        staged.write_text('incomplete')
        self.assertEqual(bootstrap.probe(str(self.path),self.new[1],2)['state'],'update')
        with patch('bootstrap.ready', return_value=dict(ready=True)):
            self.assertEqual(bootstrap.install(str(self.path),*self.new,revision=2)['state'],'installed')
        self.assertNotEqual(staged.read_text(),'incomplete')

    def test_old_runtime_alive_and_new_runtime_has_distinct_socket(self):
        oldrelease=self.path.parent/'releases'/self.old[1]
        # Stand-in for a task owner; updates must never terminate any old process.
        process=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)'])
        try:
            with patch('bootstrap.ready',return_value=dict(ready=True,sharedRequired=True)):
                bootstrap.install(str(self.path),*self.new,revision=2)
            self.assertIsNone(process.poll())
            newrelease=self.path.parent/'releases'/self.new[1]
            self.assertNotEqual(update_support.runtime_socket(oldrelease),update_support.runtime_socket(newrelease))
            self.assertTrue(oldrelease.exists())
        finally:
            process.terminate();process.wait()

    def test_readiness_socket_busy_idle_timeout_and_missing(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as directory:
            path=Path(directory)/'runtime.sock'
            with patch('update_support.runtime_socket',return_value=path):
                self.assertTrue(update_support.readiness(self.root)['ready'])
                for ready in (False,True):
                    server=socket.socket(socket.AF_UNIX);server.bind(str(path));server.listen()
                    def respond():
                        connection,_=server.accept()
                        with connection:
                            connection.recv(1000)
                            connection.sendall((json.dumps(dict(ok=True,data=dict(ready=ready,mode='shared')))+'\n').encode())
                    worker=threading.Thread(target=respond);worker.start()
                    with patch('update_support.shared_check',return_value=dict(ready=True,sharedRequired=True)) as attach:
                        self.assertEqual(update_support.readiness(self.root),dict(ready=True,sharedRequired=True))
                        attach.assert_called_once()
                    worker.join();server.close();path.unlink()

    def test_runtime_readiness_never_retires_isolated_owner_or_pending_work(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as folder:
            server=runtime.Server(str(Path(folder)/'s'), runtime.Handler)
            self.addCleanup(server.server_close)
            server.session=runtime.Session()
            self.assertTrue(server.upgrade_status()['ready'])
            server.session.connection=Mock(pending={});server.session.mode='isolated'
            self.assertFalse(server.upgrade_status()['ready'])
            server.session.mode='shared'
            self.assertTrue(server.upgrade_status()['ready'])
            for attribute,value in [('active',{'t':'turn'}),('approvals',{'id':{'threadID':'t'}})]:
                setattr(server.session,attribute,value)
                self.assertFalse(server.upgrade_status()['ready']);setattr(server.session,attribute,{})
            server.inflight=1;self.assertFalse(server.upgrade_status()['ready'])
            server.inflight=0;server.session.connection.pending={'rpc':True}
            self.assertFalse(server.upgrade_status()['ready'])

    def test_managed_update_does_not_fallback_to_isolated_owner(self):
        session=runtime.Session()
        with patch('runtime.MANAGED',dict(sharedRequired=True)), patch('runtime.RPCConnection',side_effect=RuntimeError('offline')) as factory:
            with self.assertRaises(runtime.RPCError):session.rpc('model/list',{})
            self.assertEqual(factory.call_count,1)
            self.assertEqual(factory.call_args.args[0],['codex','app-server','proxy'])

    def test_only_superseded_idle_shared_runtime_can_retire(self):
        with tempfile.TemporaryDirectory(dir='/tmp') as folder:
            server=runtime.Server(str(Path(folder)/'s'),runtime.Handler)
            self.addCleanup(server.server_close)
            server.session=runtime.Session()
            server.session.mode='shared';server.session.connection=Mock(pending={})
            server.last_request=time.monotonic()-121
            marker='# codex-pocket-managed: {"digest":"different-release"}\n'
            with patch('runtime.MANAGED',dict(runtimeIsolation=1)), patch('pathlib.Path.open',mock_open(read_data=marker)), patch('runtime.threading.Thread') as thread:
                server.session.active={'t':'running'}
                server.service_actions()
                thread.assert_not_called();self.assertFalse(server.retiring)
                server.session.active={};server.next_retire_check=0
                server.service_actions()
                self.assertTrue(server.retiring);thread.return_value.start.assert_called_once()
                server.session.connection.close.assert_not_called()
