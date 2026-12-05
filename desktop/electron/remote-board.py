"""Persistent headless execution of a single Pocket board handoff on Linux."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from scheduler_support import locate_codex, read_json, systemctl, timestamp, verify_background, write_json, write_text


def git(directory, *arguments):
    return subprocess.run(["git", *arguments], cwd=directory, capture_output=True,
                          check=True, text=True, timeout=90).stdout.strip()

def check_key(text):
    text = re.sub(r"^(?:[-*+]\s+|\d+[.)、]\s*)", "", text.strip())
    text = re.sub(r"^\[[ xX]\]\s*", "", text)
    return re.sub(r"\s+", "", text.rstrip("。.!！?？;；")).lower()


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

    def put(self, batch, source, support):
        verify_background()
        executable, path = locate_codex()
        cards = batch["cards"]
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
                config = {"codex": executable, "path": path, "codexHome": os.environ.get("CODEX_HOME"),
                          "digest": digest, "cards": cards}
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
        return {"installed": installed, "cards": cards}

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
            if states:
                write_json(self.state, states)
        return self.status()

    def run(self):
        batch = read_json(self.directory / "batch.json", None)
        if not batch:
            return
        with (self.root / "dispatch.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            states = read_json(self.state, {})
            for state in states.values():
                if state["status"] == "running":
                    state.update(status="failed", finishedAt=timestamp(), error="远端执行中断，核对已有 Codex 会话后可重新派发。")
            write_json(self.state, states)
            for card in batch["cards"]:
                state = states[card["id"]]
                if state["status"] != "queued":
                    continue
                if (self.directory / "canceled.json").exists():
                    state.update(status="canceled", finishedAt=timestamp())
                else:
                    prerequisites = [(key, states[key]) for key in card["dependencies"]]
                    blocked = next((key for key, previous in prerequisites if previous["status"] != "done"), None)
                    if blocked:
                        state.update(status="blocked", finishedAt=timestamp(), error=f"前置任务尚未通过 · {blocked}。请在桌面复核后重新派发。")
                    else:
                        state.update(status="running", startedAt=timestamp())
                        write_json(self.state, states)
                        try:
                            def session_found(value):
                                state["sessionId"] = value
                                write_json(self.state, states)

                            state.update(execute_card(batch, card, prerequisites, state, session_found))
                        except Exception as error:
                            state.update(status="failed", error=str(error)[:1800])
                        state["finishedAt"] = timestamp()
                write_json(self.state, states)
            systemctl("disable", "--now", self.timer, check=False)


def execute_card(batch, card, prereqs, state, session_found):
    directory = work_directory(card)
    state["directory"] = str(directory)
    env = {**os.environ, "PATH": batch["path"], **card.get("environment", {})}
    if batch.get("codexHome") and "CODEX_HOME" not in card.get("environment", {}):
        env["CODEX_HOME"] = batch["codexHome"]
    argv = [batch["codex"], "exec", "--dangerously-bypass-approvals-and-sandbox", "--json", "--skip-git-repo-check"]
    if card.get("model"):
        argv += ["--model", card["model"]]
    if card.get("effort"):
        argv += ["-c", "model_reasoning_effort=" + json.dumps(card["effort"])]
    if card.get("tier") in ("priority", "flex"):
        argv += ["-c", "service_tier=" + json.dumps(card["tier"])]
    upstream = []
    for key, previous in prereqs:
        upstream.append("\n".join(filter(None, [
            "已完成的前置任务 · " + key,
            "Codex 会话 " + previous["sessionId"] if previous.get("sessionId") else None,
            "轮次 " + previous["turnId"] if previous.get("turnId") else None,
            previous.get("directory"), previous.get("output"),
        ])))
    started = False
    completed = False
    error = None
    output = ""
    usage = {}
    turn_id = None
    with tempfile.TemporaryDirectory() as temporary, tempfile.TemporaryFile(mode="w+", encoding="utf-8") as prompt:
        if card.get("schema"):
            schema_path = Path(temporary) / "schema.json"
            write_json(schema_path, card["schema"])
            argv += ["--output-schema", str(schema_path)]
        context = [card["instructions"], card["prompt"], "\n\n".join(upstream)]
        prompt.write("\n\n".join(part for part in context if part))
        prompt.seek(0)
        with subprocess.Popen([*argv, "--", "-"], cwd=directory, env=env, stdin=prompt,
                              stdout=subprocess.PIPE, encoding="utf-8", errors="replace") as codex:
            for line in codex.stdout:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                kind = entry.get("type")
                if kind == "thread.started" and isinstance(entry.get("thread_id"), str):
                    session_found(entry["thread_id"])
                elif kind == "turn.started":
                    started = True
                elif kind == "turn.completed":
                    completed = True
                    usage = entry.get("usage") or {}
                    turn_id = entry.get("turn_id")
                elif kind == "item.completed" and entry.get("item", {}).get("type") == "agent_message":
                    value = entry["item"].get("text")
                    if isinstance(value, str):
                        output = value[:32000]
                elif kind in ("error", "turn.failed"):
                    detail = entry.get("error") or entry
                    error = detail.get("message") if isinstance(detail, dict) else str(detail)
            failure = codex.wait() or not completed
    counts = {name: usage[key] for key, name in (("input_tokens", "inputTokens"), ("output_tokens", "outputTokens"),
              ("cached_input_tokens", "cachedInputTokens"), ("reasoning_output_tokens", "reasoningOutputTokens")) if isinstance(usage.get(key), int)}
    if "inputTokens" in counts and "outputTokens" in counts:
        counts["totalTokens"] = counts["inputTokens"] + counts["outputTokens"]
    result = {"output": output, "usage": counts, "turnId": turn_id}
    if failure:
        return {**result, "status": "failed", "error": str(error or ("Codex 执行未完成。" if started else "Codex 未开始执行。"))[:1800]}
    if card.get("schema"):
        try:
            report = json.loads(output)
            checks = report["checks"]
            if not isinstance(checks, list) or len(checks) > 40 or not report["summary"].strip():
                return {**result, "status": "review"}
            if report["outcome"] == "blocked" or any(check["passed"] is not True for check in checks):
                return {**result, "status": "blocked"}
            criteria = {check_key(check["criterion"]) for check in checks if check["evidence"].strip()}
            required = set(card.get("requiredCheckKeys", []))
            missing = not required.issubset(criteria) if len(required) > 1 else card.get("acceptance") and not checks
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
    elif operation == "cancel":
        result = batch.cancel()
    else:
        raise ValueError("SSH 看板操作无效。")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
