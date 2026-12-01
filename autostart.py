"""Register TTJWeb to start when the current user signs in."""

import base64
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile


LABEL = "com.northwest-systems.ttjweb"

WINDOWS_TASK = r"""
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$options = [Console]::In.ReadToEnd() | ConvertFrom-Json
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = "TTJWeb-$($identity.User.Value)"
if ($options.action -eq 'unregister') {
    $task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
    if ($task) {
        if ($task.State -eq 'Running') {
            Stop-ScheduledTask -TaskName $name -TaskPath '\'
            for ($attempt = 0; $attempt -lt 20; $attempt++) {
                $task = Get-ScheduledTask -TaskName $name -TaskPath '\'
                if ($task.State -ne 'Running') { break }
                Start-Sleep -Milliseconds 250
            }
            if ($task.State -eq 'Running') { throw 'TTJWeb is still running.' }
        }
        Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
    }
    exit
}
$action = New-ScheduledTaskAction -Execute $options.program -Argument $options.arguments -WorkingDirectory $options.directory
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
"""


def daemon_interpreter():
    # A uv script environment is cached and can be removed after registration.
    interpreter = Path(getattr(sys, "_base_executable", sys.executable)).resolve()
    if sys.platform == "win32":
        interpreter = interpreter.with_name("pythonw.exe")
        if not interpreter.is_file():
            raise ValueError("バックグラウンド起動に必要な pythonw.exe が見つかりません。")
    return str(interpreter)


def configure(action, command=None):
    if sys.platform == "win32":
        windows_task(action, command)
    elif sys.platform == "darwin":
        macos_agent(action, command)
    else:
        raise ValueError("TTJWeb の自動起動設定は Windows と macOS に対応しています。")


def windows_task(action, command):
    options = {"action": action}
    if command:
        options.update(
            program=command[0],
            arguments=subprocess.list2cmdline(command[1:]),
            directory=str(Path(command[1]).parent),
        )
    script = base64.b64encode(WINDOWS_TASK.encode("utf-16-le")).decode("ascii")
    subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", script],
        check=True,
        input=json.dumps(options),
        encoding="utf-8",
    )


def macos_agent(action, command):
    directory = Path.home() / "Library" / "LaunchAgents"
    destination = directory / f"{LABEL}.plist"
    if action == "unregister":
        service = f"gui/{os.getuid()}/{LABEL}"
        loaded = subprocess.run(
            ["/bin/launchctl", "print", service],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if loaded.returncode == 0:
            subprocess.run(["/bin/launchctl", "bootout", service], check=True)
        destination.unlink(missing_ok=True)
        return

    directory.mkdir(parents=True, exist_ok=True)
    contents = {
        "Label": LABEL,
        "ProgramArguments": command,
        "RunAtLoad": True,
        "WorkingDirectory": str(Path(command[1]).parent),
    }
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as stage:
        temporary = Path(stage.name)
        try:
            plistlib.dump(contents, stage)
            stage.close()
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
