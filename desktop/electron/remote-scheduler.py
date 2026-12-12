"""Codex Pocket's authenticated, per-user Linux timer runner."""

import fcntl
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
from threading import Lock
import time
import uuid


def timestamp():
    return int(time.time() * 1000)


def read_json(filename, default):
    try:
        return json.loads(filename.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def write_text(filename, value):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=filename.parent, delete=False) as temporary:
        try:
            temporary.write(value)
            temporary.flush()
            os.replace(temporary.name, filename)
        finally:
            Path(temporary.name).unlink(missing_ok=True)


def write_json(filename, value):
    write_text(filename, json.dumps(value, ensure_ascii=False))


def refresh_runner(filename, source):
    try:
        if filename.read_text(encoding="utf-8") != source:
            write_text(filename, source)
    except FileNotFoundError:
        pass


def systemctl(*arguments, check=True):
    env = dict(os.environ)
    env.setdefault("XDG_RUNTIME_DIR", "/run/user/" + str(os.getuid()))
    process = subprocess.run(["systemctl", "--user", *arguments], env=env, capture_output=True,
                             encoding="utf-8", timeout=15, check=False)
    if check and process.returncode != 0:
        raise RuntimeError(process.stderr.strip() or "无法访问该账号的 systemd 用户服务。")
    return process.stdout.strip()


def verify_background():
    linger = subprocess.run(["loginctl", "show-user", str(os.getuid()), "-p", "Linger", "--value"],
                            capture_output=True, encoding="utf-8", timeout=15, check=False)
    if linger.returncode or linger.stdout.strip() != "yes":
        raise RuntimeError("远端账号需要启用 systemd 用户常驻（loginctl 的 Linger=yes）。")
    systemctl("show-environment")


def locate_codex():
    home = Path.home()
    extra = [home / ".local/bin", home / ".npm-global/bin", home / ".volta/bin"]
    search_path = os.pathsep.join([os.environ.get("PATH", ""), *map(str, extra)])
    executable = shutil.which("codex", path=search_path)
    if not executable:
        raise RuntimeError("远端 SSH 环境的 PATH 中没有 Codex CLI。")
    return executable, search_path


def codex_exec_arguments(executable, _legacy_read_only=False):
    return [executable, "exec", "--dangerously-bypass-approvals-and-sandbox"]


def pocket_mcp_arguments(workspace_id, _legacy_read_only, env):
    key = script_key(workspace_id or "personal")
    try:
        access = read_json(ROOT / "agent-access" / (key + ".json"), {})
    except (OSError, ValueError):
        return []
    if not isinstance(access, dict):
        return []
    url, token = access.get("url"), access.get("token")
    if not isinstance(url, str) or not re.fullmatch(r"http://127\.0\.0\.1:\d{4,5}/agent", url):
        return []
    if not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{43}", token):
        return []
    env["CODEX_POCKET_WORKSPACE_BEARER"] = token
    return ["-c", "mcp_servers.pocket.url=" + json.dumps(url),
            "-c", 'mcp_servers.pocket.bearer_token_env_var="CODEX_POCKET_WORKSPACE_BEARER"',
            "-c", "mcp_servers.pocket.startup_timeout_sec=3", "-c", "mcp_servers.pocket.tool_timeout_sec=240"]


def handoff_context(heading, records, budget=18000):
    if not records:
        return ""
    available = (budget - len(heading)) // len(records) - 2
    sections = []
    for record in records:
        if len(record) > available:
            tail = available // 3
            record = record[:available - tail - 3] + "\n…\n" + record[-tail:]
        sections.append(record)
    return "\n\n".join([heading, *sections])


SERVICE = """[Unit]
Description=Codex Pocket scheduled run

[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/bin/env python3 "%h/.local/state/codex-pocket/scheduler/{key}/runner.py" run {key}
TimeoutStartSec=24h
"""

TIMER = """[Unit]
Description=Codex Pocket schedule

[Timer]
{timing}
AccuracySec=1s

[Install]
WantedBy=timers.target
"""

ROOT = Path.home() / ".local/state/codex-pocket"


def script_key(rule_id):
    return hashlib.sha256(rule_id.encode()).hexdigest()[:32]


def absolute(value):
    return isinstance(value, str) and len(value) <= 4096 and not any(c in value for c in "\0\r\n") and Path(value).is_absolute()


def script_timing(schedule):
    kind = schedule["type"]
    if kind == "manual":
        return None, None
    if kind == "interval":
        minutes = schedule.get("minutes")
        if type(minutes) is not int or not 1 <= minutes <= 1440:
            raise ValueError("运行间隔应为 1 至 1440 分钟。")
        return None, f"OnActiveSec={minutes}min\nOnUnitInactiveSec={minutes}min"
    if kind == "once":
        if type(schedule.get("at")) is not int:
            raise ValueError("单次时间应为毫秒时间戳。")
        value = datetime.fromtimestamp(schedule["at"] / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    else:
        zone = schedule.get("timezone", "")
        if not re.fullmatch(r"[A-Za-z0-9_+/-]+", zone):
            raise ValueError("SSH 定时要求有效的 IANA 时区。")
        if kind == "hourly":
            minute = schedule.get("minute")
            if type(minute) is not int or not 0 <= minute <= 59:
                raise ValueError("分钟无效。")
            value = f"*-*-* *:{minute:02}:00 {zone}"
        elif kind in ("daily", "weekly") and re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", schedule.get("time", "")):
            prefix = ""
            if kind == "weekly":
                days = schedule.get("days", [])
                if not days or not all(type(day) is int and 0 <= day <= 6 for day in days):
                    raise ValueError("请选择有效的星期。")
                prefix = ",".join(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day] for day in sorted(set(days))) + " "
            value = f"{prefix}*-*-* {schedule['time']}:00 {zone}"
        else:
            raise ValueError("SSH 脚本支持手动、间隔、每小时、每天、每周和单次。")
    return value, "OnCalendar=" + value + "\nPersistent=true"


def register_script(data, source, expected_key=None):
    rule_id, name, cwd, entry = (data.get(key) for key in ("id", "name", "cwd", "entry"))
    if not isinstance(rule_id, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}", rule_id):
        raise ValueError("请为脚本设置稳定的 ID，只使用字母、数字、下划线和连字符。")
    key = script_key(rule_id)
    if expected_key and expected_key != key:
        raise ValueError("脚本规则 ID 与保存位置不一致。")
    if not isinstance(name, str) or not name.strip() or len(name) > 200 or not absolute(cwd):
        raise ValueError("请填写名称和绝对工作目录。")
    if not isinstance(entry, str) or not entry.strip() or len(entry) > 4096 or any(c in entry for c in "\0\r\n"):
        raise ValueError("请填写 Python 脚本路径或 -m 模块名。")
    if entry.startswith("-") and not re.fullmatch(r"-m [A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*", entry, re.ASCII):
        raise ValueError("Python 模块入口格式为 -m package.module。")
    args, python = data.get("args", []), data.get("python")
    if not isinstance(args, list) or len(args) > 80 or any(not isinstance(arg, str) or "\0" in arg or len(arg) > 2000 for arg in args):
        raise ValueError("Python 参数无效。")
    if python and (not absolute(python) or not os.access(python, os.X_OK)):
        raise ValueError("Python 解释器必须是远端可执行文件的绝对路径。")
    wake_session = data.get("wakeSessionId")
    if wake_session and (not isinstance(wake_session, str) or not re.fullmatch(r"[\w:-]{1,128}", wake_session, re.ASCII)):
        raise ValueError("唤醒会话 ID 无效。")
    source_session = data.get("sourceSessionId")
    source_message = data.get("sourceMessageId")
    source_host = data.get("sourceHostId")
    source_directory = data.get("sourceDirectory")
    for value in (source_session, source_message, source_host):
        if value and (not isinstance(value, str) or not re.fullmatch(r"[\w:-]{1,128}", value, re.ASCII)):
            raise ValueError("监控来源 ID 无效。")
    if source_directory and not absolute(source_directory):
        raise ValueError("来源会话目录必须为绝对路径。")
    heartbeat_seconds = data.get("heartbeatSeconds")
    if heartbeat_seconds is not None and (type(heartbeat_seconds) is not int or not 5 <= heartbeat_seconds <= 86400):
        raise ValueError("心跳周期应为 5 至 86400 秒。")
    observer = data.get("observer")
    schedule = data.get("schedule") or {"type": "manual"}
    calendar, timing = script_timing(schedule)
    enabled = data.get("enabled") is not False
    revision = data.get("revision")
    if type(revision) is not int:
        revision = timestamp()
    registration = dict(id=rule_id, name=name.strip(), schedule=schedule, cwd=cwd, entry=entry, args=args,
                        python=python, wakeSessionId=wake_session, enabled=enabled, revision=revision)
    runner = Schedule(key)
    previous = read_json(runner.config, {})
    description = data.get("description", previous.get("registration", {}).get("description"))
    if description:
        if not isinstance(description, str) or len(description) > 1000:
            raise ValueError("用途说明最多 1000 字。")
        registration["description"] = description
    workspace_id = data.get("workspaceId", previous.get("registration", {}).get("workspaceId"))
    if workspace_id:
        if not isinstance(workspace_id, str) or not re.fullmatch(r"[\w:-]{1,128}", workspace_id, re.ASCII):
            raise ValueError("工作区 ID 无效。")
        if previous.get("registration", {}).get("workspaceId") not in (None, workspace_id):
            raise ValueError("此监控器已经登记在其他工作区。")
        registration["workspaceId"] = workspace_id
    for field, value in (("sourceSessionId", source_session), ("sourceMessageId", source_message),
                         ("sourceHostId", source_host), ("sourceDirectory", source_directory), ("heartbeatSeconds", heartbeat_seconds)):
        value = value if value is not None else previous.get("registration", {}).get(field)
        if value is not None:
            registration[field] = value
    if previous and (not previous.get("registration") or previous.get("observer") != observer):
        raise ValueError("此 ID 已由其他自动化使用，请另选 ID。")
    if observer:
        if observer not in ("nnpd", "json", "systemd", "process") or schedule["type"] != "manual":
            raise ValueError("现有后台任务只能注册为只读观察。")
        if observer == "json" and not absolute(entry):
            raise ValueError("状态 JSON 必须使用远端绝对路径。")
        if observer == "nnpd" and not (Path(cwd) / "agent/manage.py").is_file():
            raise ValueError("未找到 NNPD 实验调度入口 agent/manage.py。")
        if observer in ("systemd", "process"):
            if observer == "systemd" and not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,239}\.service", entry):
                raise ValueError("请输入完整的 systemd 用户服务名，例如 blender-monitor.service。")
            former = previous.get("registration", {})
            for field in ("reportPath", "scriptPath"):
                value = data.get(field, former.get(field))
                if value and not absolute(value):
                    raise ValueError("状态文件和脚本必须使用远端绝对路径。")
                if value:
                    registration[field] = value
            heartbeat_field = data.get("heartbeatField", former.get("heartbeatField"))
            if heartbeat_field:
                if not registration.get("reportPath") or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", heartbeat_field):
                    raise ValueError("请填写状态 JSON 中的心跳字段名。")
                registration["heartbeatField"] = heartbeat_field
            if observer == "process":
                pid = data.get("pid")
                if type(pid) is not int or not 1 <= pid <= 2**31 - 1 or not absolute(entry):
                    raise ValueError("请填写进程 PID 和脚本的绝对路径。")
                identity = process_identity(pid, entry)
                if not identity:
                    raise ValueError("该 PID 未运行已指定的脚本。")
                registered = former.get("processRegisteredAt") if former.get("processIdentity") == identity else None
                registration.update(pid=pid, processIdentity=identity, processRegisteredAt=registered or timestamp())
        registration["observer"] = observer
        config = dict(cwd=cwd, observer=observer, registration=registration, revision=revision)
        runs = observe_script(config)
        runner.folder.mkdir(parents=True, exist_ok=True)
        write_json(runner.config, config)
        return dict(installed=True, revision=revision, registration=registration, runs=runs, **report_heartbeat(registration))
    if not entry.startswith("-m ") and not (Path(cwd) / entry).is_file():
        raise ValueError("远端目录中找不到 Python 脚本。")
    return runner.put(dict(enabled=enabled, calendar=calendar, timing=timing, once=schedule["type"] == "once",
                           cwd=cwd, revision=revision, script=dict(entry=entry, args=args, python=python or sys.executable,
                                                                  wakeSessionId=wake_session),
                           registration=registration), source)


def list_scripts():
    output = []
    for filename in sorted((ROOT / "scheduler").glob("*/config.json")):
        try:
            record = read_json(filename, {}).get("registration")
            if record and script_key(record["id"]) == filename.parent.name:
                output.append(record)
        except (ValueError, OSError, TypeError, KeyError):
            continue
    return output[:200]


def read_small_json(path, default):
    try:
        with path.open("rb") as file:
            data = file.read(256 * 1024 + 1)
        return json.loads(data) if len(data) <= 256 * 1024 else default
    except (OSError, ValueError):
        return default


def observes_lock(filename):
    try:
        with filename.open("rb") as file:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except FileNotFoundError:
        pass
    return False


def observe_nnpd(config):
    directory = Path(config["cwd"])
    root = directory / "agent"
    batches = []
    for folder in (root / "runs").iterdir() if (root / "runs").is_dir() else []:
        if not folder.is_dir():
            continue
        batch_lock = folder / ".batch.lock"
        active = observes_lock(batch_lock) or any(observes_lock(lock) for lock in folder.glob("*/.lock"))
        log = folder / "batch.log"
        reference = log if log.is_file() else batch_lock if batch_lock.is_file() else folder
        if active or reference != folder:
            batches.append((reference.stat().st_mtime, folder, active))
    rows = []
    for modified, folder, active in sorted(batches, key=lambda batch: (batch[2], batch[0]), reverse=True)[:30]:
        series = folder.name
        plan = root / "plans" / (series + ".md")
        try:
            with plan.open(encoding="utf-8") as handle:
                state = next((line.split("：", 1)[1].strip() for line in handle if line.startswith("系列状态：")), "")
        except FileNotFoundError:
            continue
        state = state.split(" · ", 1)[0]
        status = "running" if active else "succeeded" if any(label in state for label in ("待人审阅", "已完成", "已归档")) else (
            "failed" if "失败" in state else "interrupted")
        progress = []
        for filename in sorted(folder.glob("*/progress.json"))[:24]:
            values = read_small_json(filename, {})
            if isinstance(values, dict) and type(values.get("step")) is int:
                progress.append(f"{filename.parent.name} {values['step']}/{values.get('total', '?')} 步")
        wake = read_small_json(folder / "notification.json", {})
        session_id = wake.get("thread_id") if isinstance(wake, dict) else None
        wake_state = wake.get("state") if isinstance(wake, dict) else None
        wake_detail = "已提交会话唤醒" if wake_state == "queued" else "会话唤醒待确认" if wake_state == "pending" else ""
        summary = " · ".join(filter(None, [state, "；".join(progress), wake_detail]))
        row = dict(id=str(uuid.uuid5(uuid.NAMESPACE_URL, str(folder / "batch.log"))), status=status, trigger="external", reportPath=str(plan),
                   startedAt=int(modified * 1000), directory=str(directory),
                   triggerDetail=series, resultSummary=summary[:1500])
        if isinstance(session_id, str) and re.fullmatch("[a-fA-F0-9-]{36}", session_id):
            row["sessionId"] = session_id
        rows.append(row)
    return rows


def report_heartbeat(registration):
    if not registration.get("heartbeatField"):
        return {}
    report = read_small_json(Path(registration["reportPath"]), {})
    value = report.get(registration["heartbeatField"]) if isinstance(report, dict) else None
    if type(value) is int and 0 < value <= timestamp() + 60000:
        return {"heartbeatAt": value}
    if isinstance(value, str) and len(value) <= 48:
        try:
            checked = datetime.fromisoformat(value.replace("Z", "+00:00"))
            at = int(checked.timestamp() * 1000) if checked.tzinfo is not None else None
            if at and 0 < at <= timestamp() + 60000:
                return {"heartbeatAt": at}
        except (ValueError, OverflowError):
            pass
    return {}


def process_identity(pid, script):
    proc = Path("/proc") / str(pid)
    try:
        stat = (proc / "stat").read_text().rsplit(")", 1)[1].split()
        executable = (proc / "exe").resolve(strict=True).name
        if stat[0] in ("Z", "X") or proc.stat().st_uid != os.getuid() or not re.fullmatch(r"python(?:\d+(?:\.\d+)?)?", executable):
            return None
        cwd = (proc / "cwd").resolve(strict=True)
        arguments = (proc / "cmdline").read_bytes().split(b"\0")
        if not any(argument and (cwd / os.fsdecode(argument)).resolve() == Path(script).resolve() for argument in arguments[1:]):
            return None
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        return f"{boot}:{stat[19]}"
    except (OSError, IndexError, RuntimeError):
        return None


def observed_row(registration, **details):
    for src, dest in (("wakeSessionId", "sessionId"), ("reportPath", "reportPath")):
        if registration.get(src):
            details[dest] = registration[src]
    return [details]


class MissingService(RuntimeError):
    pass


def observe_systemd(registration):
    unit = registration["entry"]
    fields = "LoadState,ActiveState,SubState,Result,ExecMainStartTimestamp,ExecMainExitTimestamp,ExecMainStatus"
    output = systemctl("--timestamp=unix", "show", "--property=" + fields, "--", unit)
    state = dict(line.split("=", 1) for line in output.splitlines() if "=" in line)
    if state.get("LoadState") == "not-found":
        raise MissingService("找不到 systemd 用户服务 " + unit + "。")
    if state.get("LoadState") != "loaded":
        raise RuntimeError("无法读取 systemd 用户服务 " + unit + "。")
    start = state.get("ExecMainStartTimestamp", "")
    if not re.fullmatch(r"@\d+", start):
        return []
    finish = state.get("ExecMainExitTimestamp", "")
    active, substate, result = (state.get(key) for key in ("ActiveState", "SubState", "Result"))
    if active in ("activating", "reloading", "deactivating") or (active == "active" and substate != "exited"):
        status, summary = ("queued", "等待服务启动") if active == "activating" else ("running", "后台服务正在运行")
    elif active == "failed" or (result and result != "success"):
        status, summary = "failed", "后台服务异常退出" + (" · " + result if result else "")
    else:
        status, summary = "succeeded", "后台服务已正常退出"
    row = dict(id="service", status=status, startedAt=int(start[1:]) * 1000, triggerDetail=unit, resultSummary=summary)
    if status in ("failed", "succeeded") and re.fullmatch(r"@\d+", finish):
        row["finishedAt"] = int(finish[1:]) * 1000
        exit_status = state.get("ExecMainStatus", "")
        if exit_status.isdecimal():
            row["exitCode"] = int(exit_status)
    return observed_row(registration, **row)


def observe_script(config):
    if config["observer"] == "nnpd":
        return observe_nnpd(config)
    if config["observer"] == "systemd":
        return observe_systemd(config["registration"])
    if config["observer"] == "process":
        record = config["registration"]
        running = record["processIdentity"] == process_identity(record["pid"], record["entry"])
        return observed_row(record, id="process", status="running" if running else "interrupted",
                            startedAt=record["processRegisteredAt"], triggerDetail=f"PID {record['pid']}",
                            resultSummary="监视器正在运行" if running else "已登记的进程已退出")
    report = read_small_json(Path(config["registration"]["entry"]), None)
    if report is None and not Path(config["registration"]["entry"]).exists():
        return []
    if not isinstance(report, dict) or not isinstance(report.get("runs"), list):
        raise RuntimeError("未读到有效的后台任务状态 JSON。")
    return report["runs"][:30]


class Schedule:
    def __init__(self, key):
        if not re.fullmatch("[a-f0-9]{32}", key):
            raise ValueError("SSH 自动化 ID 无效。")
        self.key = key
        self.folder = ROOT / "scheduler" / key
        self.units = Path.home() / ".config/systemd/user"
        self.service_unit = "codex-pocket-" + key + ".service"
        self.timer_unit = "codex-pocket-" + key + ".timer"
        self.config = self.folder / "config.json"
        self.history = self.folder / "history.json"
        self.manual = self.folder / "manual.json"
        self.consumed = self.folder / "once.json"

    def active(self):
        return systemctl("show", "--value", "-p", "ActiveState", self.service_unit, check=False) in (
            "active", "activating", "deactivating", "reloading",
        )

    def status(self, running=None):
        config = read_json(self.config, {})
        registration = config.get("registration")
        heartbeat = read_json(self.folder / "heartbeat.json", {}).get("at")
        metadata = {"heartbeatAt": heartbeat} if type(heartbeat) is int else {}
        if config.get("observer"):
            return {**metadata, **report_heartbeat(registration), "installed": True, "revision": config.get("revision"),
                    "registration": registration, "runs": observe_script(config)}
        runs = read_json(self.history, [])
        active = self.active() if running is None and config and any(run["status"] == "running" for run in runs) else running
        for run in runs:
            if run["status"] == "running" and not active:
                run.update(status="interrupted", finishedAt=timestamp(), error="远端服务在运行结束前停止。")
                for task in run.get("workflow", {}).get("tasks", []):
                    if task["status"] in ("queued", "running"):
                        task.update(status="cancelled", finishedAt=run["finishedAt"])
        consumed = config.get("once") and read_json(self.consumed, None) == config.get("calendar")
        pending = read_json(self.manual, {})
        return {**metadata, "installed": bool(config), "consumed": bool(consumed), "runs": runs[:20],
                "pendingId": pending.get("id"), "revision": config.get("revision"), "registration": registration}

    def put(self, data, source):
        verify_background()
        executable, search_path = (None, os.environ.get("PATH", "")) if data.get("script") else locate_codex()
        if not Path(data["cwd"]).is_dir():
            raise RuntimeError("远端执行目录不存在。")
        plan = data.get("workflow")
        if plan:
            for task in plan["tasks"]:
                if not Path(task["cwd"]).is_dir():
                    raise RuntimeError("工作流节点的执行目录不存在：" + task["title"])
        calendar = data["calendar"]
        timing = data.get("timing") if data.get("script") else "OnCalendar=" + calendar + "\nPersistent=true"
        if calendar:
            if not re.fullmatch(r"[-+*,:/ A-Za-z0-9_]+", calendar):
                raise ValueError("SSH 定时格式无效。")
            verified = subprocess.run(["systemd-analyze", "calendar", calendar], capture_output=True, encoding="utf-8", timeout=10, check=False)
            if verified.returncode:
                raise RuntimeError("远端 systemd 不支持此时间或时区。")
        self.folder.mkdir(parents=True, exist_ok=True)
        self.units.mkdir(parents=True, exist_ok=True)
        systemctl("stop", self.timer_unit, check=False)
        write_text(self.folder / "runner.py", source)
        service_file = self.units / self.service_unit
        timer_file = self.units / self.timer_unit
        write_text(service_file, SERVICE.format(key=self.key))
        if timing:
            write_text(timer_file, TIMER.format(timing=timing))
        else:
            systemctl("disable", self.timer_unit, check=False)
            timer_file.unlink(missing_ok=True)
        config = {**data, "codex": executable, "path": search_path, "codexHome": os.environ.get("CODEX_HOME")}
        write_json(self.config, {**config, "revision": None})
        systemctl("daemon-reload")
        if timing and data["enabled"]:
            systemctl("enable", "--now", self.timer_unit)
        elif timing:
            systemctl("disable", self.timer_unit)
        write_json(self.config, config)
        return self.status()

    def pause(self, revision):
        config = read_json(self.config, {})
        if not config:
            raise RuntimeError("远端规则还未安装。")
        if config.get("observer"):
            raise RuntimeError("此规则只观察现有进程。")
        if (self.units / self.timer_unit).is_file():
            systemctl("disable", "--now", self.timer_unit)
        registration = config.get("registration")
        if registration:
            registration.update(enabled=False, revision=revision)
        write_json(self.config, {**config, "enabled": False, "revision": revision})
        return self.status()

    def pause_until(self, until):
        config = read_json(self.config, {})
        if not config or config.get("observer"):
            raise RuntimeError("请选择由 Codex Pocket 调度的远端规则。")
        filename = self.folder / "pause-until.json"
        if until is None:
            filename.unlink(missing_ok=True)
        elif type(until) is int:
            write_json(filename, until)
        else:
            raise ValueError("恢复时间无效。")
        return {"pauseUntil": until}

    def remove(self):
        if not self.config.exists():
            return {"installed": False, "runs": []}
        if read_json(self.config, {}).get("observer"):
            self.config.unlink()
            (self.folder / "heartbeat.json").unlink(missing_ok=True)
            return {"installed": False, "runs": []}
        if (self.units / self.timer_unit).is_file():
            systemctl("disable", "--now", self.timer_unit)
        if self.active():
            raise RuntimeError("远端仍有运行正在结束，请稍后移除。")
        previous = self.status()
        (self.units / self.service_unit).unlink(missing_ok=True)
        (self.units / self.timer_unit).unlink(missing_ok=True)
        systemctl("daemon-reload")
        self.config.unlink(missing_ok=True)
        self.manual.unlink(missing_ok=True)
        return {**previous, "installed": False}

    def request(self, run_id):
        if not re.fullmatch("[a-f0-9-]{36}", run_id):
            raise ValueError("运行 ID 无效。")
        if not self.config.exists():
            raise RuntimeError("远端规则还未安装。")
        if read_json(self.config, {}).get("observer"):
            raise RuntimeError("此规则只观察现有进程。")
        with (self.folder / "request.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if self.active() or self.manual.exists():
                raise RuntimeError("远端已有等待或正在执行的运行。")
            write_json(self.manual, {"id": run_id, "scheduledAt": timestamp()})
            try:
                systemctl("start", "--no-block", self.service_unit)
            except Exception:
                self.manual.unlink(missing_ok=True)
                raise
        return {"runId": run_id}

    def run(self):
        config = read_json(self.config, {})
        if not config:
            return
        with (self.folder / "request.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            manual = read_json(self.manual, None)
            self.manual.unlink(missing_ok=True)
        history = self.status(running=False)
        paused = read_json(self.folder / "pause-until.json", 0)
        if not manual and type(paused) is int and paused > timestamp():
            if config.get("once"):
                write_json(self.consumed, config["calendar"])
            return
        if not manual and (not config["enabled"] or history["consumed"]):
            return
        run = {**(manual or {"id": str(uuid.uuid4()), "scheduledAt": timestamp()}),
               "trigger": "manual" if manual else "schedule", "status": "running",
               "startedAt": timestamp(), "calendar": config["calendar"], "directory": config["cwd"]}
        runs = [run, *history["runs"]][:50]
        write_json(self.history, runs)
        if not manual and config.get("once"):
            write_json(self.consumed, config["calendar"])

        def interrupted(_signal, _frame):
            raise KeyboardInterrupt()

        signal.signal(signal.SIGTERM, interrupted)
        try:
            plan = config.get("workflow")
            if config.get("script"):
                run.update(run_python(config))
            elif plan:
                self.run_workflow(config, plan, run, runs)
            else:
                def session_found(session):
                    run["sessionId"] = session
                    write_json(self.history, runs)

                run.update(run_codex(config, config, session_found))
                run.pop("resultSummary", None)
        except KeyboardInterrupt:
            run.update(status="interrupted", error="远端服务已停止。")
            for task in run.get("workflow", {}).get("tasks", []):
                if task["status"] in ("queued", "running"):
                    task.update(status="cancelled", finishedAt=timestamp())
        except Exception as error:
            run.update(status="failed", error=str(error)[:1500])
        finally:
            run["finishedAt"] = timestamp()
            write_json(self.history, runs)

    def run_workflow(self, config, plan, run, runs):
        run["workflow"] = {key: plan[key] for key in ("workflowId", "title", "workspaceId", "hostId", "hostAlias", "directory")}
        run["workflow"]["taskId"] = plan.get("taskId")
        states = {task["id"]: {key: task[key] for key in ("id", "title", "dependencies")}
                  for task in plan["tasks"]}
        for task in plan["tasks"]:
            states[task["id"]].update(status="queued", executionHostId=plan["hostId"],
                                      executionDirectory=task["cwd"], deliverables=task.get("deliverables", []))
        run["workflow"]["tasks"] = list(states.values())
        write_json(self.history, runs)
        lock = Lock()
        waiting = {task["id"]: task for task in plan["tasks"]}
        active = {}
        limit = max(1, min(plan["concurrency"], 8))

        def worker(task, upstream):
            def session_found(session):
                with lock:
                    states[task["id"]]["sessionId"] = session
                    write_json(self.history, runs)

            context = [task["prompt"]]
            if task.get("handoff") == "outputs":
                brief = []
                for prior in upstream:
                    parts = [prior["title"] + " · " + prior["executionDirectory"], prior.get("resultSummary", "")]
                    parts.extend(prior["deliverables"])
                    brief.append("\n".join(filter(None, parts)))
                context.append(handoff_context("前置交付（路径相对于各自执行目录）", brief))
            if task.get("deliverables"):
                context.append("交付路径\n" + "\n".join(task["deliverables"]))
            return run_codex(config, {**task, "prompt": "\n\n".join(filter(None, context))}, session_found)

        with ThreadPoolExecutor(max_workers=limit) as pool:
            while waiting or active:
                removed_blocking = False
                for key, task in list(waiting.items()):
                    upstream = [states[dependency] for dependency in task["dependencies"]]
                    if any(prior["status"] in ("failed", "blocked", "cancelled") for prior in upstream):
                        with lock:
                            states[key].update(status="blocked", finishedAt=timestamp(), error="等待前置任务成功。")
                            write_json(self.history, runs)
                        del waiting[key]
                        removed_blocking = True
                    elif len(active) < limit and all(prior["status"] == "completed" for prior in upstream):
                        with lock:
                            states[key].update(status="running", startedAt=timestamp())
                            write_json(self.history, runs)
                        active[pool.submit(worker, task, upstream)] = key
                        del waiting[key]
                if not active:
                    if not waiting:
                        break
                    if removed_blocking:
                        continue
                    raise RuntimeError("工作流包含无法满足的依赖。")
                finished, _unfinished = wait(active, return_when=FIRST_COMPLETED)
                for future in finished:
                    key = active.pop(future)
                    try:
                        result = future.result()
                    except Exception as error:
                        result = {"status": "failed", "error": str(error)[:1500]}
                    if result["status"] == "succeeded":
                        result["status"] = "completed"
                    with lock:
                        states[key].update(result, finishedAt=timestamp())
                        write_json(self.history, runs)
        failed = [task for task in states.values() if task["status"] != "completed"]
        run["status"] = "failed" if failed else "succeeded"
        if failed:
            run["error"] = ", ".join(task["title"] for task in failed)[:500] + " 未完成。"


def run_codex(config, task, session_found):
    env = {**os.environ, "PATH": config["path"]}
    if config.get("codexHome"):
        env["CODEX_HOME"] = config["codexHome"]
    argv = codex_exec_arguments(config["codex"])
    if task.get("sessionId"):
        argv.append("resume")
    argv += ["--json", "--skip-git-repo-check"]
    argv += pocket_mcp_arguments(config.get("workspaceId"), False, env)
    if task.get("model"):
        argv += ["--model", task["model"]]
    if task.get("effort"):
        argv += ["-c", "model_reasoning_effort=" + json.dumps(task["effort"])]
    argv.append("--")
    if task.get("sessionId"):
        argv.append(task["sessionId"])
    argv.append("-")
    error = None
    completed = False
    usage = {}
    turn_id = None
    output = ""
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as prompt:
        prompt.write(task["prompt"])
        prompt.seek(0)
        with subprocess.Popen(argv, cwd=task["cwd"], env=env, stdin=prompt, stdout=subprocess.PIPE,
                              encoding="utf-8", errors="replace") as codex:
            for line in codex.stdout:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if entry.get("type") == "thread.started" and isinstance(entry.get("thread_id"), str):
                    session_found(entry["thread_id"])
                elif entry.get("type") == "item.completed" and entry.get("item", {}).get("type") == "agent_message":
                    value = entry["item"].get("text")
                    if isinstance(value, str):
                        output = value
                elif entry.get("type") == "turn.completed":
                    completed = True
                    turn_id = entry.get("turn_id") if isinstance(entry.get("turn_id"), str) else None
                    raw_usage = entry.get("usage")
                    if isinstance(raw_usage, dict):
                        for raw, name in (("input_tokens", "inputTokens"), ("output_tokens", "outputTokens"),
                                          ("cached_input_tokens", "cachedInputTokens"), ("reasoning_output_tokens", "reasoningOutputTokens")):
                            if isinstance(raw_usage.get(raw), int):
                                usage[name] = raw_usage[raw]
                elif entry.get("type") in ("error", "turn.failed"):
                    detail = entry.get("error") or entry
                    error = detail.get("message") if isinstance(detail, dict) else str(detail)
            exit_code = codex.wait()
    result = {"resultSummary": output[-1500:]} if output else {}
    if turn_id:
        result["turnId"] = turn_id
    if "inputTokens" in usage and "outputTokens" in usage:
        result["usage"] = {**usage, "totalTokens": usage["inputTokens"] + usage["outputTokens"]}
    if not exit_code and completed:
        return {**result, "status": "succeeded"}
    return {**result, "status": "failed", "error": str(error or f"Codex 未完成，退出码 {exit_code}。")[:1500]}


def run_python(config):
    spec = config["script"]
    entry = spec["entry"]
    command = [spec["python"], "-u"]
    command.extend(["-m", entry[3:]] if entry.startswith("-m ") else ["--", str(Path(config["cwd"]) / entry)])
    command.extend(spec["args"])
    env = dict(os.environ)
    env["PATH"] = config["path"]
    if spec.get("wakeSessionId"):
        env["CODEX_THREAD_ID"] = spec["wakeSessionId"]
    output = b""
    with subprocess.Popen(command, cwd=config["cwd"], env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        for chunk in iter(lambda: process.stdout.read(8192), b""):
            output = (output + chunk)[-8192:]
        exit_code = process.wait()
    tail = output.decode("utf-8", errors="replace").strip()[-4000:]
    result = dict(status="failed" if exit_code else "succeeded", exitCode=exit_code)
    if tail:
        result["resultSummary"] = tail
    if spec.get("wakeSessionId"):
        result["sessionId"] = spec["wakeSessionId"]
    if exit_code:
        result["error"] = f"Python 退出码 {exit_code}。"
    return result


def cli(operation, args):
    if operation == "list":
        return list_scripts()
    if operation == "register" and len(args) == 1:
        source = Path(__file__).read_text(encoding="utf-8")
        with Path(args[0]).open(encoding="utf-8") as handle:
            data = json.load(handle)
        if os.environ.get("POCKET_SOURCE_SESSION_ID"):
            data.setdefault("sourceSessionId", os.environ["POCKET_SOURCE_SESSION_ID"])
        return register_script(data, source)
    if operation == "heartbeat" and len(args) == 1:
        runner = Schedule(script_key(args[0]))
        if read_json(runner.config, {}).get("registration", {}).get("id") != args[0]:
            raise ValueError("此监控器尚未登记。")
        at = timestamp()
        write_json(runner.folder / "heartbeat.json", {"at": at})
        return {"heartbeatAt": at}
    if operation == "watch-nnpd" and len(args) == 1:
        cwd = str(Path(args[0]).resolve())
        return register_script(dict(id="nnpd-" + script_key(cwd), name="NNPD 实验调度", cwd=cwd, entry="-m agent.manage", observer="nnpd"), "")
    raise ValueError("用法：automation.py list | register RULE.json | heartbeat RULE_ID | watch-nnpd PROJECT_DIR")


def main():
    os.umask(0o077)
    if len(sys.argv) > 1 and sys.argv[1] in ("list", "register", "heartbeat", "watch-nnpd"):
        print(json.dumps(cli(sys.argv[1], sys.argv[2:]), ensure_ascii=False))
        return
    operation, key = sys.argv[1:3]
    schedule = Schedule(key)
    if operation == "run":
        schedule.run()
        return
    data = json.loads(sys.argv[3])
    if operation == "put":
        if data.get("script") or data.get("registration") or data.get("observer"):
            raise ValueError("请用 script-put 注册 Python 自动化。")
        result = schedule.put(data, sys.argv[4])
    elif operation == "script-put":
        result = register_script(data, sys.argv[4], key)
    elif operation == "install-cli":
        ROOT.mkdir(parents=True, exist_ok=True)
        write_text(ROOT / "automation.py", sys.argv[4])
        result = {"filename": str(ROOT / "automation.py")}
    elif operation == "list-scripts":
        result = list_scripts()
    elif operation == "script-statuses":
        result = []
        for script_id in data["ids"]:
            try:
                result.append({"snapshot": Schedule(script_key(script_id)).status()})
            except MissingService as error:
                result.append({"serviceMissing": True, "error": str(error)})
            except Exception as error:
                result.append({"error": str(error)[:800] or "无法读取监控状态。"})
    elif operation == "remove":
        result = schedule.remove()
    elif operation == "manual":
        result = schedule.request(data["runId"])
    elif operation == "status":
        config = read_json(schedule.config, {})
        if config.get("codex") and not config.get("script") and not config.get("observer"):
            refresh_runner(schedule.folder / "runner.py", sys.argv[4])
        result = schedule.status()
    elif operation == "pause":
        result = schedule.pause(data["revision"])
    elif operation == "pause-until":
        result = schedule.pause_until(data.get("until"))
    elif operation == "timezone":
        zone = os.environ.get("TZ") or ""
        if not zone:
            candidate = str(Path("/etc/localtime").resolve())
            zone = candidate.partition("/zoneinfo/")[2]
        if not zone and Path("/etc/timezone").is_file():
            zone = Path("/etc/timezone").read_text(encoding="utf-8").strip()
        result = {"zone": zone or None}
    else:
        raise ValueError("未知 SSH 自动化操作。")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
