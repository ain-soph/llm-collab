#!/usr/bin/env python3
"""The lock follows exec into local-worker/run, never its background heartbeat."""
import errno
import fcntl
import os
import struct
import sys

directory = os.path.expanduser("~/.local/state/llm-collab")
os.makedirs(directory, mode=0o700, exist_ok=True)
fd = os.open(os.path.join(directory, "local.lock"),
             os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)


def owner(offset):
    # F_GETLK is read-only. A status probe must never win a race against a turn.
    if sys.platform == "darwin":
        layout, fields, kind, pid = "qqihh", (offset, 1, 0, fcntl.F_WRLCK, 0), 3, 2
    elif sys.platform.startswith("linux"):
        layout, fields, kind, pid = "hhqqi4x", (fcntl.F_WRLCK, 0, offset, 1, 0), 0, 4
    else:
        sys.exit("unsupported struct flock")
    result = fcntl.fcntl(fd, fcntl.F_GETLK, struct.pack(layout, *fields))
    lock = struct.unpack(layout, result)
    return 0 if lock[kind] == fcntl.F_UNLCK else lock[pid]


# Byte 0 spans the broker call. Byte 1 independently protects the detached
# runner even if the broker dies and closes the admission pipe.
if sys.argv[1:] == ["--holder"]:
    print(owner(1) or owner(0))
    sys.exit(0)

admission = sys.argv[1:] == ["--admit"]
try:
    fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 0 if admission else 1)
except OSError as error:
    if error.errno not in (errno.EAGAIN, errno.EACCES):
        raise
    print("本地 worker 正忙", file=sys.stderr)
    sys.exit(75)

if admission:
    if owner(1):
        sys.exit(75)
    print("ready", flush=True)
    sys.stdin.buffer.read(1)
    sys.exit(0)

os.set_inheritable(fd, True)
run = os.environ["BRIDGE_LLM_COLLAB_RUN"]
os.execv(run, [run, *sys.argv[1:]])
