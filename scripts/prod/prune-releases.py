#!/usr/bin/env python3
"""Keep the newest AHV CLI version, the versions the stable and canary channels point to,
the version waiting for canary ("canary_next"), and one fallback: the highest complete
version strictly below stable and not below store_floor. The CMS rolls stable back to
the tag it pointed to just before, so that tag's manifest and archives must still be
here. An incomplete candidate is skipped.

A malformed store_floor stops cleanup, but the floor is only a threshold: its files
are not kept or required, and an absent floor version is not an error.

Only regular files with complete names emitted by build-prebuilt.sh and
mirror-prebuilt.sh are eligible. Symlinks, directories and partial files stay.
Missing or invalid channel pointers, manifests or referenced archives stop
cleanup before any deletion.
"""
import json
import fcntl
import os
from pathlib import Path
import re
import stat
import sys

TAG = r'v[0-9]+\.[0-9]+\.[0-9]+'
MANIFEST = re.compile(rf'({TAG})\.json')
ARCHIVE = re.compile(rf'ahv-cli-({TAG})-linux-(?:x64|arm64)(?:-glibc[0-9]+(?:\.[0-9]+)+)?\.tar\.zst')


def version_key(tag):
    return tuple(int(part) for part in tag[1:].split('.'))


def validate_pointer(directory, tag):
    """Require a readable tag manifest and every package's regular archive."""
    path = directory / f'{tag}.json'
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError(f'pointer manifest is not a regular file: {path.name}')
    manifest = json.loads(path.read_bytes())
    if not isinstance(manifest, dict) or manifest.get('version') != tag:
        raise ValueError(f'pointer manifest version does not match {tag}')
    packages = manifest.get('packages')
    if not isinstance(packages, dict):
        raise ValueError(f'pointer manifest packages must be an object: {path.name}')
    for package in packages.values():
        name = package.get('file') if isinstance(package, dict) else None
        if not isinstance(name, str) or not name or Path(name).name != name:
            raise ValueError(f'invalid pointer package file in {path.name}')
        if not stat.S_ISREG((directory / name).lstat().st_mode):
            raise ValueError(f'pointer archive is not a regular file: {name}')


def prune(directory):
    """Lock the channel directory before planning or deleting any artifacts."""
    inherited = os.environ.get('AHV_CHANNEL_LOCK_FD')
    descriptor = os.dup(int(inherited)) if inherited is not None else os.open(directory, os.O_RDONLY)
    try:
        opened = os.fstat(descriptor)
        target = os.stat(directory)
        if not stat.S_ISDIR(opened.st_mode) or (opened.st_dev, opened.st_ino) != (target.st_dev, target.st_ino):
            raise ValueError('channel lock descriptor does not match the directory')
        # The shell passes its locked descriptor; dup shares that same flock.
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        prune_locked(directory)
    finally:
        os.close(descriptor)


def prune_locked(directory):
    """Unlink each expired, exactly identified artifact while the caller holds the lock."""
    directory = Path(directory)
    channels_path = directory / 'channels.json'
    snapshot = channels_path.read_bytes()
    channels = json.loads(snapshot)
    if not isinstance(channels, dict):
        raise ValueError('channels.json must be an object')
    keep = set()
    for key in ('stable', 'canary', 'store_floor'):
        if key == 'store_floor' and key not in channels:
            continue
        value = channels.get(key)
        if not isinstance(value, str) or re.fullmatch(TAG, value) is None:
            raise ValueError(f'invalid or missing channel pointer: {key}')
        # store_floor is only a threshold the CMS writes: its shape is checked,
        # but its files are neither kept nor required.
        if key != 'store_floor':
            keep.add(value)
    # The tag waiting for canary may have only some archives, so it is kept, not validated.
    waiting = channels.get('canary_next')
    waiting = {waiting} if isinstance(waiting, str) and re.fullmatch(TAG, waiting) else set()
    for tag in keep:
        try:
            validate_pointer(directory, tag)
        except (OSError, ValueError) as error:
            raise ValueError(f'pointer {tag}: {error}') from error
    artifacts = []
    with os.scandir(directory) as entries:
        for entry in entries:
            match = MANIFEST.fullmatch(entry.name) or ARCHIVE.fullmatch(entry.name)
            if match is not None and entry.is_file(follow_symlinks=False):
                artifacts.append((entry.name, match[1], entry.stat(follow_symlinks=False)))
    keep |= waiting
    versions = {tag for _, tag, _ in artifacts}
    keep.update(sorted(versions, key=version_key, reverse=True)[:1])
    stable_key = version_key(channels['stable'])
    floor_key = version_key(channels['store_floor']) if 'store_floor' in channels else None
    candidates = [tag for tag in versions
                  if version_key(tag) < stable_key and (floor_key is None or version_key(tag) >= floor_key)]
    for tag in sorted(candidates, key=version_key, reverse=True):
        try:
            validate_pointer(directory, tag)
        except (OSError, ValueError):
            continue
        keep.add(tag)
        break
    # <tag>.json first: if cleanup stops midway, the CMS must not see a manifest whose archives are gone.
    for name, tag, original in sorted(artifacts, key=lambda artifact: MANIFEST.fullmatch(artifact[0]) is None):
        if tag in keep:
            continue
        # Also detect changes by external writers that do not follow the lock protocol.
        if channels_path.read_bytes() != snapshot:
            raise ValueError('channels.json changed during cleanup; retry')
        path = directory / name
        current = path.lstat()
        if not stat.S_ISREG(current.st_mode) or (current.st_dev, current.st_ino, current.st_mtime_ns, current.st_size) != (original.st_dev, original.st_ino, original.st_mtime_ns, original.st_size):
            raise ValueError(f'artifact changed during cleanup: {name}; retry')
        path.unlink()
        print(f'prune: removed {name}')


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2:
            raise ValueError('usage: prune-releases.py <channel-dir>')
        prune(sys.argv[1])
    except (OSError, ValueError) as error:
        sys.exit(f'prune: {error}')
