import io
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

    def test_does_not_activate_pair_when_migration_fails(self):
        failure = subprocess.CalledProcessError(1, ["ttjcore", "migrate"], stderr="invalid legacy data")
        with patch("release_update.subprocess.run", side_effect=failure), self.assertRaisesRegex(
            ValueError, "invalid legacy data",
        ):
            release_update.update(self.root, self.home)
        self.assertEqual(self.current.read_text(encoding="utf-8"), "release-existing\n")
        self.assertFalse(self.stage.exists())
