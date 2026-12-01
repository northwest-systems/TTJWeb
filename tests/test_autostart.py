import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import autostart
import release_update


class AutostartTests(unittest.TestCase):
    def test_daemon_executable_is_outside_the_script_environment(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            managed = root / "managed Python"
            managed.mkdir()
            console = managed / "python.exe"
            windowless = managed / "pythonw.exe"
            windowless.touch()
            with (
                patch.object(sys, "platform", "win32"),
                patch.object(sys, "executable", str(root / "cached environment" / "python.exe")),
                patch.object(sys, "_base_executable", str(console), create=True),
            ):
                self.assertEqual(autostart.daemon_interpreter(), str(windowless))

    def test_register_records_absolute_paths_and_port(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            core = root / "Core files" / "ttjcore"
            launcher = root / "Web files" / "ttjweb"
            home = root / "profile files"
            with (
                patch.object(sys, "platform", "win32"),
                patch("release_update.shutil.which", return_value=str(core)),
                patch("autostart.daemon_interpreter", return_value=str(root / "pythonw.exe")),
                patch("autostart.configure") as configure,
            ):
                code = release_update.autostart_command(
                    root, ["register", "--home", str(home), "--port", "9001"], launcher,
                )
            self.assertEqual(code, 0)
            configure.assert_called_once_with("register", [
                str(root / "pythonw.exe"), str(launcher), "_launch-autostart", str(root),
                "--home", str(home), "--core", str(core), "--port", "9001",
            ])

    def test_windows_task_keeps_executable_and_quoted_arguments_separate(self):
        command = ["Program Files/Python/python.exe", "Web files/ttjweb", "_launch-autostart", "Web data"]
        with patch("autostart.subprocess.run") as run:
            autostart.windows_task("register", command)
        args, kwargs = run.call_args
        self.assertEqual(args[0][:4], ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand"])
        self.assertEqual(json.loads(kwargs["input"]), {
            "action": "register",
            "program": command[0],
            "arguments": '"Web files/ttjweb" _launch-autostart "Web data"',
            "directory": str(Path(command[1]).parent),
        })
        self.assertTrue(kwargs["check"])

    def test_macos_agent_register_and_unregister(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            installed = root / "Library" / "LaunchAgents" / f"{autostart.LABEL}.plist"
            launcher = root / "Web files" / "ttjweb"
            command = ["/usr/bin/python3", str(launcher), "_launch-autostart", str(root)]
            with patch.object(Path, "home", return_value=root):
                autostart.macos_agent("register", command)
                entry = plistlib.loads(installed.read_bytes())
                self.assertEqual(entry["ProgramArguments"], command)
                self.assertEqual(entry["WorkingDirectory"], str(launcher.parent))
                self.assertTrue(entry["RunAtLoad"])
                with (
                    patch.object(autostart.os, "getuid", return_value=501, create=True),
                    patch("autostart.subprocess.run", return_value=subprocess.CompletedProcess([], 0)) as run,
                ):
                    autostart.macos_agent("unregister", None)
                self.assertEqual(
                    [call.args[0][1:] for call in run.call_args_list],
                    [["print", f"gui/501/{autostart.LABEL}"], ["bootout", f"gui/501/{autostart.LABEL}"]],
                )
                self.assertFalse(installed.exists())

    def test_launch_uses_current_release_and_runs_server_in_the_managed_process(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "current").write_text("release-next\n", encoding="utf-8")
            web = root / "releases" / "release-next" / "web"
            result = subprocess.CompletedProcess([], 0)
            core = str(web / release_update.CORE_BINARY)
            script = str(web / "server.py")

            def run_server(path, *, run_name):
                self.assertEqual((path, run_name), (script, "__main__"))
                self.assertEqual(sys.path[0], str(web))
                self.assertEqual(sys.argv, [script, "--core", core, "--port", "9001"])

            with (
                patch("release_update.subprocess.run", return_value=result) as run,
                patch("release_update.runpy.run_path", side_effect=run_server) as serve,
            ):
                code = release_update.launch_autostart([str(root), "--port", "9001"], root / "ttjweb")
            self.assertEqual(code, 0)
            flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
            run.assert_called_once_with([core, "ensure"], check=True, stdout=subprocess.DEVNULL, creationflags=flags)
            serve.assert_called_once()
