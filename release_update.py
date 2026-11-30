"""Install a compatible public TTJWeb and TTJCore release as a pair."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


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


def update(root, home):
    with update_lock(root):
        releases = root / "releases"
        releases.mkdir(exist_ok=True)
        stage = Path(tempfile.mkdtemp(prefix="release-", dir=releases))
        web = stage / "web"
        pointer = root / "pending"
        migration_complete = False
        try:
            with tempfile.TemporaryDirectory(prefix="ttjweb-core-") as source:
                web_tag, core_tag = prepare_release(web, Path(source) / "core", root / "build")
            pointer.write_text(stage.name + "\n", encoding="utf-8")
            executable = web / CORE_BINARY
            migration = subprocess.run(
                core_command(executable, home, "migrate"), check=True, capture_output=True, text=True,
                encoding="utf-8",
            )
            migration_complete = True
            result = json.loads(migration.stdout)
            pointer.replace(root / "current")
            if result.get("was_running"):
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
                shutil.rmtree(stage)


def serve(root, argv):
    parser = argparse.ArgumentParser(prog="ttjweb serve", add_help=False)
    parser.add_argument("--home")
    args, rest = parser.parse_known_args(argv)
    selected = installed_release(root)
    if selected is None:
        raise ValueError("先に ttjweb update で公開リリースをインストールしてください。")
    web = selected / "web"
    executable = web / CORE_BINARY
    command = [sys.executable, str(web / "server.py"), "--core", str(executable)]
    if args.home:
        command += ["--home", args.home]
    if "-h" not in rest and "--help" not in rest:
        subprocess.run(core_command(executable, args.home, "ensure"), check=True, stdout=subprocess.DEVNULL)
    os.execv(sys.executable, [*command, *rest])


def main(argv, launcher):
    mode = argv[0] if argv else None
    try:
        root = installation()
        selected = installed_release(root)
        if selected:
            active = selected / "web" / "ttjweb"
            if launcher.resolve() != active.resolve():
                os.execv(sys.executable, [sys.executable, str(active), *argv])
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
