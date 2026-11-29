"""Check the offline smoke container before executing archive code."""

import errno
import os
from pathlib import Path
import socket
import sys
import tempfile


def require(condition, message):
    if not condition:
        sys.exit(f"Linux trial isolation failed: {message}")


for path in ("/", "/out", "/checks", "/tracked.json"):
    require(os.statvfs(path).f_flag & os.ST_RDONLY, f"{path} must be read-only")
expected_uid, expected_gid = map(int, sys.argv[1:])
require(expected_uid != 0 and (os.getuid(), os.getgid()) == (expected_uid, expected_gid),
        "unexpected worker UID or GID")
status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines())
require(int(status["CapEff"], 16) == int(status["CapBnd"], 16) == 0
        and status["NoNewPrivs"].strip() == "1", "worker must have no capabilities or new privileges")
for path in ("/verify", os.environ["HOME"], os.environ["AHV_HOME"], os.environ["TMPDIR"]):
    require(not os.statvfs(path).f_flag & os.ST_RDONLY and os.access(path, os.W_OK),
            f"{path} must be writable")
    with tempfile.TemporaryFile(dir=path) as stream:
        stream.write(b"fixture")
        stream.seek(0)
        require(stream.read() == b"fixture", f"{path} fixture read failed")
require(not any(Path("/home").iterdir()), "container home must be empty")
for path in ("/checkout", "/trial", "/run/docker.sock", "/run/podman/podman.sock"):
    require(not Path(path).exists(), f"{path} must be absent")
for name in ("SSH_AUTH_SOCK", "AHV_API_KEY", "NODE_PATH", "GITHUB_WORKSPACE", "GITHUB_TOKEN"):
    require(name not in os.environ, f"{name} must be absent")

require([name for _, name in socket.if_nameindex()] == ["lo"], "expected only loopback")
require(len(Path("/proc/net/route").read_text().splitlines()) == 1, "expected empty IPv4 route table")
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server:
    server.settimeout(2)
    server.bind(("127.0.0.1", 0))
    server.listen()
    with socket.create_connection(server.getsockname(), timeout=2) as client:
        client.sendall(b"fixture")
        with server.accept()[0] as peer, peer.makefile("rb") as stream:
            require(stream.read(7) == b"fixture", "loopback fixture payload mismatch")
try:
    with socket.create_connection(("192.0.2.1", 443), timeout=2):
        sys.exit("Linux trial isolation failed: non-loopback connection succeeded")
except OSError as error:
    require(error.errno == errno.ENETUNREACH, f"expected no external route, got {error}")
print(f"worker UID:GID {expected_uid}:{expected_gid}, no capabilities, no new privileges")
print("writable home, prefix and scratch")
print("read-only inputs and root, private loopback TCP, external route unavailable")
