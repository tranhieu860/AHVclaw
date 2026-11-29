#!/usr/bin/env python3
"""Verify inputs, archive metadata, and evidence for the pinned Linux trials."""
import argparse
from collections import Counter
import errno
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile

TAG = "v0.2.114"
SOURCE_SHA = "82912f91ce5c021fa4026f4545478317dd58feaf"
SOURCE_TREE = "01697dc1d5778766dd4a99bd7f79e1020d0e7196"
LANES = {
    "linux-x64": ("2.28", "ubuntu-24.04", "manylinux_2_28_x86_64"),
    "linux-arm64": ("2.39", "ubuntu-24.04-arm", "ubuntu-24.04"),
}
PACKAGER = {
    "build-prebuilt.sh": "c42136d8f67415d435368b173990c6f7b2294f181bcd95b8c15bfea4c564b926",
    "prebuilt-glibc-optional.txt": "33b3dd0393a5ce478fe8318a78cd5970cca121910c501dc179f9c3e98a65f7ce",
}
CATALOG_HELPER = "scripts/prod/tests/helpers/antigravity-standard-catalog.mjs"
CATALOG_SHA256 = "85006a4203f05bb23932ac610287c89ab178fddb6749369dc5427e63f0ea1f37"
CORE = "0.2.1-rc.3"
NODE = "v22.22.2"
RESULTS = "results.tsv"
RECEIPT = "verified.json"
PROBES = (
    "ABI", "isolated", "tar-shims", "extract", "stamp",
    "catalog-fixture-input", "tracked-tree",
    "launcher-install", "launcher", "wrapper", "version", "relocation",
    "lock-pins-client", "shim-inodes", "shim-root",
    "shim-nested", "shim-bin", "native-elf", "native", "keep-session",
    "no-telemetry", "playwright", "selection-suite", "load-code-assist",
    "catalog-list-show-run", "open-resume",
)
PROBE_EVIDENCE = {
    "relocation": "relocation shim mode 0751 and relative paths verified",
    "tracked-tree": "matched 16465/16465 tracked paths against the exact checkout",
    "keep-session": "83 passed, 0 failed",
    "catalog-list-show-run": "catalog list/show/run fixture passed",
    "load-code-assist": "loadCodeAssist usage RPC and negative request controls passed",
    "open-resume": "fixture session open/resume and partial-catalog rejection passed",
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
    require((tag, commit, tree) == (TAG, SOURCE_SHA, SOURCE_TREE), "unapproved Linux trial inputs")


def verify_build_scope():
    readonly = ("/", "/checkout/source", "/checkout/source/.git", "/checks", "/tracked.json")
    for path in readonly:
        require(os.statvfs(path).f_flag & os.ST_RDONLY, f"{path} must be read-only")
    for path in ("/checkout/source/pnpm-lock.yaml", "/checkout/source/.git/HEAD",
                 "/checks/verify.py", "/tracked.json"):
        try:
            fd = os.open(path, os.O_WRONLY)
        except OSError as error:
            require(error.errno == errno.EROFS, f"expected EROFS for {path}: {error}")
        else:
            os.close(fd)
            raise ValueError(f"write open succeeded for {path}")
    for path in ("/trial", "/tmp"):
        require(os.access(path, os.W_OK), f"{path} must be writable")
    require(not os.path.lexists("/out"), "installer must not see the output mount")
    print("kernel denied write opens on checkout, Git HEAD, verifier and tracked manifest (EROFS)")


def git(source, *args):
    return subprocess.check_output(["git", "-C", str(source), *args])


def verify_source(source, phase):
    observed = git(source, "rev-parse", "HEAD^{commit}", "HEAD^{tree}").decode().splitlines()
    require(observed == [SOURCE_SHA, SOURCE_TREE], f"{phase} commit/tree mismatch: {observed}")
    if phase == "checkout":
        require(not git(source, "status", "--porcelain"), "source checkout is dirty")
        stamp = source / "AHV_VERSION"
        require(not stamp.exists() and not stamp.is_symlink(), "source checkout already has a stamp")
    else:
        verify_stamp(source)
    verify_helper(source)
    print(phase, *observed)


def verify_stamp(root):
    expected = f"{TAG}\n{SOURCE_SHA[:10]}\n".encode()
    stamp = root / "AHV_VERSION"
    require(stamp.is_file() and not stamp.is_symlink() and stamp.read_bytes() == expected,
            "AHV_VERSION stamp mismatch")


def verify_helper(root):
    path = root / CATALOG_HELPER
    require(path.resolve(strict=True) == path and path.is_file(),
            "catalog helper must be a regular file in the archive or checkout")
    require(fingerprint(path)["sha256"] == CATALOG_SHA256, "catalog helper SHA256 mismatch")


def verify_packager(root):
    for name, expected in PACKAGER.items():
        path = root / "scripts/prod" / name
        require(fingerprint(path)["sha256"] == expected, f"packager input SHA256 mismatch: {name}")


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
    require(len(files) == 16465, "expected 16465 tracked source paths")
    output.write_text(json.dumps({name: signature(source / name) for name in files}) + "\n")
    print(f"recorded {len(files)} tracked paths")


def verify_tree(prefix, record):
    expected = json.loads(record.read_text())
    require(len(expected) == 16465, "expected 16465 tracked source paths")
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


def package_names(platform):
    return f"ahv-cli-{TAG}-{platform}.tar.zst", f"{TAG}-{platform}.json"


def verify_package(directory, platform):
    archive, manifest = package_names(platform)
    for name in (archive, manifest):
        require(stat.S_ISREG((directory / name).lstat().st_mode), f"expected a regular artifact: {name}")
    manifest_bytes = (directory / manifest).read_bytes()
    data = json.loads(manifest_bytes)
    require(data["version"] == TAG and data["core"] == CORE, "wrong version or core")
    require(set(data["packages"]) == {platform}, f"expected only {platform}")
    entry = data["packages"][platform]
    require(entry["file"] == archive, "wrong archive name")
    floor = LANES[platform][0]
    require(entry["glibc"] == entry["glibc_build"] == floor, "wrong glibc")
    require(entry["node"] == NODE, "wrong Node version")
    require(type(entry["size"]) is int and entry["size"] > 0, "invalid archive size")
    files = {archive: fingerprint(directory / archive), manifest: fingerprint(directory / manifest)}
    require(files[archive] == {field: entry[field] for field in ("sha256", "size")},
            "archive differs from manifest (SHA256 or size)")
    return files


def probe_result(name, status, log):
    require(name in PROBES, f"unknown Linux smoke probe: {name}")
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
    require(data == "".join(expected).encode(), "incomplete Linux smoke or missing probe evidence")
    return {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}


def receipt(directory, platform, workflow, run_id, attempt):
    require(re.fullmatch(r"[0-9a-f]{40}", workflow), "invalid workflow commit")
    require(all(re.fullmatch(r"[1-9][0-9]*", value) for value in (run_id, attempt)), "invalid run ID or attempt")
    files = verify_package(directory, platform)
    files[RESULTS] = verify_results(directory / RESULTS)
    floor, runner, image = LANES[platform]
    return {
        "schema": 3, "mode": "trial", "version": TAG, "source_commit": SOURCE_SHA, "source_tree": SOURCE_TREE,
        "workflow_commit": workflow, "run_id": run_id, "run_attempt": attempt,
        "platform": platform, "runner": runner, "build_environment": image,
        "glibc": floor, "node": NODE, "abi": 127, "pnpm": "11.28.5", "pins": PINS,
        "packager_sha256": PACKAGER["build-prebuilt.sh"], "helper_sha256": CATALOG_SHA256,
        "stamp": [TAG, SOURCE_SHA[:10]], "probes_passed": len(PROBES), "files": files,
    }


def verify_layout(directory, names, message):
    paths = list(directory.iterdir())
    require({path.name for path in paths} == set(names)
            and all(stat.S_ISREG(path.lstat().st_mode) for path in paths), message)


def verify_packed_layout(directory, platform):
    verify_layout(directory, package_names(platform), "expected exactly two regular package files")


def verify_download(directory, platform, workflow, run_id, attempt):
    verify_layout(directory, (*package_names(platform), RESULTS, RECEIPT),
                  "expected exactly four regular artifact files")
    expected = receipt(directory, platform, workflow, run_id, attempt)
    observed = json.loads((directory / RECEIPT).read_bytes())
    require(json.dumps(observed, sort_keys=True) == json.dumps(expected, sort_keys=True),
            "receipt does not match expected run and downloaded files")
    return expected


def assemble(packed, results, stage, platform, workflow, run_id, attempt):
    verify_packed_layout(packed, platform)
    for name in package_names(platform):
        shutil.copyfile(packed / name, stage / name)
    shutil.copyfile(results, stage / RESULTS)
    expected = receipt(stage, platform, workflow, run_id, attempt)
    (stage / RECEIPT).write_text(json.dumps(expected, indent=2) + "\n")
    return verify_download(stage, platform, workflow, run_id, attempt)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    validate = modes.add_parser("validate")
    for name in ("tag", "commit", "tree"):
        validate.add_argument(name)
    modes.add_parser("build-scope")
    source = modes.add_parser("source")
    source.add_argument("checkout", type=Path)
    source.add_argument("phase", choices=("checkout", "clone"))
    for mode in ("stamp", "helper", "packager"):
        modes.add_parser(mode).add_argument("root", type=Path)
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
        part.add_argument("platform", choices=LANES)
        if mode == "package":
            part.add_argument("--packed", action="store_true")
        else:
            for name in ("workflow", "run_id", "attempt"):
                part.add_argument(name)
    assembly = modes.add_parser("assemble")
    for name in ("packed", "results", "stage"):
        assembly.add_argument(name, type=Path)
    assembly.add_argument("platform", choices=LANES)
    for name in ("workflow", "run_id", "attempt"):
        assembly.add_argument(name)
    args = parser.parse_args()
    if args.mode == "validate":
        approved(args.tag, args.commit, args.tree)
    elif args.mode == "build-scope":
        verify_build_scope()
    elif args.mode == "source":
        verify_source(args.checkout.resolve(), args.phase)
    elif args.mode == "stamp":
        verify_stamp(args.root)
    elif args.mode == "helper":
        verify_helper(args.root.resolve())
    elif args.mode == "packager":
        verify_packager(args.root)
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
        if args.packed:
            verify_packed_layout(args.directory, args.platform)
        files = verify_package(args.directory, args.platform)
        print(json.dumps(files, indent=2))
    elif args.mode == "assemble":
        expected = assemble(args.packed, args.results, args.stage, args.platform,
                            args.workflow, args.run_id, args.attempt)
        print(json.dumps(expected, indent=2))
    else:
        verify = verify_download if args.mode == "download" else receipt
        expected = verify(args.directory, args.platform, args.workflow, args.run_id, args.attempt)
        print(json.dumps(expected, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError, tarfile.TarError) as error:
        sys.exit(f"Linux trial verification failed: {error}")
