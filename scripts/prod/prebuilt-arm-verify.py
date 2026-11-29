#!/usr/bin/env python3
"""Verify inputs, archive metadata, and evidence for the pinned ARM trial."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tarfile

TAG = "v0.2.114"
SOURCE_SHA = "da73dccb826d11ba65e506fdceef91acb034841b"
SOURCE_TREE = "f8d245a9663916de265132c0a73a72928ab6f3f9"
PLATFORM = "linux-arm64"
CORE = "0.2.1-rc.3"
NODE = "v22.22.2"
ARCHIVE = f"ahv-cli-{TAG}-{PLATFORM}.tar.zst"
MANIFEST = f"{TAG}-{PLATFORM}.json"
RESULTS = "results.tsv"
RECEIPT = "arm-verified.json"
PROBES = (
    "ABI", "isolated", "tar-shims", "extract", "stamp", "catalog-fixture-input",
    "launcher-install", "launcher", "wrapper", "version", "tracked-tree",
    "lock-pins-client", "shim-inodes", "shim-root",
    "shim-nested", "shim-bin", "native-elf", "native", "keep-session",
    "no-telemetry", "playwright", "catalog-list-show-run", "open-resume",
)
PROBE_EVIDENCE = {
    "tracked-tree": "matched 16465/16465 tracked paths against the exact checkout",
    "keep-session": "83 passed, 0 failed",
    "catalog-list-show-run": "5/5 fixture operations passed",
}
PINS = {
    "dshmarket": "1.85.0",
    "superpowers-dsh": "0.5.0",
    "dsh-plugin-subscriptions": "0.9.12",
    "@anweat/dsh-browser": "0.2.3",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def approved(tag, commit, tree):
    require((tag, commit, tree) == (TAG, SOURCE_SHA, SOURCE_TREE), "unapproved ARM trial inputs")


def git(source, *args):
    return subprocess.check_output(["git", "-C", str(source), *args])


def verify_source(source, commit, tree):
    observed = git(source, "rev-parse", "HEAD^{commit}", "HEAD^{tree}").decode().splitlines()
    require(observed == [commit, tree], f"source commit/tree mismatch: {observed}")
    require(not git(source, "status", "--porcelain"), "source checkout is dirty")
    print(*observed)


def fingerprint(path):
    with path.open("rb") as stream:
        return {"sha256": hashlib.file_digest(stream, "sha256").hexdigest(),
                "size": stream.tell()}


def signature(path):
    mode = path.lstat().st_mode
    if stat.S_ISLNK(mode):
        return ["link", str(path.readlink())]
    require(stat.S_ISREG(mode), f"expected a tracked file or symlink: {path}")
    kind = "executable" if mode & stat.S_IXUSR else "file"
    return [kind, fingerprint(path)["sha256"]]


def record_tree(source, output):
    files = git(source, "ls-files", "-z").decode().split("\0")[:-1]
    require(files, "no tracked source paths")
    output.write_text(json.dumps({name: signature(source / name) for name in files}) + "\n")
    print(f"recorded {len(files)} tracked paths")


def verify_tree(prefix, record):
    expected = json.loads(record.read_text())
    require(expected, "no tracked source paths")
    for name, value in expected.items():
        require(signature(prefix / name) == value, f"tracked file differs: {name}")
    print(f"matched {len(expected)}/{len(expected)} tracked paths against the exact checkout")


def verify_tar_shims():
    count = 0
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        for member in archive:
            if PurePosixPath(member.name).parts[-3:-1] != ("node_modules", ".bin"):
                continue
            if member.isfile():
                require(member.mode & stat.S_IXUSR, f"non-executable tar shim: {member.name}")
                count += 1
            else:
                require(member.issym(), f"invalid tar shim type: {member.name}")
    # Consume tar record padding so the decompressor cannot hit a broken pipe.
    while sys.stdin.buffer.read(1 << 20):
        pass
    require(count > 0, "no regular shims in tar")
    print(f"{count} executable regular shims in tar")


def verify_shims(prefix):
    inodes = Counter()
    for shim in prefix.glob("**/node_modules/.bin/*"):
        if shim.is_symlink():
            require(shim.resolve(strict=True).is_relative_to(prefix), f"shim leaves archive: {shim}")
        mode = shim.stat().st_mode
        require(stat.S_ISREG(mode) and mode & stat.S_IXUSR, f"non-executable shim: {shim}")
        if not shim.is_symlink():
            info = shim.stat()
            inodes[info.st_dev, info.st_ino] += 1
    require(inodes and max(inodes.values()) == 1, "missing regular shims or duplicate shim inodes")
    print(f"{len(inodes)} executable regular shims with distinct inodes")


def verify_package(directory, node):
    manifest_bytes = (directory / MANIFEST).read_bytes()
    manifest = json.loads(manifest_bytes)
    require(manifest["version"] == TAG and manifest["core"] == CORE, "wrong version or core")
    require(set(manifest["packages"]) == {PLATFORM}, "expected only linux-arm64")
    entry = manifest["packages"][PLATFORM]
    require(entry["file"] == ARCHIVE, "wrong archive name")
    require(entry["glibc"] == entry["glibc_build"] == "2.39", "wrong glibc")
    require(node == entry["node"] == NODE, "wrong Node version")
    require(type(entry["size"]) is int and entry["size"] > 0, "invalid archive size")
    files = {
        ARCHIVE: fingerprint(directory / ARCHIVE),
        MANIFEST: {"sha256": hashlib.sha256(manifest_bytes).hexdigest(), "size": len(manifest_bytes)},
    }
    require(files[ARCHIVE] == {field: entry[field] for field in ("sha256", "size")},
            "archive differs from manifest (SHA256 or size)")
    return entry, files


def probe_result(name, status, log):
    require(name in PROBES, f"unknown ARM smoke probe: {name}")
    fields = [name, str(status)]
    if status == 0 and name in PROBE_EVIDENCE:
        line = PROBE_EVIDENCE[name]
        require(line in log.read_text().splitlines(), f"{name} log lacks its passing result")
        fields.append(line)
    return "\t".join(fields)


def verify_results(path):
    data = path.read_bytes()
    expected = []
    for name in PROBES:
        fields = [name, "0"]
        if name in PROBE_EVIDENCE:
            fields.append(PROBE_EVIDENCE[name])
        expected.append("\t".join(fields) + "\n")
    require(data == "".join(expected).encode(), "incomplete ARM smoke or missing probe evidence")
    return {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}


def receipt(directory, node, workflow, run_id, attempt):
    require(re.fullmatch(r"[0-9a-f]{40}", workflow), "invalid workflow commit")
    require(all(re.fullmatch(r"[1-9][0-9]*", value) for value in (run_id, attempt)), "invalid run ID or attempt")
    entry, files = verify_package(directory, node)
    files[RESULTS] = verify_results(directory / RESULTS)
    return entry, {
        "schema": 2, "version": TAG, "source_commit": SOURCE_SHA, "source_tree": SOURCE_TREE,
        "workflow_commit": workflow, "run_id": run_id, "run_attempt": attempt,
        "platform": PLATFORM, "runner": "ubuntu-24.04-arm", "os": "ubuntu-24.04",
        "glibc": "2.39", "node": node, "abi": 127, "pnpm": "11.28.5", "pins": PINS,
        "probes_passed": len(PROBES), "files": files,
    }


def verify_download(directory, node, workflow, run_id, attempt):
    paths = list(directory.iterdir())
    require({path.name for path in paths} == {ARCHIVE, MANIFEST, RESULTS, RECEIPT}
            and all(stat.S_ISREG(path.lstat().st_mode) for path in paths),
            "expected exactly four regular artifact files")
    entry, expected = receipt(directory, node, workflow, run_id, attempt)
    observed = json.loads((directory / RECEIPT).read_bytes())
    require(json.dumps(observed, sort_keys=True) == json.dumps(expected, sort_keys=True),
            "receipt does not match expected run and downloaded files")
    return entry, expected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    validate = modes.add_parser("validate")
    for name in ("tag", "commit", "tree"):
        validate.add_argument(name)
    source = modes.add_parser("source")
    source.add_argument("checkout", type=Path)
    for name in ("commit", "tree"):
        source.add_argument(name)
    for mode in ("record-tree", "verify-tree"):
        part = modes.add_parser(mode)
        part.add_argument("root", type=Path)
        part.add_argument("record", type=Path)
    modes.add_parser("tar-shims")
    modes.add_parser("pins")
    modes.add_parser("shims").add_argument("root", type=Path)
    probe = modes.add_parser("probe-result")
    probe.add_argument("name")
    probe.add_argument("status", type=int)
    probe.add_argument("log", type=Path)
    for mode in ("package", "receipt", "download"):
        part = modes.add_parser(mode)
        part.add_argument("directory", type=Path)
        part.add_argument("node")
        if mode != "package":
            for name in ("workflow", "run_id", "attempt"):
                part.add_argument(name)
    args = parser.parse_args()
    if args.mode == "validate":
        approved(args.tag, args.commit, args.tree)
    elif args.mode == "source":
        verify_source(args.checkout, args.commit, args.tree)
    elif args.mode == "record-tree":
        record_tree(args.root, args.record)
    elif args.mode == "verify-tree":
        verify_tree(args.root, args.record)
    elif args.mode == "tar-shims":
        verify_tar_shims()
    elif args.mode == "pins":
        print(json.dumps(PINS))
    elif args.mode == "shims":
        verify_shims(args.root)
    elif args.mode == "probe-result":
        print(probe_result(args.name, args.status, args.log))
    elif args.mode == "package":
        _, files = verify_package(args.directory, args.node)
        print(json.dumps(files, indent=2))
    else:
        verify = verify_download if args.mode == "download" else receipt
        _, expected = verify(args.directory, args.node, args.workflow, args.run_id, args.attempt)
        print(json.dumps(expected, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError, tarfile.TarError) as error:
        sys.exit(f"ARM trial verification failed: {error}")
