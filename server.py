# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///

"""Local browser UI for TTJCore."""
import argparse
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import shlex
import shutil
import struct
import subprocess
import sys
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from artifact_preview import PreviewError, preview

READ = {
    "project.board", "project.get", "task.get", "task.list",
    "ticket.brief", "ticket.get", "job.get", "job.list",
    "run.list", "timeline.list", "watch.list", "icons.list",
    "artifact.get", "artifact.list", "finding.get", "finding.list",
    "project.list",
    "project.snapshot",
    "ticket.list",
    "ticket.snapshot",
    "worker.list",
    "knowledge.get",
    "knowledge.list",
    "events.wait", "events.list",
    "context.get", "context.transition", "context.resume",
}
EDIT = {
    "project.create",
    "project.update",
    "project.delete",
    "task.create",
    "task.create_one_shot",
    "task.update",
    "task.delete",
    "task.purge",
    "ticket.create",
    "ticket.update",
    "ticket.delete",
    "job.create",
    "worker.create",
    "worker.update",
    "worker.delete",
    "knowledge.create",
    "knowledge.update",
    "knowledge.delete",
    "status.set",
    "handoff.set",
    "handoff.clear",
    "icons.upsert",
    "icons.delete",
    "context.set",
}
EXECUTE = {"run.start", "run.wait", "run.finish"}
WRITE = EDIT | EXECUTE
LEGACY_PROTOCOL = "TTJ/1.0.0"
CURRENT_PROTOCOL = "TTJ/2.0.0"
READ_ONLY_PROTOCOLS = {LEGACY_PROTOCOL, "TTJ/1.1.0"}
LEGACY_READ = {"project.list", "project.snapshot", "knowledge.get", "knowledge.list", "events.wait"}
HTML_ROUTES = {"/", "/tree", "/kanban", "/list", "/timeline", "/settings"}
PUBLIC_AUTH_ASSETS = {
    "/style.css",
    "/favicon.ico",
    "/assets/app-icon.png",
    "/assets/app-icon-light.png",
    "/assets/app-icon-white.png",
    "/assets/app-icon-black.png",
}
SESSION_COOKIE_NAME = "ttjweb_session"

STATIC = {
    "/": ("index.html", "text/html"),
    "/tree": ("index.html", "text/html"),
    "/kanban": ("index.html", "text/html"),
    "/list": ("index.html", "text/html"),
    "/timeline": ("index.html", "text/html"),
    "/settings": ("index.html", "text/html"),
    "/app.js": ("app.js", "text/javascript"),
    "/rich-content.mjs": ("rich-content.mjs", "text/javascript"),
    "/board-data.mjs": ("board-data.mjs", "text/javascript"),
    "/view-model.mjs": ("view-model.mjs", "text/javascript"),
    "/style.css": ("style.css", "text/css"),
    "/favicon.ico": ("assets/app-icon.png", "image/x-icon"),
    "/icons/back.svg": ("icons/back.svg", "image/svg+xml"),
    "/icons/book.svg": ("icons/book.svg", "image/svg+xml"),
    "/icons/close.svg": ("icons/close.svg", "image/svg+xml"),
    "/icons/edit.svg": ("icons/edit.svg", "image/svg+xml"),
    "/icons/execute.svg": ("icons/execute.svg", "image/svg+xml"),
    "/icons/filter.svg": ("icons/filter.svg", "image/svg+xml"),
    "/icons/fit.svg": ("icons/fit.svg", "image/svg+xml"),
    "/icons/folder.svg": ("icons/folder.svg", "image/svg+xml"),
    "/icons/kanban.svg": ("icons/kanban.svg", "image/svg+xml"),
    "/icons/list.svg": ("icons/list.svg", "image/svg+xml"),
    "/icons/minus.svg": ("icons/minus.svg", "image/svg+xml"),
    "/icons/moon.svg": ("icons/moon.svg", "image/svg+xml"),
    "/icons/plus.svg": ("icons/plus.svg", "image/svg+xml"),
    "/icons/refresh.svg": ("icons/refresh.svg", "image/svg+xml"),
    "/icons/reset.svg": ("icons/reset.svg", "image/svg+xml"),
    "/icons/review.svg": ("icons/review.svg", "image/svg+xml"),
    "/icons/save.svg": ("icons/save.svg", "image/svg+xml"),
    "/icons/search.svg": ("icons/search.svg", "image/svg+xml"),
    "/icons/session.svg": ("icons/session.svg", "image/svg+xml"),
    "/icons/settings.svg": ("icons/settings.svg", "image/svg+xml"),
    "/icons/status.svg": ("icons/status.svg", "image/svg+xml"),
    "/icons/sun.svg": ("icons/sun.svg", "image/svg+xml"),
    "/icons/task.svg": ("icons/task.svg", "image/svg+xml"),
    "/icons/ticket.svg": ("icons/ticket.svg", "image/svg+xml"),
    "/icons/timeline.svg": ("icons/timeline.svg", "image/svg+xml"),
    "/icons/trash.svg": ("icons/trash.svg", "image/svg+xml"),
    "/icons/tree.svg": ("icons/tree.svg", "image/svg+xml"),
    "/assets/app-icon.png": ("assets/app-icon.png", "image/png"),
    "/assets/app-icon-light.png": ("assets/app-icon-light.png", "image/png"),
    "/assets/app-icon-white.png": ("assets/app-icon-white.png", "image/png"),
    "/assets/app-icon-black.png": ("assets/app-icon-black.png", "image/png"),
    "/assets/octicons/checklist-16.svg": ("assets/octicons/checklist-16.svg", "image/svg+xml"),
    "/assets/octicons/mark-github-16.svg": ("assets/octicons/mark-github-16.svg", "image/svg+xml"),
    "/assets/octicons/star-16.svg": ("assets/octicons/star-16.svg", "image/svg+xml"),
    "/assets/octicons/tag-16.svg": ("assets/octicons/tag-16.svg", "image/svg+xml"),
}


def normalize_allow_hosts(values=None, env_value=None):
    """Normalize CLI/env allow-host entries into a sorted tuple of lowercase host[:port]."""
    raw_items = []
    if env_value:
        raw_items.append(env_value)
    if values:
        if isinstance(values, str):
            raw_items.append(values)
        else:
            raw_items.extend(values)
    normalized = set()
    for item in raw_items:
        if not item:
            continue
        for part in str(item).split(","):
            host = part.strip().lower()
            if host:
                normalized.add(host)
    return tuple(sorted(normalized))


def _safe_next_path(value):
    if not isinstance(value, str) or not value.startswith("/") or value.startswith("//"):
        return "/"
    return value


def render_login_page(error_message="", next_path="/"):
    safe_next = html.escape(_safe_next_path(next_path), quote=True)
    error_html = (
        f'<p id="login-error" class="error-inline" role="alert">{html.escape(error_message)}</p>'
        if error_message
        else '<p id="login-error" class="error-inline" role="alert" hidden></p>'
    )
    return f"""<!doctype html>
<html lang="ja" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TTJWeb · 認証</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" sizes="512x512" href="/assets/app-icon-light.png">
<link rel="stylesheet" href="/style.css">
<style>
  html, body {{
    overflow: auto;
    min-height: 100%;
  }}
  .auth-stage {{
    min-height: 100vh;
    min-height: 100dvh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px 16px;
    background: var(--bg);
  }}
  .auth-card {{
    width: 100%;
    max-width: 380px;
    padding: 24px 20px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    box-shadow: var(--shadow-modal);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }}
  .auth-head {{
    display: flex;
    align-items: center;
    gap: 10px;
  }}
  .auth-head h1 {{
    margin: 0;
    font-size: 17px;
    font-weight: 800;
    color: var(--fg);
  }}
  .auth-desc {{
    margin: 0;
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.6;
  }}
  .auth-form {{
    display: flex;
    flex-direction: column;
    gap: 12px;
  }}
  .auth-form label {{
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }}
  .auth-form input[type="password"] {{
    width: 100%;
    min-height: 44px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--fg);
    font-size: 16px;
  }}
  .auth-submit {{
    width: 100%;
    min-height: 44px;
    font-size: 14px;
    border-radius: 6px;
  }}
  .auth-card .error-inline {{
    margin: 0;
  }}
</style>
</head>
<body>
<main class="auth-stage">
  <section class="auth-card" aria-labelledby="auth-title">
    <div class="auth-head">
      <img src="/assets/app-icon-light.png" width="28" height="28" alt="">
      <h1 id="auth-title">TTJWeb にサインイン</h1>
    </div>
    <p class="auth-desc">この TTJWeb サーバーはトークン認証が有効です。アクセストークンを入力して続行してください。</p>
    {error_html}
    <form id="login-form" class="auth-form" method="post" action="/api/auth/login">
      <input type="hidden" name="next" value="{safe_next}">
      <label>
        <span>アクセストークン</span>
        <input id="token-input" name="token" type="password" autocomplete="current-password" placeholder="トークンを入力" required autofocus>
      </label>
      <button id="login-submit" type="submit" class="btn primary auth-submit">ログイン</button>
    </form>
  </section>
</main>
<script>
(() => {{
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const saved = (() => {{ try {{ return localStorage.getItem("ttjweb-theme"); }} catch {{ return null; }} }})();
  const theme = saved === "dark" || (saved !== "light" && prefersDark) ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  const form = document.getElementById("login-form");
  const errorEl = document.getElementById("login-error");
  const submitBtn = document.getElementById("login-submit");
  form.addEventListener("submit", async event => {{
    event.preventDefault();
    errorEl.hidden = true;
    submitBtn.disabled = true;
    try {{
      const token = document.getElementById("token-input").value;
      const res = await fetch("/api/auth/login", {{
        method: "POST",
        headers: {{ "Content-Type": "application/json" }},
        body: JSON.stringify({{ token }}),
      }});
      const data = await res.json().catch(() => ({{}}));
      if (!res.ok) {{
        errorEl.textContent = data.error || "認証に失敗しました。";
        errorEl.hidden = false;
        return;
      }}
      const next = form.querySelector('input[name="next"]')?.value || "/";
      location.replace(next.startsWith("/") && !next.startsWith("//") ? next : "/");
    }} catch {{
      errorEl.textContent = "通信エラーが発生しました。接続状態を確認してください。";
      errorEl.hidden = false;
    }} finally {{
      submitBtn.disabled = false;
    }}
  }});
}})();
</script>
</body>
</html>
""".encode("utf-8")


class CoreError(Exception):
    def __init__(self, message, code=-32000):
        super().__init__(message)
        self.code = code


class CoreClient:
    def __init__(self, executable, home, actor, protocol=CURRENT_PROTOCOL):
        self.command = [executable] if isinstance(executable, str) else list(executable)
        self.home = home
        self.actor = actor
        self.protocol = protocol

    @property
    def legacy(self):
        return self.protocol in READ_ONLY_PROTOCOLS

    def invoke(self, method, params):
        command = list(self.command)
        if self.home:
            command += ["--home", self.home]
        command += ["rpc"]
        request = {"jsonrpc": "2.0", "protocol": self.protocol, "id": "web", "method": method, "params": params}
        try:
            result = subprocess.run(
                command, input=json.dumps(request, ensure_ascii=False) + "\n",
                capture_output=True, text=True, encoding="utf-8", timeout=35,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            raise CoreError("TTJCoreへ接続できません。指定profileのCoreを起動してください。") from error
        try:
            response = json.loads(result.stdout)
        except json.JSONDecodeError as error:
            raise CoreError("TTJCoreの応答を読み取れません。") from error
        if response.get("protocol") != self.protocol:
            raise CoreError("設定とTTJCoreのプロトコルが一致しません。")
        if "error" in response:
            raise CoreError(response["error"]["message"], response["error"]["code"])
        if result.returncode or "result" not in response:
            raise CoreError("TTJCoreの呼び出しに失敗しました。")
        value = response["result"]
        return value.get("value", value)

    def watch_prefix(self):
        command = list(self.command)
        if self.home:
            command += ["--home", self.home]
        distro = os.environ.get("WSL_DISTRO_NAME")
        if distro:
            command = ["wsl", "-d", distro, "--", *command]
        if sys.platform == "win32" or distro:
            return "& " + " ".join("'" + part.replace("'", "''") + "'" for part in command)
        return shlex.join(command)

    def check(self):
        methods = {entry["name"] for entry in self.invoke("rpc.discover", {})["methods"]}
        if not {"worker.list", "ticket.brief", "project.board"} <= methods:
            raise CoreError("TTJ 2.0.0 対応版のTTJCoreが必要です。--coreと--homeを確認してください。")

    def legacy_ticket_snapshot(self, ticket_id):
        ticket = self.invoke("ticket.get", {"id": ticket_id})
        task = self.invoke("task.get", {"id": ticket["record"]["task"]})
        job_list = self.invoke("job.list", {"parent": ticket_id})
        jobs = {row["record"]["id"]: row for row in job_list["items"]}
        current_job = None
        runs_by_job = {}
        cursor = job_list["cursor"]
        for job_id in ticket["record"]["jobs"]:
            job = jobs.get(job_id)
            if not job:
                continue
            if current_job is None and job["record"]["status"] not in {"completed", "canceled"}:
                current_job = job
            run_list = self.invoke("run.list", {"parent": job_id})
            cursor = max(cursor, run_list["cursor"])
            runs_by_job[job_id] = run_list["items"]
        current_runs = runs_by_job.get(current_job["record"]["id"], []) if current_job else []
        return {
            "project_id": task["record"]["project"],
            "ticket": ticket,
            "task": task,
            "job": current_job,
            "run": max(current_runs, key=lambda run: run["record"]["generation"], default=None),
            "runs_by_job": runs_by_job,
            "cursor": cursor,
        }

    def request(self, method, params):
        if method not in READ | WRITE:
            raise CoreError("この操作はTTJWebから利用できません。", -32601)
        params = dict(params)
        params.pop("actor", None)
        params.pop("mode", None)
        if self.legacy and method in WRITE:
            raise CoreError("この操作は読み取り専用の接続先では利用できません。", -32601)
        if self.protocol == LEGACY_PROTOCOL:
            if method == "ticket.snapshot":
                ticket_id = params.get("id")
                if not isinstance(ticket_id, str) or not ticket_id:
                    raise CoreError("対象のTicketが必要です。", -32602)
                return self.legacy_ticket_snapshot(ticket_id)
            if method not in LEGACY_READ:
                raise CoreError("Method not found", -32601)
        if method in READ:
            return self.invoke(method, params)
        if method == "context.set":
            return self.invoke(method, params)
        reason = params.get("reason")
        if not isinstance(reason, str) or not reason.strip():
            params.pop("reason", None)
        else:
            params["reason"] = reason.strip()
        if method in EXECUTE:
            ticket_id = params.pop("ticket", None)
            if not isinstance(ticket_id, str) or not ticket_id:
                raise CoreError("実行対象のTicketが必要です。", -32602)
            snapshot = self.invoke("ticket.brief", {"id": ticket_id})
            ticket = snapshot["ticket"]["record"]
            job, run = snapshot["job"], snapshot["run"]
            if method == "run.start":
                valid = job and params.get("job") == job["record"]["id"]
            else:
                valid = run and run["active"] and params.get("id") == run["record"]["id"]
            if not valid:
                raise CoreError("対象のJob・Runが変わっています。最新の状態を確認してください。", -32009)
            params["actor"] = [ticket["worker"]]
        else:
            scoped = None
            if method in {"ticket.update", "handoff.set", "handoff.clear"}:
                scoped = params.get("id")
            elif method == "job.create":
                scoped = params.get("parent")
            elif method == "status.set" and str(params.get("id")).startswith(("tkt-", "job-")):
                scoped = params["id"]
            if scoped is None:
                params["actor"] = [self.actor]
            else:
                snapshot = self.invoke("ticket.brief", {"id": scoped})
                params["actor"] = [snapshot["ticket"]["record"]["worker"]]
        return self.invoke(method, params)


def png_to_ico(png_bytes):
    return struct.pack("<HHHBBBBHHII", 0, 1, 1, 0, 0, 0, 0, 1, 32, len(png_bytes), 22) + png_bytes


def load_profiles(path):
    items = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(items, list) or not items:
        raise ValueError("プロファイルを配列で指定してください。")
    profiles = {}
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("プロファイル設定はオブジェクトで指定してください。")
        key, label, command, protocol = (item.get(field) for field in ("id", "label", "command", "protocol"))
        home, actor = item.get("home"), item.get("actor", "ttjweb")
        if (
            not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", key) or key in profiles
            or not isinstance(label, str) or not label.strip()
            or not isinstance(command, list) or not command or not all(isinstance(arg, str) and arg for arg in command)
            or protocol not in READ_ONLY_PROTOCOLS | {CURRENT_PROTOCOL}
            or (home is not None and (not isinstance(home, str) or not home))
            or not isinstance(actor, str) or not actor
        ):
            raise ValueError("プロファイル設定に無効な値があります。")
        profiles[key] = (label, CoreClient(command, home, actor, protocol))
    return profiles


def make_handler(client=None, *, allow_hosts=(), auth_token=None, read_only=False, profiles=None, artifact_roots=()):
    roots = tuple(Path(root).resolve(strict=True) for root in artifact_roots)
    if any(not root.is_dir() for root in roots):
        raise ValueError("成果物の許可ルートにはフォルダを指定してください。")
    normalized_allow_hosts = normalize_allow_hosts(allow_hosts)
    allow_hosts_set = set(normalized_allow_hosts)
    configured_token = auth_token if isinstance(auth_token, str) and auth_token else None
    read_only_mode = bool(read_only)
    profiles = dict(profiles or {})
    session_secret = secrets.token_bytes(32)
    expected_cookie = (
        hmac.new(session_secret, configured_token.encode("utf-8"), hashlib.sha256).hexdigest()
        if configured_token
        else None
    )

    class Handler(BaseHTTPRequestHandler):
        def log_request(self, code="-", size="-"):
            if self.path.partition("?")[0] in {"/api/artifact-preview", "/api/artifact/preview"}:
                self.log_message('"%s /api/artifact-preview %s" %s %s', self.command, self.request_version, code, size)
            else:
                super().log_request(code, size)

        def send(self, status, body, content_type="application/json", cache_control="no-store", extra_headers=None):
            if not isinstance(body, bytes):
                body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            if content_type.startswith("text/") or content_type in {"application/json", "image/svg+xml"}:
                self.send_header("Content-Type", content_type + "; charset=utf-8")
            else:
                self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache_control)
            self.send_header("X-Content-Type-Options", "nosniff")
            if extra_headers:
                for key, value in extra_headers:
                    self.send_header(key, value)
            try:
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def normalized_host(self):
            return (self.headers.get("Host") or "").strip().lower()

        def is_loopback_host(self, host=None):
            h = self.normalized_host() if host is None else host
            port = self.server.server_address[1]
            return h in {f"127.0.0.1:{port}", f"localhost:{port}"}

        def is_allowed_extra_host(self, host=None):
            h = self.normalized_host() if host is None else host
            return bool(h) and h in allow_hosts_set

        def valid_host(self):
            h = self.normalized_host()
            return bool(h) and (self.is_loopback_host(h) or self.is_allowed_extra_host(h))

        def valid_origin(self):
            host = self.normalized_host()
            origin = (self.headers.get("Origin") or "").strip().lower()
            if not host or not origin:
                return False
            if self.is_loopback_host(host):
                return origin == f"http://{host}"
            if self.is_allowed_extra_host(host):
                return origin in {f"https://{host}", f"http://{host}"}
            return False

        def is_https_request(self):
            forwarded = (self.headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
            if forwarded == "https":
                return True
            origin = (self.headers.get("Origin") or "").strip().lower()
            return origin.startswith("https://")

        def is_authenticated(self):
            if not configured_token:
                return True
            auth_header = (self.headers.get("Authorization") or "").strip()
            if auth_header.lower().startswith("bearer "):
                supplied = auth_header[7:].strip()
                if hmac.compare_digest(supplied.encode("utf-8"), configured_token.encode("utf-8")):
                    return True
            cookie_header = self.headers.get("Cookie") or ""
            if cookie_header:
                jar = SimpleCookie()
                try:
                    jar.load(cookie_header)
                except Exception:
                    return False
                morsel = jar.get(SESSION_COOKIE_NAME)
                if morsel and hmac.compare_digest(morsel.value.encode("utf-8"), expected_cookie.encode("utf-8")):
                    return True
            return False

        def session_cookie_header(self, value, max_age=None):
            parts = [f"{SESSION_COOKIE_NAME}={value}", "Path=/", "HttpOnly", "SameSite=Lax"]
            if max_age is not None:
                parts.append(f"Max-Age={max_age}")
            if self.is_https_request():
                parts.append("Secure")
            return "; ".join(parts)

        def profile_id(self):
            keys = parse_qs(urlsplit(self.path).query, keep_blank_values=True).get("profile", [])
            if len(keys) > 1:
                raise KeyError
            return keys[0] if keys else None

        def target(self, profile_id):
            if profiles:
                return profiles[profile_id][1]
            if profile_id is not None:
                raise KeyError
            return client

        def meta_payload(self, profile_id, target):
            payload = {
                "actor": target.actor,
                "protocol": target.protocol,
                "allowHosts": list(normalized_allow_hosts),
                "readOnly": read_only_mode or target.legacy,
                "authEnabled": bool(configured_token),
            }
            if profiles:
                payload["profile"] = profile_id
                payload["profiles"] = [{"id": key, "label": label} for key, (label, _) in profiles.items()]
            else:
                payload["watch_prefix"] = target.watch_prefix()
            return payload

        def do_GET(self):
            if not self.valid_host():
                self.send(403, {"error": "許可されたホストアドレスで接続してください。"})
                return
            path = urlsplit(self.path).path
            if configured_token and not self.is_authenticated():
                if path in HTML_ROUTES:
                    self.send(200, render_login_page(next_path=self.path), "text/html", cache_control="no-store")
                    return
                if path not in PUBLIC_AUTH_ASSETS:
                    self.send(
                        401,
                        {"error": "認証が必要です。"},
                        extra_headers=[("WWW-Authenticate", 'Bearer realm="TTJWeb"')],
                    )
                    return

            if path in {"/api/meta", "/api/config"}:
                try:
                    profile_id = self.profile_id()
                    if profiles and profile_id is None:
                        profile_id = next(iter(profiles))
                    target = self.target(profile_id)
                except KeyError:
                    self.send(404, {"error": "接続先が登録されていません。"})
                    return
                self.send(200, self.meta_payload(profile_id, target))
            elif path in {"/api/artifact-preview", "/api/artifact/preview"}:
                query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
                uris = query.get("uri", query.get("path", []))
                kinds = query.get("kind", [""])
                if len(uris) != 1 or len(kinds) != 1:
                    self.send(400, {"error": "成果物のパスを1件指定してください。"})
                    return
                try:
                    self.send(200, preview(uris[0], roots, kind=kinds[0]))
                except PreviewError as error:
                    self.send(error.status, {"error": str(error)})
                except ValueError:
                    self.send(400, {"error": "成果物のパスが不正です。"})
            elif path in STATIC:
                filename, content_type = STATIC[path]
                data = (Path(__file__).parent / "static" / filename).read_bytes()
                if path == "/favicon.ico":
                    data = png_to_ico(data)
                cache_control = "public, max-age=300" if content_type.startswith("image/") else "no-store"
                self.send(200, data, content_type, cache_control=cache_control)
            else:
                self.send(404, {"error": "Not found"})

        def _handle_auth_login(self):
            content_type = self.headers.get_content_type()
            is_json = content_type == "application/json"
            is_form = content_type == "application/x-www-form-urlencoded"
            if not (is_json or is_form):
                self.send(415, {"error": "JSON またはフォーム形式で送信してください。"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 65_536:
                    raise ValueError("リクエストサイズが不正です。")
                raw = self.rfile.read(length).decode("utf-8")
                if is_json:
                    payload = json.loads(raw)
                    if not isinstance(payload, dict):
                        raise ValueError("JSONオブジェクトが必要です。")
                    token = payload.get("token", "")
                    next_path = _safe_next_path(payload.get("next", "/"))
                else:
                    form = parse_qs(raw, keep_blank_values=True)
                    token = (form.get("token") or [""])[0]
                    next_path = _safe_next_path((form.get("next") or ["/"])[0])
            except (ValueError, UnicodeDecodeError) as error:
                self.send(400, {"error": str(error)})
                return

            if not configured_token:
                if is_json:
                    self.send(200, {"ok": True, "authEnabled": False})
                else:
                    self.send(303, b"", "text/plain", extra_headers=[("Location", next_path)])
                return

            if not isinstance(token, str) or not hmac.compare_digest(token.encode("utf-8"), configured_token.encode("utf-8")):
                if is_json:
                    self.send(401, {"error": "アクセストークンが正しくありません。"})
                else:
                    self.send(401, render_login_page("アクセストークンが正しくありません。", next_path=next_path), "text/html")
                return

            cookie = self.session_cookie_header(expected_cookie)
            if is_json:
                self.send(200, {"ok": True}, extra_headers=[("Set-Cookie", cookie)])
            else:
                self.send(303, b"", "text/plain", extra_headers=[("Set-Cookie", cookie), ("Location", next_path)])

        def _handle_auth_logout(self):
            cookie = self.session_cookie_header("", max_age=0)
            self.send(200, {"ok": True}, extra_headers=[("Set-Cookie", cookie)])

        def do_POST(self):
            if not self.valid_host() or not self.valid_origin():
                self.send(403, {"error": "同じTTJWeb画面から操作してください。"})
                return
            path = urlsplit(self.path).path
            if path == "/api/auth/login":
                self._handle_auth_login()
                return
            if path == "/api/auth/logout":
                self._handle_auth_logout()
                return
            if path != "/api/call":
                self.send(404, {"error": "Not found"})
                return
            if configured_token and not self.is_authenticated():
                self.send(
                    401,
                    {"error": "認証が必要です。"},
                    extra_headers=[("WWW-Authenticate", 'Bearer realm="TTJWeb"')],
                )
                return
            if self.headers.get_content_type() != "application/json":
                self.send(415, {"error": "JSONで操作を指定してください。"})
                return
            try:
                target = self.target(self.profile_id())
            except KeyError:
                self.send(404, {"error": "登録済みの接続先を指定してください。"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0:
                    raise ValueError("JSONのリクエストが必要です。")
                if length > 1_048_576:
                    self.send(413, {"error": "リクエストが大きすぎます。"})
                    return
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict) or not isinstance(body.get("method"), str) or not isinstance(body.get("params", {}), dict):
                    raise ValueError("methodとparamsが必要です。")
                method = body["method"]
                if (read_only_mode or target.legacy) and method in WRITE:
                    self.send(403, {"error": "読み取り専用のため変更操作は実行できません。"})
                    return
                result = target.request(method, body.get("params", {}))
                self.send(200, {"result": result})
            except (ValueError, UnicodeDecodeError) as error:
                self.send(400, {"error": str(error)})
            except CoreError as error:
                self.send(409 if error.code == -32009 else 422, {"error": str(error), "code": error.code})

    return Handler


def terminal_main(argv, *, prog="server.py terminal", pixel_only=False):
    parser = argparse.ArgumentParser(
        prog=prog, description="起動済みの TTJWeb を端末ブラウザで開く",
        epilog="公開リリースへの更新は ttjweb update、サーバー起動は ttjweb serve を使います。" if pixel_only else None,
    )
    parser.add_argument("url", nargs="?", default=os.environ.get("TTJWEB_URL") or "http://127.0.0.1:8765/",
                        help="端末から到達できる TTJWeb のループバック URL")
    parser.add_argument("--browser", default=os.environ.get("TTJWEB_BROWSER") or "carbonyl",
                        help="端末ブラウザの実行ファイル")
    if not pixel_only:
        rendering = parser.add_mutually_exclusive_group()
        rendering.add_argument("--input-assist", action="store_true", help="Linux の Carbonyl で UTF-8 と操作キーを補助")
        rendering.add_argument("--pixels", action="store_true", help="Carbonyl の画面を Kitty 画像で表示")
    args = parser.parse_args(argv)
    try:
        url = urlsplit(args.url)
        local_url = (
            url.scheme in {"http", "https"}
            and url.hostname in {"127.0.0.1", "localhost", "::1"}
            and url.username is None
            and url.port != 0
        )
    except ValueError:
        local_url = False
    if not local_url:
        parser.error("TTJWeb の HTTP または HTTPS のループバック URL を指定してください。")
    terminal_query = "&".join(filter(None, (url.query, "ttj-terminal=1")))
    terminal_url = url._replace(query=terminal_query).geturl()
    try:
        if pixel_only or args.input_assist or args.pixels:
            if sys.platform != "linux":
                parser.error("この環境では非対応です。Linux または WSL の Kitty 画像表示に対応した端末を使用してください。")
            from terminal_input import run

            return run(args.browser, terminal_url, pixels=pixel_only or args.pixels)
        return subprocess.call([args.browser, terminal_url])
    except FileNotFoundError:
        parser.error("端末ブラウザが見つかりません。--browser で実行ファイルを指定してください。")
    except OSError as error:
        parser.error(f"端末ブラウザを起動できません。{error}")
    except RuntimeError as error:
        parser.error(str(error))
    except KeyboardInterrupt:
        return 130


def main():
    if sys.argv[1:2] == ["terminal"]:
        return terminal_main(sys.argv[2:])
    parser = argparse.ArgumentParser(
        description="TTJCoreのローカルWeb UI",
        epilog="端末ブラウザで開くには python server.py terminal --help を参照してください。",
    )
    parser.add_argument("--core", default="ttjcore", help="TTJ 2.0.0 対応のttjcore実行ファイル")
    parser.add_argument("--home", help="TTJCoreのprofile")
    parser.add_argument("--actor", default="ttjweb", help="操作履歴に記録する主体名")
    parser.add_argument("--profiles", help="接続先のJSON設定ファイル。先頭のプロファイルが既定")
    parser.add_argument("--port", type=int, default=8765, help="ローカルHTTPポート。0で空きポート")
    parser.add_argument(
        "--allow-host",
        action="append",
        default=[],
        help="追加許可する Host[:port]（複数回またはカンマ区切り指定可。環境変数 TTJWEB_ALLOW_HOSTS でも指定可）",
    )
    parser.add_argument(
        "--auth-token",
        default=None,
        help="任意のアクセストークン認証（未指定時は認証なし。環境変数 TTJWEB_AUTH_TOKEN でも指定可）",
    )
    parser.add_argument(
        "--read-only",
        action="store_true",
        help="読み取り専用モード（WRITE系RPCを403で拒否）",
    )
    parser.add_argument(
        "--artifact-root", action="append", default=[], metavar="DIR",
        help="成果物プレビューを許可するフォルダ（複数回指定可）",
    )
    args = parser.parse_args()
    client = None
    profiles = None
    try:
        if args.profiles:
            profiles = load_profiles(args.profiles)
        else:
            executable = shutil.which(args.core)
            if not executable:
                parser.error("ttjcoreが見つかりません。--coreで実行ファイルを指定してください。")
            client = CoreClient(executable, args.home, args.actor)
            client.check()
    except (CoreError, OSError, ValueError) as error:
        parser.error(str(error))

    allow_hosts = normalize_allow_hosts(args.allow_host, env_value=os.environ.get("TTJWEB_ALLOW_HOSTS"))
    auth_token = args.auth_token if args.auth_token is not None else os.environ.get("TTJWEB_AUTH_TOKEN")
    if auth_token == "":
        auth_token = None
    read_only = bool(args.read_only or os.environ.get("TTJWEB_READ_ONLY", "").strip().lower() in {"1", "true", "yes"})

    try:
        handler = make_handler(client, allow_hosts=allow_hosts, auth_token=auth_token,
                               read_only=read_only, profiles=profiles, artifact_roots=args.artifact_root)
    except (OSError, ValueError):
        parser.error("成果物プレビューの許可ルートには実在するフォルダを指定してください。")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler)
    flags = []
    if allow_hosts:
        flags.append(f"allow-hosts={','.join(allow_hosts)}")
    if auth_token:
        flags.append("auth=enabled")
    if read_only:
        flags.append("read-only")
    suffix = f" ({', '.join(flags)})" if flags else ""
    print(f"TTJWeb http://127.0.0.1:{server.server_address[1]}{suffix}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
