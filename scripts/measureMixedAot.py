"""Linux local smoke benchmark. Use only locally built, validated fixture binaries."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time

root = Path(sys.argv[1]).resolve()
runtime = Path(shutil.which("bun")).resolve()
cli = Path(__file__).resolve().parents[1] / "dist/cli/index.js"
manifest = root / "aot.aot.json"


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


# The local build is the trust boundary for this benchmark only.
pin = digest(manifest)
commands = {
    "jit": [root / "jit"],
    "aot": [root / "aot"],
    "shared": [runtime, "--aot-program-file", root / "aot.aot"],
    "verified": [runtime, cli, "run-aot", "--manifest", manifest,
                 "--runtime", runtime, "--sha256", pin],
}


def request(client, path):
    client.request("GET", path)
    response = client.getresponse()
    body = response.read()
    if response.status != 200:
        raise RuntimeError((path, response.status))
    return body


def page(client):
    body = request(client, "/islands/42")
    for framework in ("react", "angular", "svelte", "vue"):
        if (framework + "-42:0").encode() not in body:
            raise RuntimeError(framework + " missing from server response")


def sample(mode, directory):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = dict(os.environ, PORT=str(port), TMPDIR=directory, HOME=directory,
               TELEMETRY_OFF="1", NODE_ENV="production")
    start = time.monotonic_ns()
    proc = subprocess.Popen(commands[mode], env=env, cwd=directory,
                            stdout=subprocess.DEVNULL)
    try:
        while True:
            client = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                client.connect()
                break
            except ConnectionRefusedError:
                if proc.poll() is not None or time.monotonic_ns() - start > 15e9:
                    raise
                time.sleep(.001)
        connected = time.monotonic_ns()
        page(client)
        first = time.monotonic_ns()
        if request(client, "/addon") != b"b6af799203c1934ae1a32ae7c7600607":
            raise RuntimeError("native addon mismatch")
        for _ in range(5):
            page(client)
        warm = []
        for _ in range(30):
            before = time.monotonic_ns()
            page(client)
            warm.append(round((time.monotonic_ns() - before) / 1e6, 3))
        client.close()
        time.sleep(1)
        stats = Path(f"/proc/{proc.pid}/status").read_text().splitlines()
        memory = {line.split(':')[0]: int(line.split()[1]) for line in stats
                  if line.startswith(("VmRSS:", "VmHWM:"))}
        return dict(mode=mode, tcp_ms=round((connected-start)/1e6, 3),
                    first_ms=round((first-start)/1e6, 3), warm_ms=warm,
                    idle_kib=memory["VmRSS"], peak_kib=memory["VmHWM"])
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


files = [runtime, root/"jit", root/"aot", root/"aot.aot", manifest, cli]
report = dict(kernel=platform.release(), cpus=sorted(os.sched_getaffinity(0)),
              files={f.name: dict(bytes=f.stat().st_size, sha256=digest(f)) for f in files},
              samples=[])
order = list(commands)
for iteration in range(8):
    for mode in order:
        with tempfile.TemporaryDirectory() as directory:
            report["samples"].append(sample(mode, directory))
    order = order[1:] + order[:1]
for mode in commands:
    rows = [s for s in report["samples"] if s["mode"] == mode]
    print(mode, {key: statistics.median(s[key] for s in rows)
                 for key in ("tcp_ms", "first_ms", "idle_kib", "peak_kib")},
          "warm_ms", statistics.median(t for s in rows for t in s["warm_ms"]),
          file=sys.stderr)
print(json.dumps(report, indent=2))
