#!/usr/bin/env python3
"""Bounded, read-only SSH endurance probe for a dedicated Pocket test chat.

Emits timing/counts only, never message text or credentials. Does not send,
resume, stop, compact, or modify a goal. A history read may subscribe the
Pocket adapter to an already-loaded thread, as normal app browsing does.
"""
import argparse
import json
import shlex
import subprocess
import time
from datetime import datetime, timezone


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', required=True)
    parser.add_argument('--thread', required=True)
    parser.add_argument('--seconds', type=int, default=600)
    parser.add_argument('--interval', type=int, default=60)
    parser.add_argument('--remote-library', default='/home/wang/.local/lib/codex-pocket')
    args = parser.parse_args()
    started = time.monotonic()
    index = 0
    while time.monotonic() - started < args.seconds:
        index += 1
        operation = 'history_v2' if index % 5 == 1 else 'metadata'
        source = "\n".join([
            'import sys,time,json',
            'sys.path.insert(0,' + repr(args.remote_library) + ')',
            'from bridge import dispatch,rpc',
            'start=time.monotonic()',
            ('r=dispatch(' + repr(dict(op='history_v2', thread=args.thread)) + ')' if operation == 'history_v2'
             else 'r=rpc("thread/read",' + repr(dict(threadId=args.thread)) + ')'),
            'print(json.dumps(dict(serverSeconds=round(time.monotonic()-start,4), bytes=len(json.dumps(r)), items=len(r.get("items",[])), timings=len(r.get("turnTimes",{})))))',
        ])
        began = time.monotonic()
        record = dict(at=datetime.now(timezone.utc).isoformat(), sample=index, operation=operation)
        try:
            run = subprocess.run(['ssh', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
                                  args.host, 'bash -lc ' + shlex.quote('python3 -')], input=source,
                                 capture_output=True, text=True, timeout=45)
            if run.returncode:
                record.update(ok=False, error=run.stderr.strip()[-250:])
            else:
                record.update(ok=True, **json.loads(run.stdout.strip().splitlines()[-1]))
        except (subprocess.TimeoutExpired, ValueError, IndexError) as error:
            record.update(ok=False, error=type(error).__name__)
        record['totalSeconds'] = round(time.monotonic() - began, 3)
        print(json.dumps(record), flush=True)
        remaining = args.seconds - (time.monotonic() - started)
        if remaining > 0:
            time.sleep(min(max(0, args.interval - (time.monotonic() - began)), remaining))


if __name__ == '__main__':
    main()
