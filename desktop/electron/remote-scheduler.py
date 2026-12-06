"""Codex Pocket's authenticated, per-user Linux timer runner."""

import fcntl
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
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


def codex_exec_arguments(executable, read_only):
    if read_only:
        return [executable, "exec", "--sandbox", "read-only", "-c", 'approval_policy="never"']
    return [executable, "exec", "--dangerously-bypass-approvals-and-sandbox"]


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
OnCalendar={calendar}
Persistent=true
AccuracySec=1s

[Install]
WantedBy=timers.target
"""


class Schedule:
    def __init__(self, key):
        if not re.fullmatch("[a-f0-9]{32}", key):
            raise ValueError("SSH 自动化 ID 无效。")
        self.key = key
        self.folder = Path.home() / ".local/state/codex-pocket/scheduler" / key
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
        runs = read_json(self.history, [])
        active = self.active() if running is None and config else running
        for run in runs:
            if run["status"] == "running" and not active:
                run.update(status="interrupted", finishedAt=timestamp(), error="远端服务在运行结束前停止。")
                for task in run.get("workflow", {}).get("tasks", []):
                    if task["status"] in ("queued", "running"):
                        task.update(status="cancelled", finishedAt=run["finishedAt"])
        consumed = config.get("once") and read_json(self.consumed, None) == config.get("calendar")
        pending = read_json(self.manual, {})
        return {"installed": bool(config), "consumed": bool(consumed), "runs": runs[:20],
                "pendingId": pending.get("id"), "revision": config.get("revision")}

    def put(self, data, source):
        verify_background()
        executable, search_path = locate_codex()
        if not Path(data["cwd"]).is_dir():
            raise RuntimeError("远端执行目录不存在。")
        plan = data.get("workflow")
        if plan:
            for task in plan["tasks"]:
                if not Path(task["cwd"]).is_dir():
                    raise RuntimeError("工作流节点的执行目录不存在：" + task["title"])
        if not re.fullmatch(r"[-+*,:/ A-Za-z0-9_]+", data["calendar"]):
            raise ValueError("SSH 定时格式无效。")
        verified = subprocess.run(["systemd-analyze", "calendar", data["calendar"]],
                                  capture_output=True, encoding="utf-8", timeout=10, check=False)
        if verified.returncode:
            raise RuntimeError("远端 systemd 不支持此时间或时区。")
        self.folder.mkdir(parents=True, exist_ok=True)
        self.units.mkdir(parents=True, exist_ok=True)
        systemctl("stop", self.timer_unit, check=False)
        write_text(self.folder / "runner.py", source)
        service_file = self.units / self.service_unit
        timer_file = self.units / self.timer_unit
        write_text(service_file, SERVICE.format(key=self.key))
        write_text(timer_file, TIMER.format(calendar=data["calendar"]))
        config = {**data, "codex": executable, "path": search_path, "codexHome": os.environ.get("CODEX_HOME")}
        write_json(self.config, {**config, "revision": None})
        systemctl("daemon-reload")
        if data["enabled"]:
            systemctl("enable", "--now", self.timer_unit)
        else:
            systemctl("disable", self.timer_unit)
        write_json(self.config, config)
        return self.status()

    def pause(self, revision):
        config = read_json(self.config, {})
        if not config:
            raise RuntimeError("远端规则还未安装。")
        systemctl("disable", "--now", self.timer_unit)
        write_json(self.config, {**config, "enabled": False, "revision": revision})
        return self.status()

    def remove(self):
        if not self.config.exists():
            return {"installed": False, "runs": []}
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
            if plan:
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
    argv = codex_exec_arguments(config["codex"], task.get("readOnly") is True)
    if task.get("sessionId"):
        argv.append("resume")
    argv += ["--json", "--skip-git-repo-check"]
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


def main():
    os.umask(0o077)
    operation, key = sys.argv[1:3]
    schedule = Schedule(key)
    if operation == "run":
        schedule.run()
        return
    data = json.loads(sys.argv[3])
    if operation == "put":
        result = schedule.put(data, sys.argv[4])
    elif operation == "remove":
        result = schedule.remove()
    elif operation == "manual":
        result = schedule.request(data["runId"])
    elif operation == "status":
        result = schedule.status()
    elif operation == "pause":
        result = schedule.pause(data["revision"])
    else:
        raise ValueError("未知 SSH 自动化操作。")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
