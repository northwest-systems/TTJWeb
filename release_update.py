"""Install a compatible public TTJWeb and TTJCore release as a pair."""

import argparse
import json
import os
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import autostart


ORG = "northwest-systems"
CORE_BINARY = "ttjcore.exe" if os.name == "nt" else "ttjcore"
TAG = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+")


def installation():
    default = Path.home() / ".local" / "share" / "ttjweb"
    return Path(os.environ.get("TTJWEB_HOME") or default).expanduser().resolve()


def installed_release(root):
    try:
        selected = (root / "current").read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return None
    if not re.fullmatch(r"release-[A-Za-z0-9_-]+", selected):
        raise ValueError("TTJWeb のインストール情報が不正です。")
    return root / "releases" / selected


def release_tag(repository, tag=None):
    selector = f"tags/{tag}" if tag else "latest"
    request = Request(
        f"https://api.github.com/repos/{ORG}/{repository}/releases/{selector}",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "TTJWeb"},
    )
    try:
        with urlopen(request, timeout=20) as response:
            release = json.load(response)
    except HTTPError as error:
        if error.code == 404:
            raise ValueError(f"{repository} の公開リリースが見つかりません（{tag or '最新版'}）。") from error
        raise
    version = release.get("tag_name")
    if (
        not isinstance(version, str) or not TAG.fullmatch(version)
        or release.get("draft") or release.get("prerelease")
        or (tag and version != tag)
    ):
        raise ValueError(f"{repository} の公開リリース情報が不正です。")
    return version


def clone_release(repository, tag, destination):
    subprocess.run(
        ["git", "clone", "--depth", "1", "--branch", tag, "--",
         f"https://github.com/{ORG}/{repository}.git", str(destination)],
        check=True,
    )


def prepare_release(web, core, cargo_target):
    web_tag = release_tag("TTJWeb")
    clone_release("TTJWeb", web_tag, web)
    core_tag = (web / "ttjcore-release").read_text(encoding="utf-8").strip()
    if not TAG.fullmatch(core_tag):
        raise ValueError("TTJWeb リリースの TTJCore バージョンが不正です。")
    release_tag("TTJCore", core_tag)
    clone_release("TTJCore", core_tag, core)
    subprocess.run(
        ["cargo", "build", "--locked", "--release", "--bin", "ttjcore",
         "--manifest-path", str(core / "Cargo.toml"), "--target-dir", str(cargo_target)],
        check=True,
    )
    shutil.copy2(cargo_target / "release" / CORE_BINARY, web / CORE_BINARY)
    subprocess.run([sys.executable, str(web / "server.py"), "--help"], check=True, stdout=subprocess.DEVNULL)
    if not (web / "ttjweb").is_file():
        raise ValueError("TTJWeb リリースに起動コマンドがありません。")
    return web_tag, core_tag


@contextmanager
def update_lock(root):
    root.mkdir(parents=True, exist_ok=True)
    with (root / "update.lock").open("a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise ValueError("TTJWeb の更新が実行中です。") from error
        yield


def core_command(executable, home, command):
    return [str(executable), *(["--home", home] if home else []), command]


def remove_tree(path, *, retries=3, delay=0.05):
    target_root = Path(path)
    if not target_root.exists():
        return

    def clear_readonly(func, target, _exc):
        for candidate in (Path(target), Path(target).parent):
            try:
                mode = candidate.stat().st_mode
                os.chmod(candidate, mode | stat.S_IWRITE | stat.S_IREAD)
            except OSError:
                pass
        func(target)

    handler = {"onexc": clear_readonly} if sys.version_info >= (3, 12) else {"onerror": clear_readonly}
    for attempt in range(retries + 1):
        try:
            shutil.rmtree(target_root, **handler)
            return
        except PermissionError:
            if attempt >= retries:
                raise
            time.sleep(delay * (attempt + 1))


def cleanup_tree(path, label):
    try:
        remove_tree(path)
    except OSError as error:
        print(
            f"ttjweb: 警告: {label}を削除できませんでした。手動で削除してください: {path} ({error})",
            file=sys.stderr,
        )


def replace_process(command):
    if os.name == "nt":
        return subprocess.run(command, check=False).returncode
    os.execv(command[0], command)


def stop_installed_core(root, home):
    previous = installed_release(root)
    if previous is None:
        return None, False
    executable = previous / "web" / CORE_BINARY
    if not executable.is_file():
        return None, False
    stopped = subprocess.run(
        core_command(executable, home, "stop"),
        check=False, capture_output=True, text=True, encoding="utf-8",
    )
    if stopped.returncode != 0:
        return executable, False
    try:
        payload = json.loads(stopped.stdout or "{}")
    except json.JSONDecodeError:
        payload = {}
    result = payload.get("result")
    was_running = bool(result.get("stopping") if isinstance(result, dict) else payload.get("stopping"))
    return executable, was_running


def update(root, home):
    with update_lock(root):
        releases = root / "releases"
        releases.mkdir(exist_ok=True)
        stage = Path(tempfile.mkdtemp(prefix="release-", dir=releases))
        web = stage / "web"
        pointer = root / "pending"
        migration_complete = False
        previous_core = None
        stopped_previous = False
        try:
            source = Path(tempfile.mkdtemp(prefix="ttjweb-core-"))
            try:
                web_tag, core_tag = prepare_release(web, source / "core", root / "build")
            finally:
                cleanup_tree(source, "一時ディレクトリ")
            pointer.write_text(stage.name + "\n", encoding="utf-8")
            previous_core, stopped_previous = stop_installed_core(root, home)
            executable = web / CORE_BINARY
            migration = subprocess.run(
                core_command(executable, home, "migrate"), check=True, capture_output=True, text=True,
                encoding="utf-8",
            )
            migration_complete = True
            result = json.loads(migration.stdout)
            pointer.replace(root / "current")
            if result.get("was_running") or stopped_previous:
                subprocess.run(core_command(executable, home, "ensure"), check=True)
            status = "移行しました" if result.get("migrated") else "移行は不要でした"
            print(f"TTJWeb {web_tag}、TTJCore {core_tag} に更新しました。DB は{status}。")
        except subprocess.CalledProcessError as error:
            if error.stderr:
                raise ValueError(error.stderr.strip()) from error
            raise
        finally:
            if not migration_complete:
                pointer.unlink(missing_ok=True)
                cleanup_tree(stage, "途中のリリース")
                if stopped_previous and previous_core is not None:
                    subprocess.run(
                        core_command(previous_core, home, "ensure"),
                        check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    )


def serve(root, argv):
    parser = argparse.ArgumentParser(prog="ttjweb serve", add_help=False)
    parser.add_argument("--home")
    args, rest = parser.parse_known_args(argv)
    selected = installed_release(root)
    if selected is None:
        raise ValueError("先に ttjweb update で公開リリースをインストールしてください。")
    web = selected / "web"
    executable = web / CORE_BINARY
    command = server_command(web, executable, args.home, rest)
    if "-h" not in rest and "--help" not in rest:
        subprocess.run(core_command(executable, args.home, "ensure"), check=True, stdout=subprocess.DEVNULL)
    return replace_process(command)


def server_command(web, executable, home, options):
    command = [sys.executable, str(web / "server.py"), "--core", str(executable)]
    if home:
        command += ["--home", home]
    return [*command, *options]


def autostart_command(root, argv, launcher):
    parser = argparse.ArgumentParser(
        prog="ttjweb autostart", description="Windows または macOS のログイン時に TTJWeb を起動する",
    )
    actions = parser.add_subparsers(dest="action", required=True)
    register = actions.add_parser("register", help="自動起動を登録または更新する")
    register.add_argument("--home", help="起動する TTJCore プロファイル")
    register.add_argument("--core", help="TTJCore 実行ファイル。未指定ならインストール済みの組か PATH を使う")
    register.add_argument("--port", type=int, help="TTJWeb の HTTP ポート")
    actions.add_parser("unregister", help="自動起動の登録を解除する")
    args = parser.parse_args(argv)

    if args.action == "unregister":
        autostart.configure("unregister")
        print("TTJWeb の自動起動登録を解除しました。")
        return 0
    if sys.platform not in {"win32", "darwin"}:
        raise ValueError("TTJWeb の自動起動設定は Windows と macOS に対応しています。")
    if args.port is not None and not 1 <= args.port <= 65535:
        parser.error("--port は 1 から 65535 の範囲で指定してください。")

    command = [autostart.daemon_interpreter(), str(launcher.resolve()), "_launch-autostart", str(root)]
    home = args.home or os.environ.get("TTJCORE_HOME")
    if home:
        command += ["--home", str(Path(home).expanduser().resolve())]
    if args.core or installed_release(root) is None:
        core = shutil.which(os.path.expanduser(args.core or "ttjcore"))
        if not core:
            raise ValueError("TTJCore が見つかりません。ttjweb update か --core を使ってください。")
        command += ["--core", str(Path(core).resolve())]
    if args.port is not None:
        command += ["--port", str(args.port)]
    autostart.configure("register", command)
    print("TTJWeb の自動起動を登録しました。次回のログイン時に起動します。")
    return 0


def launch_autostart(argv, launcher):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("root", type=Path)
    parser.add_argument("--home")
    parser.add_argument("--core", type=Path)
    parser.add_argument("--port")
    args = parser.parse_args(argv)
    selected = installed_release(args.root)
    web = selected / "web" if selected else launcher.resolve().parent
    executable = args.core or web / CORE_BINARY
    creation_flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    subprocess.run(
        core_command(executable, args.home, "ensure"),
        check=True, stdout=subprocess.DEVNULL, creationflags=creation_flags,
    )
    options = ["--port", args.port] if args.port else []
    # The OS must own the serving process so stopping the task stops the server.
    _, script, *server_args = server_command(web, executable, args.home, options)
    launcher_args = sys.argv
    sys.argv = [script, *server_args]
    sys.path.insert(0, str(web))
    try:
        with (
            open(os.devnull, "w", encoding="utf-8") as sink,
            redirect_stdout(sys.stdout if sys.stdout is not None else sink),
            redirect_stderr(sys.stderr if sys.stderr is not None else sink),
        ):
            runpy.run_path(script, run_name="__main__")
    finally:
        sys.path.pop(0)
        sys.argv = launcher_args
    return 0


def main(argv, launcher):
    mode = argv[0] if argv else None
    try:
        if mode == "_launch-autostart":
            return launch_autostart(argv[1:], launcher)
        root = installation()
        if mode == "autostart":
            return autostart_command(root, argv[1:], launcher)
        selected = installed_release(root)
        if selected:
            active = selected / "web" / "ttjweb"
            if launcher.resolve() != active.resolve():
                return replace_process([sys.executable, str(active), *argv])
        if mode == "update":
            parser = argparse.ArgumentParser(prog="ttjweb update", description="公開リリースに更新して Core の DB を移行する")
            parser.add_argument("--home", help="移行する TTJCore プロファイル")
            args = parser.parse_args(argv[1:])
            update(root, args.home)
            return 0
        if mode == "serve":
            return serve(root, argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"ttjweb: {error}", file=sys.stderr)
        return 1

    from server import terminal_main

    return terminal_main(argv, prog="ttjweb", pixel_only=True)
