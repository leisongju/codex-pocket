"""Restart the standalone Linux Codex app-server at the given control socket."""

import fcntl
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import time


def peer_pid(address):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(1)
        try:
            connection.connect(str(address))
        except (FileNotFoundError, ConnectionRefusedError):
            return None
        pid, uid, _ = struct.unpack("iII", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != os.getuid() or pid < 2:
        raise RuntimeError("控制套接字不属于当前 SSH 用户。")
    return pid


def standalone(pid):
    process = Path("/proc") / str(pid)
    executable = (process / "exe").resolve(strict=True)
    arguments = (process / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    if executable.name != "codex" or arguments[-3:] != [b"app-server", b"--listen", b"unix://"]:
        raise RuntimeError("无法确认该控制套接字由独立 Codex 服务监听。")
    return process, executable, arguments


def restart(address):
    if sys.platform != "linux" or not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise RuntimeError("此 SSH 主机不支持安全重启独立 Codex 服务。")
    if address.name != "app-server-control.sock" or address.parent.stat().st_uid != os.getuid():
        raise RuntimeError("无法确认 Codex 控制套接字的位置。")
    installed = shutil.which("codex")
    if not installed:
        raise RuntimeError("未找到当前安装的 Codex CLI。")
    verified = subprocess.run([installed, "--version"], capture_output=True, timeout=5, check=False)
    if verified.returncode or not re.fullmatch(rb"codex-cli \d+\.\d+\.\d+[^\s]*", verified.stdout.strip()):
        raise RuntimeError("无法确认当前安装的 Codex CLI 版本。")
    descriptor = os.open(address.with_name("pocket-restart.lock"), os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        previous = peer_pid(address)
        if previous is None:
            raise RuntimeError("Codex 后端已断开，请重新检测后再重启。")
        pidfd = os.pidfd_open(previous)
        try:
            process, executable, arguments = standalone(previous)
            directory = (process / "cwd").resolve(strict=True)
            environment = dict(entry.split(b"=", 1) for entry in (process / "environ").read_bytes().split(b"\0") if b"=" in entry)
            output = os.open(address.with_name("app-server.log"), os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_WRONLY, 0o600)
            with os.fdopen(output, "ab") as log:
                if not stat.S_ISREG(os.fstat(log.fileno()).st_mode) or not os.access(executable, os.X_OK):
                    raise RuntimeError("无法复用 Codex 可执行文件或日志。")
                if peer_pid(address) != previous:
                    raise RuntimeError("Codex 后端已换进程，请重新检测。")
                signal.pidfd_send_signal(pidfd, signal.SIGTERM)
                wait = select.poll()
                wait.register(pidfd, select.POLLIN)
                if not wait.poll(10_000):
                    raise RuntimeError("原 Codex 后端未退出。")
                def launch(command, binary):
                    return subprocess.Popen(command, executable=binary, cwd=directory, env=environment,
                                            stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)

                child = None
                try:
                    if peer_pid(address) is None:
                        child = launch([os.fsencode(installed), *arguments[1:]], installed)
                    deadline = time.monotonic() + 20
                    while time.monotonic() < deadline:
                        pid = peer_pid(address)
                        if pid and pid != previous:
                            standalone(pid)
                            return {"previousPid": previous, "pid": pid}
                        if child is not None and child.poll() is not None:
                            raise RuntimeError("新的 Codex 进程提前退出。请检查 app-server.log。")
                        time.sleep(0.2)
                    raise RuntimeError("新的 Codex 后端未开始监听。请检查 app-server.log。")
                except (OSError, RuntimeError):
                    if peer_pid(address) is None:
                        if child is not None and child.poll() is None:
                            child.terminate()
                            child.wait(timeout=5)
                        if peer_pid(address) is None:
                            launch(arguments, executable)
                    raise
        finally:
            os.close(pidfd)


try:
    print(json.dumps(restart(Path(sys.argv[1]))))
except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
    sys.exit(str(error))
