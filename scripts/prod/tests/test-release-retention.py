#!/usr/bin/env python3
"""Exercise retention through the mirror timer using only temporary files."""
import json
import importlib.util
import fcntl
import os
from pathlib import Path
import subprocess
import shutil
import stat
import tempfile
import unittest
import sys
from contextlib import contextmanager
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True


class ReleaseRetentionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='ahv-retention-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.channel = self.root / 'channel'
        self.channel.mkdir()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        # No network: every asset request is a deterministic miss.
        curl = self.bin / 'curl'
        curl.write_text('#!/bin/sh\nprintf requested > "$HOME/requested"\nexit 22\n')
        curl.chmod(0o755)
        self.env = dict(PATH=f'{self.bin}:{os.environ["PATH"]}',
                        HOME=str(self.root), AHV_MIRROR_PLATFORMS='linux-x64')
        self.pointers = {'stable': 'v0.2.2', 'canary': 'v0.2.10', 'store_floor': 'v0.2.1'}
        self.channels()

    def channels(self):
        (self.channel / 'channels.json').write_text(json.dumps(self.pointers))

    def release(self, tag):
        names = [f'{tag}.json', f'ahv-cli-{tag}-linux-x64.tar.zst',
                 f'ahv-cli-{tag}-linux-arm64.tar.zst',
                 f'ahv-cli-{tag}-linux-x64-glibc2.28.tar.zst']
        packages = {platform: {'file': name} for platform, name in zip(
            ['linux-x64', 'linux-arm64', 'linux-x64-glibc2.28'], names[1:])}
        (self.channel / names[0]).write_text(json.dumps({'version': tag, 'packages': packages}))
        for name in names[1:]:
            (self.channel / name).write_text('archive bytes')
        return set(names)

    def mirror(self):
        return subprocess.run(['bash', str(SCRIPTS / 'mirror-prebuilt.sh'), str(self.channel)],
                              env=self.env, capture_output=True, text=True, timeout=20)

    def test_timer_keeps_newest_numeric_version_plus_stable_and_canary(self):
        kept = {'channels.json'}
        removed = set()
        for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.4', 'v0.2.8', 'v0.2.9', 'v0.2.10']:
            names = self.release(tag)
            # v0.2.1 is the fallback: highest version below stable v0.2.2, not below the floor.
            (kept if tag in ['v0.2.1', 'v0.2.2', 'v0.2.10'] else removed).update(names)
        # Historical archives can outlive their tag manifest after an interrupted cleanup.
        orphan = 'ahv-cli-v0.2.0-linux-x64.tar.zst'
        (self.channel / orphan).write_text('old orphan')
        removed.add(orphan)
        result = self.mirror()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(set(p.name for p in self.channel.iterdir()), kept)
        self.assertTrue(all(not (self.channel / name).exists() for name in removed))
        self.assertEqual(json.loads((self.channel / 'channels.json').read_text()), self.pointers)
        # The periodic pass must also work with nothing new downloaded.
        self.assertEqual(self.mirror().returncode, 0)
        self.assertEqual(set(p.name for p in self.channel.iterdir()), kept)

    def test_canary_outside_newest_is_preserved_and_floor_is_not(self):
        self.pointers = {'stable': 'v0.2.10', 'canary': 'v0.2.1', 'store_floor': 'v0.2.2'}
        self.channels()
        for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.8', 'v0.2.9', 'v0.2.10']:
            self.release(tag)
        self.assertEqual(self.mirror().returncode, 0)
        # v0.2.9 is the fallback below stable v0.2.10.
        for tag in ['v0.2.1', 'v0.2.9', 'v0.2.10']:
            self.assertTrue((self.channel / f'{tag}.json').exists(), tag)
        # store_floor v0.2.2 is only a threshold: its files go like any old release.
        for tag in ['v0.2.2', 'v0.2.3', 'v0.2.8']:
            self.assertFalse((self.channel / f'{tag}.json').exists(), tag)

    def test_the_tag_waiting_for_canary_is_kept_even_incomplete(self):
        # v0.2.11 is what a release that failed after packaging leaves behind: newest, but not the waiting tag.
        self.pointers['canary'] = 'v0.2.8'
        self.pointers['canary_next'] = 'v0.2.10'
        self.channels()
        for tag in ['v0.2.2', 'v0.2.8', 'v0.2.9', 'v0.2.10', 'v0.2.11']:
            self.release(tag)
        (self.channel / 'ahv-cli-v0.2.10-linux-arm64.tar.zst').unlink()
        result = self.mirror()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.channel / 'v0.2.10.json').exists())
        self.assertTrue((self.channel / 'ahv-cli-v0.2.10-linux-x64.tar.zst').exists())
        self.assertFalse((self.channel / 'v0.2.9.json').exists())
        # A malformed value protects nothing and does not stop cleanup.
        self.pointers['canary_next'] = '../v0.2.10'
        self.channels()
        self.assertEqual(self.mirror().returncode, 0)
        self.assertFalse((self.channel / 'v0.2.10.json').exists())

    def test_only_exact_owned_files_are_removed(self):
        for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.8', 'v0.2.9', 'v0.2.10']:
            self.release(tag)
        untouched = ['manifest.json', 'notes.txt', 'v0.2.3.json.backup',
                     'ahv-cli-v0.2.3-linux-x64.tar.zst.part',
                     '.ahv-cli-v0.2.3-linux-x64.tar.zst.part',
                     'ahv-cli-v0.2.3-linux-x64.tar.zst.bak',
                     'ahv-cli-v0.2.3-linux-x64-extra.tar.zst',
                     'ahv-cli-v0.2.3-linux-x64-glibc2.28.tar.zst.backup',
                     'ahv-cli-v0.2.3-windows-x64.tar.zst', 'v99.0.0.json.backup']
        for name in untouched:
            (self.channel / name).write_text('leave this byte for byte')
        outside = self.root / 'outside'
        outside.write_text('outside remains')
        (self.channel / 'v0.2.0.json').symlink_to(outside)
        (self.channel / 'ahv-cli-v0.2.0-linux-arm64.tar.zst').symlink_to(outside)
        (self.channel / 'v0.2.99.json').mkdir()
        (self.channel / 'ahv-cli-v0.2.3-linux-s390x.tar.zst').mkdir()
        self.assertEqual(self.mirror().returncode, 0)
        self.assertFalse((self.channel / 'v0.2.3.json').exists())
        for name in untouched:
            self.assertTrue((self.channel / name).exists(), name)
            self.assertEqual((self.channel / name).read_text(), 'leave this byte for byte', name)
        self.assertTrue((self.channel / 'v0.2.0.json').is_symlink())
        self.assertTrue((self.channel / 'ahv-cli-v0.2.0-linux-arm64.tar.zst').is_symlink())
        self.assertTrue((self.channel / 'v0.2.99.json').is_dir())
        self.assertEqual(outside.read_text(), 'outside remains')

    def test_missing_or_invalid_channels_refuses_all_deletion(self):
        for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.8', 'v0.2.9', 'v0.2.10']:
            self.release(tag)
        path = self.channel / 'channels.json'
        for payload in [None, '{', '[]', '{}', '{"stable":"../v0.2.2","canary":"v0.2.10"}',
                        '{"stable":"v0.2.2","canary":"v0.2.10","store_floor":3}']:
            with self.subTest(payload=payload):
                if payload is None:
                    path.unlink(missing_ok=True)
                else:
                    path.write_text(payload)
                before = {p.name: p.read_bytes() for p in self.channel.iterdir()}
                result = self.mirror()
                self.assertNotEqual(result.returncode, 0)
                # A refusal is a reported error, not an accidental crash on a missing pointer.
                self.assertNotIn('Traceback', result.stderr)
                self.assertEqual({p.name: p.read_bytes() for p in self.channel.iterdir()}, before)

    def test_stable_equal_canary_equal_newest_keeps_newest_and_fallback(self):
        self.pointers = {'stable': 'v0.2.9', 'canary': 'v0.2.9'}
        self.channels()
        self.release('v0.2.7')
        kept = self.release('v0.2.8') | self.release('v0.2.9') | {'channels.json', 'manifest.json'}
        (self.channel / 'manifest.json').write_text('alias bytes')
        before = {name: (self.channel / name).read_bytes() for name in kept}
        self.assertEqual(self.mirror().returncode, 0)
        self.assertEqual(set(p.name for p in self.channel.iterdir()), kept)
        self.assertEqual({name: (self.channel / name).read_bytes() for name in kept}, before)

    def test_canary_newer_than_stable_keeps_three_versions(self):
        self.pointers = {'stable': 'v0.2.8', 'canary': 'v0.2.10'}
        self.channels()
        self.release('v0.2.6')
        kept = self.release('v0.2.7') | self.release('v0.2.8') | self.release('v0.2.10') | {'channels.json'}
        self.release('v0.2.9')
        self.assertEqual(self.mirror().returncode, 0)
        self.assertEqual(set(p.name for p in self.channel.iterdir()), kept)

    def test_newest_version_no_channel_points_to_is_kept(self):
        # A release just mirrored and not yet promoted or made canary.
        self.pointers = {'stable': 'v0.2.8', 'canary': 'v0.2.9'}
        self.channels()
        kept = (self.release('v0.2.7') | self.release('v0.2.8') | self.release('v0.2.9')
                | self.release('v0.2.10') | {'channels.json'})
        self.release('v0.2.6')
        self.assertEqual(self.mirror().returncode, 0)
        self.assertEqual(set(p.name for p in self.channel.iterdir()), kept)

    def prune(self):
        return subprocess.run(['python3', str(SCRIPTS / 'prune-releases.py'), str(self.channel)],
                              env=self.env, capture_output=True, text=True, timeout=20)

    def versions(self):
        return {p.name[:-5] for p in self.channel.iterdir()
                if p.name.startswith('v') and p.name.endswith('.json')}

    def stored(self, *numbers):
        for number in numbers:
            self.release(f'v0.2.{number}')

    def point(self, stable, canary, floor=None):
        self.pointers = {'stable': f'v0.2.{stable}', 'canary': f'v0.2.{canary}'}
        if floor is not None:
            self.pointers['store_floor'] = f'v0.2.{floor}'
        self.channels()

    def assert_kept(self, *numbers):
        result = self.prune()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.versions(), {f'v0.2.{n}' for n in numbers})
        archives = {p.name for p in self.channel.glob('ahv-cli-*')}
        self.assertEqual(archives, {name for n in numbers for name in self.names(n) if name.endswith('.zst')})

    def names(self, number):
        tag = f'v0.2.{number}'
        return [f'{tag}.json', f'ahv-cli-{tag}-linux-x64.tar.zst',
                f'ahv-cli-{tag}-linux-arm64.tar.zst', f'ahv-cli-{tag}-linux-x64-glibc2.28.tar.zst']

    def test_fallback_below_stable_is_kept_and_nothing_older(self):
        self.point(98, 98)
        self.stored(98, 97, 96)
        self.assert_kept(98, 97)

    def test_chain_skipping_a_canary_keeps_the_stable_before_it(self):
        self.point(96, 97)
        self.stored(95, 96, 97)
        self.assert_kept(95, 96, 97)
        self.stored(98)
        self.point(96, 98)
        self.assert_kept(98, 96, 95)
        self.point(98, 98)
        self.assert_kept(98, 96)

    def test_canary_newer_than_stable_keeps_fallback_of_stable(self):
        self.point(98, 99)
        self.stored(99, 98, 97, 96)
        self.assert_kept(99, 98, 97)

    def test_unpromoted_newer_versions_expire_except_the_newest(self):
        self.point(96, 96)
        self.stored(99, 98, 97, 96, 95)
        self.assert_kept(99, 96, 95)

    def test_floor_bounds_the_fallback(self):
        self.point(98, 98, 97)
        self.stored(98, 96)
        self.assert_kept(98)
        self.stored(96)
        self.point(98, 98, 96)
        self.assert_kept(98, 96)

    def test_incomplete_fallback_candidate_is_skipped_without_error(self):
        for defect in ['orphan-archives', 'missing-archive', 'missing-manifest-with-all-archives']:
            with self.subTest(defect=defect):
                shutil.rmtree(self.channel)
                self.channel.mkdir()
                self.point(98, 98)
                self.stored(98, 96)
                self.stored(97)
                names = self.names(97)
                if defect == 'missing-archive':
                    (self.channel / names[2]).unlink()
                else:
                    (self.channel / names[0]).unlink()
                    if defect == 'orphan-archives':
                        for name in names[2:]:
                            (self.channel / name).unlink()
                self.assert_kept(98, 96)
                self.assertFalse(any((self.channel / name).exists() for name in names))

    def test_no_version_below_stable_removes_nothing_more(self):
        self.point(98, 99)
        self.stored(98, 99)
        before = {p.name: p.read_bytes() for p in self.channel.iterdir()}
        self.assert_kept(98, 99)
        self.assertEqual({p.name: p.read_bytes() for p in self.channel.iterdir()}, before)

    def test_real_case_floor_80(self):
        self.point(98, 98, 80)
        self.stored(98, 80)
        self.assert_kept(98, 80)
        self.stored(96)
        self.assert_kept(98, 96)

    def test_fallback_compares_version_numbers_not_text(self):
        self.pointers = {'stable': 'v0.2.10', 'canary': 'v0.2.10'}
        self.channels()
        self.stored(10, 9, 8)
        self.assert_kept(10, 9)
        self.pointers = {'stable': 'v0.2.11', 'canary': 'v0.2.11'}
        self.channels()
        self.stored(11, 10, 9)
        self.assertEqual(self.prune().returncode, 0)
        self.assertEqual(self.versions(), {'v0.2.11', 'v0.2.10'})

    def test_floor_without_files_is_not_an_error_and_existing_floor_files_expire(self):
        self.pointers = {'stable': 'v0.2.10', 'canary': 'v0.2.10', 'store_floor': 'v0.2.1'}
        self.channels()
        kept = self.release('v0.2.10') | self.release('v0.2.9') | {'channels.json'}
        self.release('v0.2.8')
        for floor, files in [('v0.2.1', False), ('v0.2.8', True), ('v0.2.1', False)]:
            self.pointers['store_floor'] = floor
            self.channels()
            if files:
                self.release(floor)
            result = subprocess.run(['python3', str(SCRIPTS / 'prune-releases.py'), str(self.channel)],
                                    env=self.env, capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(set(p.name for p in self.channel.iterdir()), kept)
            self.assertEqual(json.loads((self.channel / 'channels.json').read_text()), self.pointers)

    def test_malformed_floor_refuses_all_deletion(self):
        for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.10']:
            self.release(tag)
        path = self.channel / 'channels.json'
        for floor in [3, '3', 'v0.2.4５', '../v0.2.1', 'v0.2', None]:
            with self.subTest(floor=floor):
                path.write_text(json.dumps({'stable': 'v0.2.10', 'canary': 'v0.2.10', 'store_floor': floor},
                                           ensure_ascii=False), encoding='utf-8')
                before = {p.name: p.read_bytes() for p in self.channel.iterdir()}
                result = subprocess.run(['python3', str(SCRIPTS / 'prune-releases.py'), str(self.channel)],
                                        env=self.env, capture_output=True, text=True, timeout=20)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn('store_floor', result.stderr)
                self.assertEqual({p.name: p.read_bytes() for p in self.channel.iterdir()}, before)

    def test_invalid_pointer_targets_refuse_all_deletion(self):
        # Skipping any pointer's manifest/archive validation must leave an expired
        # release eligible for deletion here, making the preservation check fail.
        def snapshot():
            result = {}
            for path in self.channel.iterdir():
                mode = path.lstat().st_mode
                if stat.S_ISLNK(mode):
                    content = os.readlink(path)
                elif stat.S_ISREG(mode):
                    try:
                        content = path.read_bytes()
                    except PermissionError:
                        content = None
                else:
                    content = None
                result[path.name] = (mode, content)
            return result

        for pointer in ['stable', 'canary']:
            for defect in ['missing-manifest', 'missing-archive', 'version-mismatch',
                           'manifest-symlink', 'manifest-directory', 'archive-symlink',
                           'archive-directory', 'invalid-json', 'unreadable-manifest',
                           'archive-parent-path', 'archive-absolute-path', 'archive-subdirectory']:
                with self.subTest(pointer=pointer, defect=defect):
                    shutil.rmtree(self.channel)
                    self.channel.mkdir()
                    self.pointers = {'stable': 'v0.2.10', 'canary': 'v0.2.10', 'store_floor': 'v0.2.10'}
                    self.pointers[pointer] = 'v0.2.1'
                    self.channels()
                    for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.8', 'v0.2.9', 'v0.2.10']:
                        self.release(tag)
                    manifest = self.channel / 'v0.2.1.json'
                    archive = self.channel / 'ahv-cli-v0.2.1-linux-arm64.tar.zst'
                    if defect == 'missing-manifest':
                        manifest.unlink()
                    elif defect == 'missing-archive':
                        archive.unlink()
                    elif defect == 'version-mismatch':
                        data = json.loads(manifest.read_text())
                        data['version'] = 'v0.2.99'
                        manifest.write_text(json.dumps(data))
                    elif defect in ['manifest-symlink', 'archive-symlink']:
                        target = manifest if defect == 'manifest-symlink' else archive
                        outside = self.root / 'symlink-target'
                        outside.write_bytes(target.read_bytes())
                        target.unlink()
                        target.symlink_to(outside)
                    elif defect in ['manifest-directory', 'archive-directory']:
                        target = manifest if defect == 'manifest-directory' else archive
                        target.unlink()
                        target.mkdir()
                    elif defect == 'invalid-json':
                        manifest.write_text('{')
                    elif defect in ['archive-parent-path', 'archive-absolute-path', 'archive-subdirectory']:
                        # The named file exists, so only the plain-file-name rule can refuse it.
                        (self.root / 'outside.tar.zst').write_text('outside')
                        (self.channel / 'sub').mkdir()
                        (self.channel / 'sub' / 'inside.tar.zst').write_text('inside')
                        escaped = {'archive-parent-path': '../outside.tar.zst',
                                   'archive-absolute-path': str(self.root / 'outside.tar.zst'),
                                   'archive-subdirectory': 'sub/inside.tar.zst'}[defect]
                        data = json.loads(manifest.read_text())
                        data['packages']['linux-arm64']['file'] = escaped
                        manifest.write_text(json.dumps(data))
                    else:
                        unreadable_bytes = manifest.read_bytes()
                        manifest.chmod(0)
                    before = snapshot()
                    result = subprocess.run(['python3', str(SCRIPTS / 'prune-releases.py'), str(self.channel)],
                                            env=self.env, capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertIn('v0.2.1', result.stderr)
                    self.assertEqual(snapshot(), before)
                    if defect == 'unreadable-manifest':
                        manifest.chmod(0o644)
                        self.assertEqual(manifest.read_bytes(), unreadable_bytes)

    def test_expired_manifest_is_removed_before_its_archives(self):
        # An interrupted cleanup must never leave <tag>.json naming archives already gone:
        # the CMS would treat that tag as a rollback target.
        spec = importlib.util.spec_from_file_location('prune_releases', SCRIPTS / 'prune-releases.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.pointers = {'stable': 'v0.2.10', 'canary': 'v0.2.10', 'store_floor': 'v0.2.8'}
        self.channels()
        for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.8', 'v0.2.9', 'v0.2.10']:
            self.release(tag)
        unlink = module.Path.unlink
        order = []
        def recording_unlink(path, *args, **kwargs):
            order.append(path.name)
            return unlink(path, *args, **kwargs)
        with patch.object(module.Path, 'unlink', recording_unlink):
            module.prune(self.channel)
        for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.8']:
            removed = [name for name in order if tag + '.' in name or f'-{tag}-' in name]
            self.assertEqual(len(removed), 4, removed)
            self.assertEqual(removed[0], f'{tag}.json', removed)

    def test_promote_warns_when_cleanup_fails_after_stable_moves(self):
        self.pointers = {'stable': 'v0.2.56', 'canary': 'invalid-tag', 'store_floor': 'v0.2.57'}
        self.channels()
        for tag in ['v0.2.56', 'v0.2.57', 'v0.2.58', 'v0.2.59', 'v0.2.60', 'v0.2.61']:
            self.release(tag)
        before = {p.name: p.read_bytes() for p in self.channel.iterdir() if p.name != 'channels.json'}
        result = subprocess.run(['bash', str(SCRIPTS / 'promote.sh'), 'v0.2.60', str(self.channel)],
                                env=self.env, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads((self.channel / 'channels.json').read_text())['stable'], 'v0.2.60')
        self.assertEqual((self.channel / 'manifest.json').read_bytes(), before['v0.2.60.json'])
        self.assertIn('stable → v0.2.60 OK; dọn kho lỗi: prune: invalid or missing channel pointer: canary; '
                      'chạy lại prune-releases.py', result.stderr)
        self.assertEqual({p.name: p.read_bytes() for p in self.channel.iterdir()
                          if p.name not in ['channels.json', 'manifest.json']}, before)

    def test_changed_pointer_or_replaced_artifact_stops_a_stale_plan(self):
        spec = importlib.util.spec_from_file_location('prune_releases', SCRIPTS / 'prune-releases.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        scandir = os.scandir
        for change in ['pointer', 'artifact']:
            with self.subTest(change=change):
                self.pointers['store_floor'] = 'v0.2.1'
                self.channels()
                for tag in ['v0.2.1', 'v0.2.2', 'v0.2.3', 'v0.2.8', 'v0.2.9', 'v0.2.10']:
                    self.release(tag)
                @contextmanager
                def concurrent_writer(directory):
                    with scandir(directory) as entries:
                        yield entries
                    if change == 'pointer':
                        self.pointers['store_floor'] = 'v0.2.3'
                        self.channels()
                    else:
                        target = self.channel / 'v0.2.3.json'
                        replacement = self.channel / 'replacement.tmp'
                        replacement.write_text('replacement must survive')
                        replacement.replace(target)
                with patch.object(module.os, 'scandir', concurrent_writer):
                    with self.assertRaisesRegex(ValueError, 'changed during cleanup'):
                        module.prune(self.channel)
                self.assertTrue((self.channel / 'v0.2.3.json').exists())

    def test_promote_releases_the_old_stable_after_pointer_moves(self):
        self.pointers = {'stable': 'v0.2.56', 'canary': 'v0.2.61', 'store_floor': 'v0.2.57'}
        self.channels()
        for tag in ['v0.2.56', 'v0.2.57', 'v0.2.58', 'v0.2.59', 'v0.2.60', 'v0.2.61']:
            self.release(tag)
        result = subprocess.run(['bash', str(SCRIPTS / 'promote.sh'), 'v0.2.60', str(self.channel)],
                                env=self.env, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        # The old stable v0.2.56 is below the floor; v0.2.59 is the new fallback.
        for tag in ['v0.2.56', 'v0.2.57', 'v0.2.58']:
            self.assertFalse((self.channel / f'{tag}.json').exists(), tag)
        for tag in ['v0.2.59', 'v0.2.60', 'v0.2.61']:
            self.assertTrue((self.channel / f'{tag}.json').exists(), tag)
        self.assertEqual(json.loads((self.channel / 'manifest.json').read_text())['version'], 'v0.2.60')

    def test_cleanup_mirror_and_promote_wait_for_the_channel_writer(self):
        commands = [
            ['python3', str(SCRIPTS / 'prune-releases.py'), str(self.channel)],
            ['bash', str(SCRIPTS / 'mirror-prebuilt.sh'), str(self.channel)],
            ['bash', str(SCRIPTS / 'promote.sh'), 'v0.2.60', str(self.channel)],
        ]
        for command in commands:
            with self.subTest(command=command[1]):
                self.pointers = {'stable': 'v0.2.61', 'canary': 'v0.2.61', 'store_floor': 'v0.2.57'}
                self.channels()
                for tag in ['v0.2.56', 'v0.2.57', 'v0.2.59', 'v0.2.60', 'v0.2.61']:
                    self.release(tag)
                lock = os.open(self.channel, os.O_RDONLY)
                (self.root / 'requested').unlink(missing_ok=True)
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    process = subprocess.Popen(command, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                    waited = False
                    try:
                        process.communicate(timeout=0.3)
                    except subprocess.TimeoutExpired:
                        waited = True
                    finally:
                        while_locked = json.loads((self.channel / 'channels.json').read_text())
                        requested_while_locked = (self.root / 'requested').exists()
                        # The queued cleaner must use this latest pointer after acquiring the lock.
                        self.pointers['canary'] = 'v0.2.56'
                        self.channels()
                        fcntl.flock(lock, fcntl.LOCK_UN)
                    out, err = process.communicate(timeout=20)
                finally:
                    os.close(lock)
                self.assertTrue(waited, f'did not wait for writer: {out!r} {err!r}')
                self.assertEqual(while_locked['stable'], 'v0.2.61')
                self.assertFalse(requested_while_locked)
                self.assertEqual(process.returncode, 0, err)
                self.assertTrue((self.channel / 'v0.2.56.json').exists())

    def test_release_leaves_canary_until_the_archives_exist_then_prunes(self):
        # Execute the real release orchestrator in a fixture tree. All build,
        # smoke and git operations are replaced; no tag or remote is touched.
        fork = self.root / 'fork'
        prod = fork / 'scripts' / 'prod'
        (prod / 'tests').mkdir(parents=True)
        for name in ['release-cli.sh', 'prune-releases.py']:
            shutil.copyfile(SCRIPTS / name, prod / name)
        release_script = prod / 'release-cli.sh'
        release_script.write_text(release_script.read_text().replace('/tmp/ahv-release-build-', str(self.root / 'release-build-')))
        git = self.bin / 'git'
        git.write_text('''#!/bin/sh
case "$1" in
  rev-parse) case "$2" in --abbrev-ref) echo master;; *) echo true;; esac;;
  tag) case "$*" in *--sort*) echo v0.2.100;; esac;;
  rev-list) echo 1;;
  push) printf pushed > "$HOME/pushed";;
  status|fetch) :;;
  *) echo "unexpected fake git command: $*" >&2; exit 1;;
esac
''')
        git.chmod(0o755)
        (prod / 'install.sh').write_text('''#!/bin/sh
mkdir -p "$AHV_HOME/bin"
cat > "$AHV_HOME/bin/ahv" <<'CLI'
#!/bin/sh
case "$1" in
  --version) echo 'ahv v0.2.101';;
  doctor) echo '{"ok":true,"error_count":0}';;
  login) echo '{"providers":{"claude":{}}}';;
  *) exit 1;;
esac
CLI
chmod +x "$AHV_HOME/bin/ahv"
''')
        (prod / 'smoke-run.sh').write_text('echo fixture-smoke\n')
        for name in ['test-browser-playwright.sh', 'test-no-telemetry.sh']:
            (prod / 'tests' / name).write_text('exit 0\n')
        (prod / 'tests' / 'test-subscriptions-keep-session.mjs').write_text('process.exit(0)\n')
        (prod / 'build-prebuilt.sh').write_text('''#!/bin/sh
mkdir -p "$2"
printf '{"version":"%s","packages":{}}' "$1" > "$2/$1.json"
printf bytes > "$2/ahv-cli-$1-linux-x64.tar.zst"
''')
        self.pointers = {'stable': 'v0.2.90', 'canary': 'v0.2.100', 'store_floor': 'v0.2.91'}
        self.channels()
        for tag in ['v0.2.90', 'v0.2.91', 'v0.2.98', 'v0.2.99', 'v0.2.100']:
            self.release(tag)
        env = dict(self.env, AHV_RELEASE_DIR=str(self.channel),
                   AHV_BUILD_HOME=str(self.root / 'build'), AHV_BUILD_USER=str(os.getuid()))
        # id -un must agree with BUILD_USER; no sudo/account switch is allowed.
        identity = self.bin / 'id'
        identity.write_text(f'#!/bin/sh\necho {os.getuid()}\n')
        identity.chmod(0o755)
        lock = os.open(self.channel, os.O_RDONLY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            process = subprocess.Popen(['bash', str(prod / 'release-cli.sh')], env=env,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                with self.assertRaises(subprocess.TimeoutExpired):
                    process.communicate(timeout=0.7)
                published_while_locked = (self.channel / 'v0.2.101.json').exists()
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
                out, err = process.communicate(timeout=20)
        finally:
            os.close(lock)
        self.assertFalse(published_while_locked)
        self.assertEqual(process.returncode, 0, out + err)
        self.assertEqual((self.root / 'pushed').read_text(), 'pushed')
        # CI has not built v0.2.101 yet: canary hosts keep v0.2.100 until mirror-prebuilt.sh has every archive.
        channels = json.loads((self.channel / 'channels.json').read_text())
        self.assertEqual((channels['canary'], channels.get('canary_next')), ('v0.2.100', 'v0.2.101'))
        for tag in ['v0.2.98', 'v0.2.99']:
            self.assertFalse((self.channel / f'{tag}.json').exists(), tag)
        self.assertFalse((self.channel / 'v0.2.91.json').exists())
        for tag in ['v0.2.90', 'v0.2.100', 'v0.2.101']:
            self.assertTrue((self.channel / f'{tag}.json').exists(), tag)


if __name__ == '__main__':
    unittest.main()
