import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import unicodedata

MAX_BYTES = 1024 * 1024
MAX_FILES = 600
IGNORED = {"dist", "vendor", "node_modules", "build", "__pycache__"}


def fold(text):
    return unicodedata.normalize("NFKC", text).lower()


def read_document(filename):
    try:
        handle = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(handle, "rb") as document:
        if not stat.S_ISREG(os.fstat(document.fileno()).st_mode):
            raise ValueError("资料路径必须是普通文件。")
        data = document.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("Markdown 文件超过 1 MiB。")
    return {"text": data.decode("utf-8", errors="replace"), "revision": hashlib.sha256(data).hexdigest()}


def resolve_file(root, relative, create=False):
    parts = relative.split("/")
    if any(not part or part.startswith(".") for part in parts) or not relative.lower().endswith((".md", ".markdown")):
        raise ValueError("资料路径无效。")
    current = root
    for part in parts[:-1]:
        current = os.path.join(current, part)
        if create:
            try:
                os.mkdir(current, mode=0o700)
            except FileExistsError:
                pass
        if os.path.islink(current):
            raise ValueError("资料路径必须使用普通目录。")
    return os.path.join(current, parts[-1])


def list_documents(root, query):
    files = []
    visited = 0
    body_bytes = 0
    for folder, dirs, names in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in IGNORED)
        visited += len(names) + 1
        if visited > 20000:
            return {"files": files, "truncated": True}
        for name in sorted(names):
            if name.startswith(".") or not name.lower().endswith((".md", ".markdown")):
                continue
            filename = os.path.join(folder, name)
            relative = os.path.relpath(filename, root)
            if os.path.islink(filename) or any(c in relative for c in '\\:\r\n<>|?*"'):
                continue
            if not query or query in fold(relative):
                files.append({"relative": relative})
            elif body_bytes < 64 * MAX_BYTES:
                try:
                    document = read_document(filename)
                    line = next((line for line in document["text"].splitlines() if query in fold(line)), None) if document else None
                    if document:
                        body_bytes += len(document["text"].encode("utf-8"))
                    if line:
                        files.append({"relative": relative, "snippet": line.strip()[:220]})
                except (OSError, ValueError):
                    pass
            if len(files) >= MAX_FILES:
                return {"files": files, "truncated": True}
    return {"files": files, "truncated": body_bytes >= 64 * MAX_BYTES}


def git(root, *args):
    return subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.DEVNULL, timeout=8).decode("utf-8", errors="replace")


def run(request):
    root = os.path.realpath(request["root"])
    if not os.path.isdir(root):
        raise ValueError("找不到项目资料目录。")
    action = request["operation"]
    if action == "list":
        return list_documents(root, request.get("query", ""))
    relative = request["relative"]
    if action == "git-list":
        try:
            history = git(root, "log", "-n", "30", "--format=%H%x09%ct%x09%s", "--", relative)
        except (OSError, subprocess.SubprocessError):
            return []
        return [{"id": i, "at": int(at) * 1000, "label": label, "kind": "git"} for i, at, label in
                (line.split("\t", 2) for line in history.splitlines() if line)]
    if action == "git-read":
        object_name = request["commit"] + ":" + git(root, "rev-parse", "--show-prefix").rstrip("\n") + relative
        if int(git(root, "cat-file", "-s", object_name)) > MAX_BYTES:
            raise ValueError("Markdown 文件超过 1 MiB。")
        return git(root, "show", object_name)
    filename = resolve_file(root, relative, create=action == "save")
    existing = read_document(filename)
    if action == "read":
        return existing
    if action in ("delete", "move"):
        if not existing or existing["revision"] != request.get("revision"):
            raise ValueError("资料已在其他位置修改。")
        if action == "move":
            dest = resolve_file(root, request["target"], create=True)
            with open(dest, "xb") as output:
                output.write(existing["text"].encode("utf-8"))
            os.chmod(dest, os.stat(filename, follow_symlinks=False).st_mode & 0o777)
            if read_document(filename)["revision"] != existing["revision"]:
                os.unlink(dest)
                raise ValueError("移动期间源文件有修改。")
        os.unlink(filename)
        return True
    if action != "save":
        raise ValueError("资料操作无效。")
    if (existing["revision"] if existing else None) != request["revision"]:
        raise ValueError("资料已在其他位置修改。请对照最新版本后再保存。")
    data = request["text"].encode("utf-8")
    if len(data) > MAX_BYTES:
        raise ValueError("Markdown 文件超过 1 MiB。")
    target = os.path.dirname(filename)
    with tempfile.NamedTemporaryFile(dir=target, delete=False) as pending:
        try:
            pending.write(data)
            if existing is not None:
                os.fchmod(pending.fileno(), os.stat(filename, follow_symlinks=False).st_mode & 0o777)
            pending.close()
            os.replace(pending.name, filename)
        finally:
            if os.path.exists(pending.name):
                os.unlink(pending.name)
    return {"previous": existing, "document": {"text": request["text"], "revision": hashlib.sha256(data).hexdigest()}}


try:
    print(json.dumps({"result": run(json.load(sys.stdin))}, ensure_ascii=False))
except (OSError, ValueError, subprocess.SubprocessError) as error:
    print(json.dumps({"error": str(error)}, ensure_ascii=False))
