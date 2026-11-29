"""Bounded, read-only file transport over the already authenticated SSH account.

No Codex RPC / live adapter is needed. Never read devices, pipes or directories.
The client resolves links against the conversation cwd before calling this API.
"""
import base64
import hashlib
import mimetypes
import os
from pathlib import Path
import stat

CHUNK = 256 * 1024


def version(info):
    return hashlib.sha256(f'{info.st_dev}:{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}'.encode()).hexdigest()


def dispatch(req):
    source = req.get('path', '')
    if not isinstance(source, str) or not source.startswith('/') or '\0' in source or len(source.encode()) > 4096:
        raise ValueError('Invalid absolute file path')
    path = Path(source)
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('Only regular files can be downloaded')
        stamp = version(info)
        if req['op'] == 'file_stat':
            return dict(size=info.st_size, version=stamp, name=path.name,
                        mime=mimetypes.guess_type(path.name)[0] or 'application/octet-stream')
        if req.get('version') != stamp:
            raise ValueError('文件已更新，请重新下载')
        offset = int(req.get('offset', '-1'))
        if offset < 0 or offset > info.st_size:
            raise ValueError('Invalid file offset')
        data = os.pread(fd, min(CHUNK, info.st_size - offset), offset)
        if version(os.fstat(fd)) != stamp:
            raise ValueError('文件已更新，请重新下载')
        return dict(offset=offset, base64=base64.b64encode(data).decode())
    finally:
        os.close(fd)
