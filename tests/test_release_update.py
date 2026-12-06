import io
import os
import stat
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import release_update


class ReleaseUpdateTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.current = self.root / "current"
        self.current.write_text("release-existing\n", encoding="utf-8")
        self.home = str(self.root / "profile")
        prepare = patch("release_update.prepare_release", side_effect=self.prepare)
        prepare.start()
        self.addCleanup(prepare.stop)

    def prepare(self, web, core_source, cargo_target):
        web.mkdir()
        self.stage = web.parent
        return "v0.1.0", "v0.2.0"

    def create_previous_core(self):
        previous = self.root / "releases" / "release-existing" / "web" / release_update.CORE_BINARY
        previous.parent.mkdir(parents=True, exist_ok=True)
        previous.write_text("", encoding="utf-8")
        return previous

    def test_activates_pair_after_migrating_and_restarts_running_core(self):
        def run(command, **options):
            executable, selector, home, action = command
            self.assertEqual(Path(executable), self.stage / "web" / release_update.CORE_BINARY)
            self.assertEqual((selector, home), ("--home", self.home))
            if action == "migrate":
                self.assertEqual(self.current.read_text(encoding="utf-8"), "release-existing\n")
                return subprocess.CompletedProcess(command, 0, stdout='{"migrated":true,"was_running":true}')
            self.assertEqual(action, "ensure")
            self.assertEqual(release_update.installed_release(self.root), self.stage)
            return subprocess.CompletedProcess(command, 0)

        with patch("release_update.subprocess.run", side_effect=run) as commands, redirect_stdout(io.StringIO()):
            release_update.update(self.root, self.home)
        self.assertEqual([call.args[0][-1] for call in commands.call_args_list], ["migrate", "ensure"])

    def test_stops_previous_core_before_cross_protocol_migration_and_restarts_new_core(self):
        previous = self.create_previous_core()
        old_running = True

        def run(command, **options):
            nonlocal old_running
            executable, selector, home, action = command
            self.assertEqual((selector, home), ("--home", self.home))
            if action == "stop":
                self.assertEqual(Path(executable), previous)
                old_running = False
                return subprocess.CompletedProcess(
                    command, 0, stdout='{"protocol":"TTJ/1.2.0","result":{"stopping":true}}',
                )
            if action == "migrate":
                self.assertEqual(Path(executable), self.stage / "web" / release_update.CORE_BINARY)
                self.assertFalse(old_running)
                return subprocess.CompletedProcess(command, 0, stdout='{"migrated":true,"was_running":false}')
            self.assertEqual(action, "ensure")
            self.assertEqual(Path(executable), self.stage / "web" / release_update.CORE_BINARY)
            self.assertEqual(release_update.installed_release(self.root), self.stage)
            return subprocess.CompletedProcess(command, 0)

        with patch("release_update.subprocess.run", side_effect=run) as commands, redirect_stdout(io.StringIO()):
            release_update.update(self.root, self.home)
        self.assertEqual(
            [(Path(call.args[0][0]), call.args[0][-1]) for call in commands.call_args_list],
            [
                (previous, "stop"),
                (self.stage / "web" / release_update.CORE_BINARY, "migrate"),
                (self.stage / "web" / release_update.CORE_BINARY, "ensure"),
            ],
        )

    def test_does_not_activate_pair_when_migration_fails(self):
        failure = subprocess.CalledProcessError(1, ["ttjcore", "migrate"], stderr="invalid legacy data")
        with patch("release_update.subprocess.run", side_effect=failure), self.assertRaisesRegex(
            ValueError, "invalid legacy data",
        ):
            release_update.update(self.root, self.home)
        self.assertEqual(self.current.read_text(encoding="utf-8"), "release-existing\n")
        self.assertFalse(self.stage.exists())

    def test_rollback_removes_readonly_git_files_and_restarts_stopped_previous_core(self):
        previous = self.create_previous_core()

        def prepare_with_readonly(web, core_source, cargo_target):
            self.prepare(web, core_source, cargo_target)
            pack = web / ".git" / "objects" / "pack" / "pack-test.idx"
            pack.parent.mkdir(parents=True, exist_ok=True)
            pack.write_text("readonly", encoding="utf-8")
            os.chmod(pack, stat.S_IREAD)
            return "v0.2.0", "v0.3.0"

        def run(command, **options):
            executable, _selector, _home, action = command
            if action == "stop":
                self.assertEqual(Path(executable), previous)
                return subprocess.CompletedProcess(
                    command, 0, stdout='{"protocol":"TTJ/1.2.0","result":{"stopping":true}}',
                )
            if action == "migrate":
                raise subprocess.CalledProcessError(1, command, stderr="migration failed")
            self.assertEqual(action, "ensure")
            self.assertEqual(Path(executable), previous)
            return subprocess.CompletedProcess(command, 0)

        with (
            patch("release_update.prepare_release", side_effect=prepare_with_readonly),
            patch("release_update.subprocess.run", side_effect=run) as commands,
            self.assertRaisesRegex(ValueError, "migration failed"),
        ):
            release_update.update(self.root, self.home)
        self.assertEqual(self.current.read_text(encoding="utf-8"), "release-existing\n")
        self.assertFalse(self.stage.exists())
        self.assertEqual(
            [(Path(call.args[0][0]), call.args[0][-1]) for call in commands.call_args_list],
            [(previous, "stop"), (self.stage / "web" / release_update.CORE_BINARY, "migrate"), (previous, "ensure")],
        )
