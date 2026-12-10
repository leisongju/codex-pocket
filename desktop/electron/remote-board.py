"""Persistent headless execution of a single Pocket board handoff on Linux."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import threading

from scheduler_support import codex_exec_arguments, pocket_mcp_arguments, handoff_context, locate_codex, read_json, refresh_runner, systemctl, timestamp, verify_background, write_json, write_text


REVIEW_PROTOCOL = 2
REPORT_LIMIT = 32 * 1024
SESSION_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")


def git(directory, *arguments):
    return subprocess.run(["git", *arguments], cwd=directory, capture_output=True,
                          check=True, text=True, timeout=90).stdout.strip()

def check_key(text):
    text = re.sub(r"^(?:[-*+]\s+|\d+[.)、]\s*)", "", text.strip())
    text = re.sub(r"^\[[ xX]\]\s*", "", text)
    return re.sub(r"\s+", "", text.rstrip("。.!！?？;；")).lower()


def covers_acceptance(card, checks):
    criteria = card.get("acceptanceCriteria")
    if criteria is None:
        keys = {check_key(check["criterion"]) for check in checks if check["evidence"].strip()}
        required = set(card.get("requiredCheckKeys", []))
        return required.issubset(keys) and (bool(required) or not card.get("acceptance") or bool(keys))
    for requirement in criteria:
        if not any(check_key(check["criterion"]) == requirement["key"] and check["evidence"].strip() and
                   ("criterionId" not in check or check.get("criterionId") == requirement["id"] and
                    (check.get("evidenceRef") or "").strip()) for check in checks):
            return False
    return bool(criteria) or not card.get("acceptance")


def parse_work_report(contents):
    try:
        if len(contents) > REPORT_LIMIT:
            return None
        report = json.loads(contents)
        if not isinstance(report, dict) or report.get("outcome") not in ("completed", "blocked"):
            return None
        if not isinstance(report.get("summary"), str) or not report["summary"].strip():
            return None
        checks = report.get("checks")
        if not isinstance(checks, list) or len(checks) > 40 or not isinstance(report.get("deliverables"), list):
            return None
        for check in checks:
            if (not isinstance(check, dict) or not isinstance(check.get("criterion"), str) or not check["criterion"].strip() or
                    not isinstance(check.get("evidence"), str) or not isinstance(check.get("passed"), bool) or
                    "criterionId" not in check or "evidenceRef" not in check or
                    (check["evidenceRef"] is not None and not isinstance(check["evidenceRef"], str)) or
                    (check["criterionId"] is not None and not (
                        isinstance(check["criterionId"], str) and re.fullmatch(r"acceptance-[a-f0-9]{16}", check["criterionId"])))):
                return None
        return report
    except (ValueError, RecursionError):
        return None


def read_work_report(filename):
    try:
        with os.fdopen(os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_size <= REPORT_LIMIT:
                return parse_work_report(stream.read(REPORT_LIMIT + 1))
    except OSError:
        return None


def find_rollout(home, session_id):
    if not SESSION_ID.fullmatch(session_id):
        return None
    sessions = home / "sessions"
    files = list(sessions.glob("*/*/*/rollout-*-" + session_id + ".jsonl"))
    return files[0] if len(files) == 1 else None


def rollout_turn(filename, start, prompt):
    # Some versions of exec --json emit turn.completed with usage only. Match
    # this invocation's exact user message in the new portion of its rollout.
    # Do not substitute the latest turn of a resumed or concurrently used chat.
    candidates = set()
    current = None
    try:
        with filename.open("rb") as log:
            tail = max(start, log.seek(0, os.SEEK_END) - 4 * 1024 * 1024)
            log.seek(tail)
            if tail > start:
                log.readline()
            for line in log:
                try:
                    event = json.loads(line)
                except (UnicodeDecodeError, ValueError):
                    continue
                payload = event.get("payload") or {}
                kind = payload.get("type")
                if event.get("type") == "turn_context" or event.get("type") == "event_msg" and kind in ("task_started", "turn_started"):
                    if isinstance(payload.get("turn_id"), str):
                        current = payload["turn_id"]
                elif event.get("type") == "event_msg" and kind == "user_message" and payload.get("message") == prompt:
                    turn = payload.get("turn_id") or current
                    if isinstance(turn, str):
                        candidates.add(turn)
    except OSError:
        return None
    return next(iter(candidates)) if len(candidates) == 1 else None


def work_directory(card):
    origin = Path(card["directory"])
    if not card.get("isolate"):
        return origin
    target = Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state"))) / "codex-pocket/worktrees" / card["id"]
    branch = "pocket/task-" + card["id"]
    if target.exists():
        if git(origin, "rev-parse", "--path-format=absolute", "--git-common-dir") != git(target, "rev-parse", "--path-format=absolute", "--git-common-dir") or git(target, "branch", "--show-current") != branch:
            raise ValueError("独立工作目录与卡片仓库不匹配。")
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        if git(origin, "branch", "--list", branch):
            git(origin, "worktree", "add", "--quiet", str(target), branch)
        else:
            git(origin, "worktree", "add", "--quiet", "-b", branch, str(target), "HEAD")
    preferred = target / git(origin, "rev-parse", "--show-prefix")
    return preferred if preferred.is_dir() else target


class BoardRun:
    def __init__(self, key):
        if not re.fullmatch("[a-f0-9]{32}", key):
            raise ValueError("SSH 队列标识无效。")
        self.key = key
        self.root = Path.home() / ".local/state/codex-pocket/board"
        self.directory = self.root / key
        self.units = Path.home() / ".config/systemd/user"
        self.unit_name = "codex-pocket-board-" + key
        self.unit = self.unit_name + ".service"
        self.timer = self.unit_name + ".timer"
        self.state = self.directory / "state.json"
        self.approved = self.directory / "approved.json"

    def put(self, batch, source, support):
        verify_background()
        executable, path = locate_codex()
        cards = batch["cards"]
        version = batch.get("version", 1)
        if version not in (1, REVIEW_PROTOCOL):
            raise ValueError("此 SSH 服务不支持该批次版本。")
        if not 1 <= len(cards) <= 30:
            raise ValueError("请选择 1 至 30 张待派发任务。")
        if any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", card["id"]) or
               not Path(card["directory"]).is_absolute() or not Path(card["directory"]).is_dir() for card in cards):
            raise ValueError("卡片需要有效的远端工作目录。")
        seen = set()
        for card in cards:
            if card["id"] in seen or not set(card["dependencies"]).issubset(seen):
                raise ValueError("SSH 卡片依赖无效。")
            seen.add(card["id"])

        self.directory.mkdir(parents=True, exist_ok=True)
        self.units.mkdir(parents=True, exist_ok=True)
        with (self.directory / "install.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if (self.directory / "canceled.json").exists():
                raise RuntimeError("此 SSH 队列已撤回。")
            digest = hashlib.sha256(json.dumps(batch, sort_keys=True).encode()).hexdigest()
            previous = read_json(self.directory / "batch.json", None)
            if previous and previous["digest"] != digest:
                raise ValueError("SSH 队列标识已被使用。")
            if not previous:
                config = {"codex": executable, "path": path, "codexHome": os.environ.get("CODEX_HOME"), "workspaceId": batch.get("workspaceId"),
                          "digest": digest, "cards": cards, "version": version}
                write_json(self.directory / "batch.json", config)
            if not self.state.exists():
                write_json(self.state, {card["id"]: {"status": "queued", "executionId": card["executionId"]} for card in cards})
            write_text(self.directory / "runner.py", source)
            write_text(self.directory / "scheduler_support.py", support)
            entry = f'%h/.local/state/codex-pocket/board/{self.key}/runner.py'
            write_text(self.units / self.unit, f"""[Unit]
Description=Codex Pocket board handoff

[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/bin/env python3 "{entry}" run {self.key}
TimeoutStartSec=24h
""")
            write_text(self.units / self.timer, """[Timer]
OnCalendar=*-*-* *:*:00,30
Persistent=true
AccuracySec=2s

[Install]
WantedBy=timers.target
""")
            systemctl("daemon-reload")
            systemctl("enable", "--now", self.timer)
            systemctl("start", "--no-block", self.unit)
            write_json(self.directory / "installed.json", True)
        return self.status()

    def status(self):
        installed = read_json(self.directory / "installed.json", False)
        cards = read_json(self.state, {})
        return {"installed": installed, "cards": cards, "approved": read_json(self.approved, {})}

    def approve(self, receipts):
        if not isinstance(receipts, list) or not 1 <= len(receipts) <= 30:
            raise ValueError("SSH 验收回执无效。")
        with (self.directory / "install.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            config = read_json(self.directory / "batch.json", {})
            if config.get("version") != REVIEW_PROTOCOL or (self.directory / "canceled.json").exists():
                raise ValueError("此批次不接受新的验收回执。")
            states = read_json(self.state, {})
            approved = read_json(self.approved, {})
            for receipt in receipts:
                card_id = receipt["id"]
                state = states.get(card_id, {})
                if state.get("status") != "review" or not all(state.get(key) == receipt.get(key)
                        for key in ("executionId", "sessionId", "turnId")):
                    raise ValueError("验收与远端执行回执不匹配。")
                approved[card_id] = state["executionId"]
            write_json(self.approved, approved)
            systemctl("start", "--no-block", self.unit)
        return self.status()

    def cancel(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        with (self.directory / "install.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            write_json(self.directory / "canceled.json", True)
            systemctl("disable", "--now", self.timer, check=False)
            if read_json(self.directory / "batch.json", None):
                systemctl("stop", self.unit)
            states = read_json(self.state, {})
            for state in states.values():
                if state["status"] in ("queued", "running"):
                    state.update(status="canceled", finishedAt=timestamp())
                    state.pop("waitingFor", None)
                    state.pop("waitingReason", None)
            if states:
                write_json(self.state, states)
        return self.status()

    def canceled_card(self, card):
        canceled = read_json(self.directory / "canceled-cards.json", {})
        return canceled.get(card["id"]) == card["executionId"]

    def cancel_card(self, receipt):
        with (self.directory / "install.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            batch = read_json(self.directory / "batch.json", {})
            card = next((entry for entry in batch.get("cards", [])
                         if entry["id"] == receipt.get("id") and entry["executionId"] == receipt.get("executionId")), None)
            if not card:
                raise ValueError("远端任务与本次执行标识不匹配。")
            state = read_json(self.state, {}).get(card["id"], {})
            if state.get("status") == "running" and not state.get("individualStop"):
                raise ValueError("该任务由旧版 SSH 常驻进程启动，可打开会话查看或撤回整批。")
            canceled_file = self.directory / "canceled-cards.json"
            canceled = read_json(canceled_file, {})
            canceled[card["id"]] = card["executionId"]
            write_json(canceled_file, canceled)
            systemctl("start", "--no-block", self.unit, check=False)
        return self.status()

    def run(self):
        batch = read_json(self.directory / "batch.json", None)
        if not batch:
            return
        with (self.root / "dispatch.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            states = read_json(self.state, {})
            review_enabled = batch.get("version") == REVIEW_PROTOCOL
            for state in states.values():
                if state["status"] == "running":
                    state.update(status="failed", finishedAt=timestamp(), error="远端执行中断，核对已有 Codex 会话后可重新派发。")
            write_json(self.state, states)
            for card in batch["cards"]:
                state = states[card["id"]]
                if state["status"] != "queued":
                    continue
                if (self.directory / "canceled.json").exists() or self.canceled_card(card):
                    state.update(status="canceled", finishedAt=timestamp())
                else:
                    prerequisites = [(key, states[key]) for key in card["dependencies"]]
                    approved = read_json(self.approved, {}) if review_enabled and prerequisites else {}
                    pending = [(key, previous) for key, previous in prerequisites if previous["status"] != "done" and
                               not (previous["status"] == "review" and approved.get(key) == previous["executionId"])]
                    dead = next((key for key, previous in pending if not review_enabled or
                                 previous["status"] in ("failed", "canceled", "blocked")), None)
                    if dead:
                        state.update(status="blocked", finishedAt=timestamp(), error=f"前置任务未能交付 · {dead}。请核对后重新派发。")
                    elif pending:
                        state.update(waitingFor=[key for key, _ in pending], waitingReason="review" if any(
                            previous["status"] == "review" for _, previous in pending) else "dependency")
                        write_json(self.state, states)
                        continue
                    else:
                        state.update(status="running", startedAt=timestamp(), individualStop=True)
                        state.pop("waitingFor", None)
                        state.pop("waitingReason", None)
                        write_json(self.state, states)
                        try:
                            def execution_found(**fields):
                                state.update(fields)
                                write_json(self.state, states)

                            state.update(execute_card(batch, card, prerequisites, state, execution_found,
                                                      cancel_requested=lambda: self.canceled_card(card)))
                        except Exception as error:
                            state.update(status="failed", error=str(error)[:1800])
                        state["finishedAt"] = timestamp()
                state.pop("waitingFor", None)
                state.pop("waitingReason", None)
                write_json(self.state, states)
            if not any(state["status"] == "queued" for state in states.values()):
                systemctl("disable", "--now", self.timer, check=False)


def execute_card(batch, card, prereqs, state, execution_found, cancel_requested=None):
    directory = work_directory(card)
    state["directory"] = str(directory)
    env = {**os.environ, "PATH": batch["path"], **card.get("environment", {})}
    if batch.get("codexHome") and "CODEX_HOME" not in card.get("environment", {}):
        env["CODEX_HOME"] = batch["codexHome"]
    resume = card.get("resumeSessionId")
    former_directory = card.get("resumeDirectory")
    continuity = None
    if resume and former_directory and Path(former_directory).resolve() != directory.resolve():
        continuity = "实际执行目录与先前会话不一致，已在本卡当前目录新建会话。"
        resume = None
    argv = codex_exec_arguments(batch["codex"])
    if resume:
        if not SESSION_ID.fullmatch(resume):
            raise ValueError("原 Codex 会话标识无效，请核对会话后重新派发。")
        argv.append("resume")
    argv += ["--json", "--skip-git-repo-check"]
    argv += pocket_mcp_arguments(batch.get("workspaceId"), False, env)
    if card.get("model"):
        argv += ["--model", card["model"]]
    if card.get("effort"):
        argv += ["-c", "model_reasoning_effort=" + json.dumps(card["effort"])]
    if card.get("tier") in ("priority", "flex"):
        argv += ["-c", "service_tier=" + json.dumps(card["tier"])]
    upstream = []
    for key, previous in prereqs:
        upstream.append("\n".join(filter(None, [
            key,
            "Codex 会话 " + previous["sessionId"] if previous.get("sessionId") else None,
            "轮次 " + previous["turnId"] if previous.get("turnId") else None,
            previous.get("directory"), previous.get("output"),
        ])))
    started = False
    completed = False
    error = None
    canceled = threading.Event()
    output = ""
    usage = {}
    turn_id = None
    report = None
    schema = card.get("schema")
    file_report = schema and card.get("reportChannel") == "file"
    with tempfile.TemporaryDirectory() as temporary, tempfile.TemporaryFile(mode="w+", encoding="utf-8") as prompt:
        reply_instructions = None
        if schema:
            schema_path = Path(temporary) / "schema.json"
            write_json(schema_path, schema)
            if file_report:
                report_path = Path(temporary) / "task-report.json"
                reply_instructions = f"最终答复前，按 {schema_path} 将验收回执写入 {report_path}。"
            else:
                argv += ["--output-schema", str(schema_path)]
        context = [card["instructions"], card["prompt"], handoff_context("本批已完成的前置任务", upstream), continuity, reply_instructions]
        full_prompt = "\n\n".join(part for part in context if part)
        prompt.write(full_prompt)
        prompt.seek(0)
        codex_home = Path(env.get("CODEX_HOME") or Path.home() / ".codex").expanduser()
        original = find_rollout(codex_home, resume) if resume else None
        previous_size = original.stat().st_size if original else 0
        actual_session = None
        with subprocess.Popen([*argv, "--", *([resume] if resume else []), "-"], cwd=directory, env=env, stdin=prompt,
                              stdout=subprocess.PIPE, encoding="utf-8", errors="replace") as codex:
            monitor_finished = threading.Event()

            def watch_cancel():
                while not monitor_finished.wait(.25):
                    if codex.poll() is not None:
                        return
                    if cancel_requested():
                        canceled.set()
                        try:
                            codex.send_signal(signal.SIGINT)
                            if not monitor_finished.wait(6) and codex.poll() is None:
                                codex.terminate()
                        except ProcessLookupError:
                            pass
                        return

            monitor = threading.Thread(target=watch_cancel, daemon=True) if cancel_requested else None
            if monitor:
                monitor.start()
            for line in codex.stdout:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                kind = entry.get("type")
                if kind == "thread.started" and isinstance(entry.get("thread_id"), str):
                    actual_session = entry["thread_id"]
                    execution_found(sessionId=actual_session)
                elif kind == "turn.started":
                    started = True
                    if isinstance(entry.get("turn_id"), str):
                        turn_id = entry["turn_id"]
                        execution_found(turnId=turn_id)
                elif kind == "turn.completed":
                    completed = True
                    usage = entry.get("usage") or {}
                    if isinstance(entry.get("turn_id"), str):
                        turn_id = entry["turn_id"]
                elif kind == "item.completed" and entry.get("item", {}).get("type") == "agent_message":
                    value = entry["item"].get("text")
                    if isinstance(value, str):
                        output = value[:32000]
                elif kind in ("error", "turn.failed"):
                    detail = entry.get("error") or entry
                    error = detail.get("message") if isinstance(detail, dict) else str(detail)
                    if isinstance(entry.get("turn_id"), str):
                        turn_id = entry["turn_id"]
            failure = codex.wait() or not completed
            monitor_finished.set()
            if monitor:
                monitor.join(timeout=1)
        if started and actual_session and not turn_id:
            rollout = find_rollout(codex_home, actual_session)
            if rollout:
                turn_id = rollout_turn(rollout, previous_size if rollout == original else 0, full_prompt)
        if not failure and file_report:
            report = read_work_report(report_path)
    counts = {name: usage[key] for key, name in (("input_tokens", "inputTokens"), ("output_tokens", "outputTokens"),
              ("cached_input_tokens", "cachedInputTokens"), ("reasoning_output_tokens", "reasoningOutputTokens")) if isinstance(usage.get(key), int)}
    if "inputTokens" in counts and "outputTokens" in counts:
        counts["totalTokens"] = counts["inputTokens"] + counts["outputTokens"]
    result = {"output": output, "usage": counts}
    if turn_id:
        result["turnId"] = turn_id
    if continuity:
        result["continuity"] = continuity
    if canceled.is_set():
        return {**result, "status": "canceled"}
    if failure:
        return {**result, "status": "failed", "error": str(error or ("Codex 执行未完成。" if started else "Codex 未开始执行。"))[:1800]}
    if schema:
        try:
            if file_report:
                if report is None:
                    return {**result, "status": "review"}
                result["report"] = report
            else:
                report = parse_work_report(output.encode("utf-8"))
                if report is None:
                    return {**result, "output": "", "status": "review"}
                result.update(report=report, output=report["summary"])
            checks = report["checks"]
            if not isinstance(checks, list) or len(checks) > 40 or not report["summary"].strip():
                return {**result, "status": "review"}
            if report["outcome"] == "blocked" or any(check["passed"] is not True for check in checks):
                return {**result, "status": "blocked"}
            missing = not covers_acceptance(card, checks)
            if (report["outcome"] != "completed" or any(not check["criterion"].strip() or not check["evidence"].strip() for check in checks)
                    or missing):
                return {**result, "status": "review"}
        except (AttributeError, TypeError, KeyError, ValueError):
            return {**result, "status": "review"}
    return {**result, "status": "review" if card.get("review") else "done"}


def main():
    os.umask(0o077)
    operation, key = sys.argv[1:3]
    batch = BoardRun(key)
    if operation == "run":
        batch.run()
        return
    if operation == "put":
        payload = json.load(sys.stdin)
        result = batch.put(payload["batch"], payload["source"], payload["support"])
    elif operation == "status":
        result = batch.status()
        if result["installed"] and len(sys.argv) > 4:
            refresh_runner(batch.directory / "scheduler_support.py", sys.argv[4])
            refresh_runner(batch.directory / "runner.py", sys.argv[3])
    elif operation == "cancel":
        result = batch.cancel()
    elif operation == "cancel-card":
        result = batch.cancel_card(json.load(sys.stdin))
    elif operation == "approve":
        result = batch.approve(json.load(sys.stdin))
    else:
        raise ValueError("SSH 看板操作无效。")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
