import copy
import http.client
import json
import struct
import threading
import unittest
from unittest.mock import patch
from http.server import ThreadingHTTPServer

from server import CoreClient, CoreError, LEGACY_PROTOCOL, make_handler, normalize_allow_hosts, terminal_main


class FakeCore(CoreClient):
    def __init__(self):
        super().__init__("ttjcore", "~/sample/path/sample.profile", "trusted-owner")
        self.calls = []
        self.snapshot = {
            "ticket": {"record": {"worker": "wkr-abcdef-1"}},
            "job": {"record": {"id": "job-abcdef-1"}},
            "run": {"active": True, "record": {"id": "run-abcdef-1"}},
        }

    def invoke(self, method, params):
        self.calls.append((method, copy.deepcopy(params)))
        return copy.deepcopy(self.snapshot) if method == "ticket.brief" else {"ok": True}


class TerminalBrowserTests(unittest.TestCase):
    def test_passes_the_terminal_mode_with_the_existing_url_parameters(self):
        url = "http://127.0.0.1:8100/list?profile=sample#detail"
        for options, executable in [([], "carbonyl"), (["--browser", "sample-browser"], "sample-browser")]:
            with self.subTest(options=options), patch("server.subprocess.call", return_value=7) as launch:
                self.assertEqual(terminal_main([url, *options]), 7)
                launch.assert_called_once_with([executable, "http://127.0.0.1:8100/list?profile=sample&ttj-terminal=1#detail"])

    def test_standalone_launcher_uses_local_defaults_and_requires_pixel_display(self):
        url = "http://127.0.0.1:8100/list?profile=sample"
        defaults = {"TTJWEB_URL": url, "TTJWEB_BROWSER": "sample-carbonyl"}
        with (
            patch("server.sys.platform", "linux"),
            patch("terminal_input.run", return_value=0) as launch,
            patch.dict("server.os.environ", defaults),
        ):
            terminal_main([], prog="ttjweb", pixel_only=True)
            launch.assert_called_once_with("sample-carbonyl", f"{url}&ttj-terminal=1", pixels=True)

    def test_rejects_non_loopback_urls_before_launch(self):
        with patch("server.subprocess.call") as launch, patch("sys.stderr"):
            for url in ["https://example.com/", "http://localhost@example.com/", "http://localhost:invalid/"]:
                with self.subTest(url=url), self.assertRaises(SystemExit) as error:
                    terminal_main([url])
                self.assertEqual(error.exception.code, 2)
            launch.assert_not_called()


class AuthorityTests(unittest.TestCase):
    def setUp(self):
        self.core = FakeCore()

    def test_task_actor_is_bound_by_host_without_a_role(self):
        self.core.request("status.set", {"id": "tsk-abcdef-1", "actor": ["forged"], "mode": "execution"})
        self.assertEqual(self.core.calls[-1][1]["actor"], ["trusted-owner"])
        self.assertNotIn("mode", self.core.calls[-1][1])

    def test_handoff_uses_the_ticket_worker(self):
        for method, fields in [("handoff.set", {"content": "Continue here"}), ("handoff.clear", {})]:
            self.core.calls.clear()
            self.core.request(method, {
                "id": "tkt-abcdef-1", "revision": 1, **fields, "actor": ["forged"],
            })
            self.assertEqual(self.core.calls, [
                ("ticket.brief", {"id": "tkt-abcdef-1"}),
                (method, {"id": "tkt-abcdef-1", "revision": 1, **fields, "actor": ["wkr-abcdef-1"]}),
            ])

    def test_execution_identity_comes_from_current_ticket(self):
        self.core.request("run.finish", {
            "ticket": "tkt-abcdef-1", "id": "run-abcdef-1", "revision": 3,
            "result": "succeeded", "actor": ["forged"], "mode": "management",
        })
        params = self.core.calls[-1][1]
        self.assertEqual(params["actor"], ["wkr-abcdef-1"])
        self.assertNotIn("mode", params)
        self.assertNotIn("ticket", params)

    def test_old_or_unrelated_run_does_not_reach_write(self):
        for active, run_id in [(True, "run-abcdef-99"), (False, "run-abcdef-1")]:
            self.core.calls.clear()
            self.core.snapshot["run"]["active"] = active
            with self.assertRaises(CoreError):
                self.core.request("run.finish", {"ticket": "tkt-abcdef-1", "id": run_id})
            self.assertEqual([method for method, _ in self.core.calls], ["ticket.brief"])

    def test_unknown_method_is_not_forwarded(self):
        for blocked in ["document.import", "job.delete", "run.delete", "session.create", "session.list", "run.progress", "unknown.method"]:
            with self.assertRaises(CoreError):
                self.core.request(blocked, {})
        self.assertEqual(self.core.calls, [])

    def test_unscoped_edits_use_the_host_actor(self):
        methods = [
            "project.create", "project.update", "project.delete",
            "task.create", "task.update", "task.delete", "task.purge",
            "ticket.create", "ticket.delete",
            "worker.create", "worker.update", "worker.delete",
            "knowledge.create", "knowledge.update", "knowledge.delete",
            "status.set",
        ]
        for method in methods:
            self.core.calls.clear()
            self.core.request(method, {"id": "tsk-abcdef-1", "revision": 1, "actor": ["forged"], "mode": "execution"})
            called_method, params = self.core.calls[-1]
            self.assertEqual(called_method, method)
            self.assertEqual(params["actor"], ["trusted-owner"], method)
            self.assertNotIn("mode", params, method)
            self.assertNotIn("reason", params, method)

    def test_task_purge_strips_empty_reason_and_preserves_explicit_reason(self):
        self.core.request("task.purge", {"id": "tsk-abcdef-1", "revision": 2, "reason": ""})
        self.assertNotIn("reason", self.core.calls[-1][1])
        self.core.request("task.purge", {"id": "tsk-abcdef-1", "revision": 2, "reason": "   "})
        self.assertNotIn("reason", self.core.calls[-1][1])
        self.core.request("task.purge", {"id": "tsk-abcdef-1", "revision": 2, "reason": " explicit "})
        self.assertEqual(self.core.calls[-1][1]["reason"], "explicit")

    def test_blank_or_whitespace_reason_is_omitted_on_mutations(self):
        for raw_reason in ["", "   ", None]:
            self.core.calls.clear()
            self.core.request("task.update", {"id": "tsk-abcdef-1", "revision": 1, "patch": {}, "reason": raw_reason})
            self.assertNotIn("reason", self.core.calls[-1][1])
        self.core.calls.clear()
        self.core.request("run.finish", {"ticket": "tkt-abcdef-1", "id": "run-abcdef-1", "revision": 2, "result": "succeeded", "reason": "   "})
        self.assertNotIn("reason", self.core.calls[-1][1])

    def test_knowledge_read_methods_are_whitelisted_and_strip_actor_mode(self):
        self.core.request("knowledge.get", {"id": "knw-abcdef-1", "include_deleted": True, "actor": ["forged"], "mode": "management"})
        method, params = self.core.calls[-1]
        self.assertEqual(method, "knowledge.get")
        self.assertEqual(params, {"id": "knw-abcdef-1", "include_deleted": True})

        self.core.request("knowledge.list", {"parent": "pj-abcdef-1", "actor": ["forged"], "mode": "execution"})
        method, params = self.core.calls[-1]
        self.assertEqual(method, "knowledge.list")
        self.assertEqual(params, {"parent": "pj-abcdef-1"})


class ProfileTests(unittest.TestCase):
    def test_legacy_detail_uses_only_read_methods_and_preserves_real_runs(self):
        core = CoreClient("legacy", None, "owner", LEGACY_PROTOCOL)
        ticket = {"record": {"task": "task", "jobs": ["done", "current"], "handoffs": ["local work"]}}
        task = {"record": {"project": "project"}}
        current = {"record": {"id": "current", "status": "todo"}}
        done = {"record": {"id": "done", "status": "completed"}}
        run = {"active": False, "record": {"id": "run", "job": "done", "generation": 1}}
        calls = []

        def invoke(method, params):
            calls.append((method, params))
            return {
                ("ticket.get", "ticket"): ticket,
                ("task.get", "task"): task,
                ("job.list", "ticket"): {"items": [current, done], "cursor": 4},
                ("run.list", "done"): {"items": [run], "cursor": 5},
                ("run.list", "current"): {"items": [], "cursor": 5},
            }[(method, params.get("id", params.get("parent")))]

        core.invoke = invoke
        detail = core.request("ticket.snapshot", {"id": "ticket", "actor": ["forged"]})
        self.assertEqual(detail, {
            "ticket": ticket, "task": task, "job": current, "run": None,
            "project_id": "project", "runs_by_job": {"done": [run], "current": []}, "cursor": 5,
        })
        self.assertEqual(calls, [
            ("ticket.get", {"id": "ticket"}), ("task.get", {"id": "task"}),
            ("job.list", {"parent": "ticket"}), ("run.list", {"parent": "done"}),
            ("run.list", {"parent": "current"}),
        ])

    def test_profile_is_bound_to_each_http_request_even_while_waiting(self):
        sample, legacy = FakeCore(), FakeCore()
        legacy.protocol = LEGACY_PROTOCOL
        entered, release = threading.Event(), threading.Event()
        invoke = sample.invoke

        def wait(method, params):
            if method == "events.wait":
                entered.set()
                if not release.wait(5):
                    raise CoreError("timeout")
                return {"cursor": 8, "events": [{"source": "sample"}]}
            return invoke(method, params)

        sample.invoke = wait
        with ThreadingHTTPServer(("127.0.0.1", 0), make_handler(profiles={
            "sample": ("Sample", sample), "legacy": ("Legacy", legacy),
        })) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            port = server.server_address[1]

            def request(path, method=None, params=None):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=6)
                try:
                    body = json.dumps({"method": method, "params": params or {}}) if method else None
                    conn.request("POST" if method else "GET", path, body, {
                        "Origin": f"http://127.0.0.1:{port}", "Content-Type": "application/json",
                    })
                    response = conn.getresponse()
                    return response.status, json.loads(response.read())
                finally:
                    conn.close()

            result = []
            pending = threading.Thread(target=lambda: result.append(request("/api/call?profile=sample", "events.wait")))
            pending.start()
            try:
                self.assertTrue(entered.wait(5))
                status, meta = request("/api/meta?profile=legacy")
                self.assertEqual(status, 200)
                self.assertTrue(meta["readOnly"])
                self.assertEqual(meta["profile"], "legacy")
                self.assertNotIn("watch_prefix", meta)
                self.assertEqual(request("/api/call?profile=legacy", "project.list")[0], 200)
                self.assertEqual(request("/api/call?profile=legacy", "run.finish")[0], 403)
                self.assertEqual(request("/api/call?profile=legacy", "worker.list")[0], 422)
                self.assertEqual(request("/api/call?profile=legacy", "core.stop")[0], 422)
                self.assertEqual(request("/api/call?profile=unknown", "project.update")[0], 404)
                self.assertEqual(request("/api/call", "project.update")[0], 404)
                self.assertEqual(legacy.calls, [("project.list", {})])
                self.assertEqual(request("/api/call?profile=sample", "project.update", {"actor": ["forged"]})[0], 200)
                self.assertEqual(sample.calls[-1][1]["actor"], ["trusted-owner"])
            finally:
                release.set()
                pending.join(6)
                server.shutdown()
                thread.join()
            self.assertEqual(result, [(200, {"result": {"cursor": 8, "events": [{"source": "sample"}]}})])


class HTTPTests(unittest.TestCase):
    def setUp(self):
        self.core = FakeCore()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.core))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]
        self.origin = f"http://127.0.0.1:{self.port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        data = response.read()
        status = response.status
        connection.close()
        return status, data

    def test_foreign_or_missing_origin_is_rejected_without_core_calls(self):
        for origin in [None, "https://outside.example"]:
            headers = {"Content-Type": "application/json"}
            if origin:
                headers["Origin"] = origin
            status, _ = self.request("POST", "/api/call", '{"method":"status.set","params":{}}', headers)
            self.assertEqual(status, 403)
        status, _ = self.request("GET", "/", headers={"Host": "outside.example"})
        self.assertEqual(status, 403)
        self.assertEqual(self.core.calls, [])

    def test_same_origin_and_static_ui(self):
        status, data = self.request(
            "POST",
            "/api/call",
            '{"method":"project.create","params":{"record":{"name":"Example"},"actor":["forged"]}}',
            {"Content-Type": "application/json", "Origin": self.origin},
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["result"], {"ok": True})
        self.assertEqual(self.core.calls[-1][1]["actor"], ["trusted-owner"])
        status, data = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("TTJWeb".encode(), data)
        status, _ = self.request("GET", "/../server.py")
        self.assertEqual(status, 404)

    def test_view_routes_and_module_assets(self):
        for path in [
            "/?view=tree",
            "/?view=kanban&project=prj-1&ticket=tkt-1",
            "/?view=list&project=prj-1&ticket=tkt-1",
            "/?view=timeline",
            "/?view=settings",
            "/tree",
            "/kanban",
            "/list",
            "/timeline",
            "/settings",
        ]:
            status, data = self.request("GET", path)
            self.assertEqual(status, 200, path)
            self.assertIn(b'data-view="tree"', data)
            self.assertIn(b'data-view="kanban"', data)
            self.assertIn(b'<link rel="icon" href="/favicon.ico" sizes="any">', data)
            self.assertIn(b'<link id="favicon" rel="icon" type="image/png" sizes="512x512" href="/assets/app-icon-light.png">', data)
            self.assertIn(b'id="filter-icon-chips"', data)
            self.assertIn(b'id="detail-error"', data)
            self.assertIn(b'id="toast" class="toast" popover="manual"', data)
        status, data = self.request("GET", "/view-model.mjs")
        self.assertEqual(status, 200)
        self.assertIn(b"parseRoute", data)
        self.assertIn(b"MODALS", data)
        self.assertIn(b"kanbanColumns", data)
        self.assertIn(b"visibleWork", data)
        self.assertIn(b"filterWork", data)
        self.assertIn(b"filterTimelineRows", data)
        self.assertIn(b"formatTimestamp", data)
        self.assertIn(b"canPurgeTask", data)
        self.assertIn(b"jobIcon", data)
        self.assertIn(b"visibleJobs", data)

    def test_knowledge_read_http_relay(self):
        for payload in [
            {"method": "knowledge.get", "params": {"id": "knw-1", "include_deleted": True}},
            {"method": "knowledge.list", "params": {"parent": "pj-1"}},
        ]:
            status, data = self.request(
                "POST",
                "/api/call",
                json.dumps(payload),
                {"Content-Type": "application/json", "Origin": self.origin},
            )
            self.assertEqual(status, 200, payload["method"])
            self.assertEqual(json.loads(data)["result"], {"ok": True})
            self.assertEqual(self.core.calls[-1][0], payload["method"])
            self.assertEqual(self.core.calls[-1][1], payload["params"])

    def test_whitelisted_svg_and_png_assets_and_path_traversal_rejection(self):
        for path in [
            "/assets/octicons/checklist-16.svg",
            "/assets/octicons/mark-github-16.svg",
            "/assets/octicons/star-16.svg",
            "/assets/octicons/tag-16.svg",
            "/icons/back.svg",
            "/icons/book.svg",
            "/icons/close.svg",
            "/icons/edit.svg",
            "/icons/execute.svg",
            "/icons/filter.svg",
            "/icons/fit.svg",
            "/icons/folder.svg",
            "/icons/kanban.svg",
            "/icons/list.svg",
            "/icons/minus.svg",
            "/icons/moon.svg",
            "/icons/plus.svg",
            "/icons/refresh.svg",
            "/icons/reset.svg",
            "/icons/review.svg",
            "/icons/search.svg",
            "/icons/session.svg",
            "/icons/settings.svg",
            "/icons/sun.svg",
            "/icons/task.svg",
            "/icons/ticket.svg",
            "/icons/timeline.svg",
            "/icons/trash.svg",
            "/icons/tree.svg",
        ]:
            connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            connection.request("GET", path)
            response = connection.getresponse()
            data = response.read()
            content_type = response.getheader("Content-Type", "")
            nosniff = response.getheader("X-Content-Type-Options", "")
            cache_control = response.getheader("Cache-Control", "")
            connection.close()
            self.assertEqual(response.status, 200, path)
            self.assertTrue(content_type.startswith("image/svg+xml"), f"{path}: {content_type}")
            self.assertEqual(nosniff, "nosniff")
            self.assertNotIn("no-store", cache_control.lower(), path)
            self.assertIn(b"<svg", data, path)

        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        connection.request("GET", "/favicon.ico")
        response = connection.getresponse()
        ico_data = response.read()
        ico_content_type = response.getheader("Content-Type", "")
        ico_nosniff = response.getheader("X-Content-Type-Options", "")
        ico_cache_control = response.getheader("Cache-Control", "")
        connection.close()
        self.assertEqual(response.status, 200)
        self.assertEqual(ico_content_type, "image/x-icon")
        self.assertEqual(ico_nosniff, "nosniff")
        self.assertNotIn("no-store", ico_cache_control.lower())
        self.assertEqual(ico_data[:4], b"\x00\x00\x01\x00")
        header = struct.unpack("<HHHBBBBHHII", ico_data[:22])
        self.assertEqual(header, (0, 1, 1, 0, 0, 0, 0, 1, 32, len(ico_data) - 22, 22))
        self.assertTrue(ico_data[22:].startswith(b"\x89PNG\r\n\x1a\n"))

        for png_path in [
            "/assets/app-icon.png",
            "/assets/app-icon-light.png",
            "/assets/app-icon-white.png",
            "/assets/app-icon-black.png",
        ]:
            connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            connection.request("GET", png_path)
            response = connection.getresponse()
            data = response.read()
            content_type = response.getheader("Content-Type", "")
            nosniff = response.getheader("X-Content-Type-Options", "")
            cache_control = response.getheader("Cache-Control", "")
            connection.close()
            self.assertEqual(response.status, 200, png_path)
            self.assertEqual(content_type, "image/png", f"{png_path}: {content_type}")
            self.assertEqual(nosniff, "nosniff")
            self.assertNotIn("no-store", cache_control.lower(), png_path)
            self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"), png_path)

        for no_store_path in ["/", "/api/config", "/app.js", "/style.css"]:
            connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            connection.request("GET", no_store_path)
            response = connection.getresponse()
            response.read()
            cache_control = response.getheader("Cache-Control", "")
            connection.close()
            self.assertEqual(response.status, 200, no_store_path)
            self.assertEqual(cache_control, "no-store", no_store_path)

        for blocked in [
            "/icons/../app.js",
            "/icons/../../server.py",
            "/assets/../server.py",
            "/assets/octicons/../../server.py",
            "/assets/octicons/LICENSE",
            "/icons/%2e%2e/server.py",
            "/icons/does-not-exist.svg",
            "/assets/does-not-exist.png",
            "/THIRD_PARTY_NOTICES.txt",
        ]:
            status, _ = self.request("GET", blocked)
            self.assertEqual(status, 404, blocked)


class RemoteAccessAndAuthTests(unittest.TestCase):
    def _start_server(self, **handler_kwargs):
        core = FakeCore()
        server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(core, **handler_kwargs))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return core, server, server.server_address[1]

    def _raw_request(self, port, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        data = resp.read()
        resp_headers = resp.headers
        status = resp.status
        conn.close()
        return status, data, resp_headers

    def test_normalize_allow_hosts_merges_cli_csv_and_env(self):
        hosts = normalize_allow_hosts(
            [
                "Sample-Host.tail0000.ts.net:8878",
                "sample-foo.tail0000.ts.net, sample-bar.tail0000.ts.net:443",
            ],
            env_value="SAMPLE-BAR.tail0000.ts.net:443, sample-baz.tail0000.ts.net ",
        )
        self.assertEqual(
            hosts,
            (
                "sample-bar.tail0000.ts.net:443",
                "sample-baz.tail0000.ts.net",
                "sample-foo.tail0000.ts.net",
                "sample-host.tail0000.ts.net:8878",
            ),
        )

    def test_default_mode_still_rejects_non_loopback_host(self):
        core, _, port = self._start_server()
        status, _, _ = self._raw_request(
            port, "GET", "/api/meta", headers={"Host": "sample-host.tail0000.ts.net:8878"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(core.calls, [])

    def test_allow_host_accepts_matching_host_and_https_origin_and_blocks_foreign(self):
        target_host = "sample-host.tail0000.ts.net:8878"
        core, _, port = self._start_server(allow_hosts=["SAMPLE-HOST.tail0000.ts.net:8878"])

        status, data, _ = self._raw_request(port, "GET", "/", headers={"Host": target_host})
        self.assertEqual(status, 200)
        self.assertIn(b"TTJWeb", data)

        status, data, _ = self._raw_request(port, "GET", "/api/meta", headers={"Host": target_host})
        self.assertEqual(status, 200)
        meta = json.loads(data)
        self.assertEqual(meta["allowHosts"], [target_host])
        self.assertFalse(meta["readOnly"])
        self.assertFalse(meta["authEnabled"])

        status, data, _ = self._raw_request(
            port,
            "POST",
            "/api/call",
            '{"method":"project.list","params":{}}',
            {
                "Host": target_host,
                "Origin": f"https://{target_host}",
                "Content-Type": "application/json",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["result"], {"ok": True})

        # Foreign Origin must be rejected
        status, _, _ = self._raw_request(
            port,
            "POST",
            "/api/call",
            '{"method":"project.list","params":{}}',
            {
                "Host": target_host,
                "Origin": "https://evil.example",
                "Content-Type": "application/json",
            },
        )
        self.assertEqual(status, 403)

        # Unlisted Host must be rejected
        status, _, _ = self._raw_request(
            port, "GET", "/api/meta", headers={"Host": "sample-other.tail0000.ts.net:8878"}
        )
        self.assertEqual(status, 403)

        # Loopback still only allows http:// origin
        status, _, _ = self._raw_request(
            port,
            "POST",
            "/api/call",
            '{"method":"project.list","params":{}}',
            {
                "Host": f"127.0.0.1:{port}",
                "Origin": f"https://127.0.0.1:{port}",
                "Content-Type": "application/json",
            },
        )
        self.assertEqual(status, 403)
        self.assertEqual(len(core.calls), 1)

    def test_auth_token_protects_endpoints_and_supports_bearer_and_cookie(self):
        secret = "sample-token"
        target_host = "sample-host.tail0000.ts.net:8878"
        core, _, port = self._start_server(allow_hosts=[target_host], auth_token=secret)

        # Unauthenticated /api/meta -> 401
        status, data, _ = self._raw_request(port, "GET", "/api/meta", headers={"Host": target_host})
        self.assertEqual(status, 401)
        self.assertNotIn(secret.encode(), data)

        # Unauthenticated /api/call -> 401
        status, _, _ = self._raw_request(
            port,
            "POST",
            "/api/call",
            '{"method":"project.list","params":{}}',
            {"Host": target_host, "Origin": f"https://{target_host}", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 401)

        # Unauthenticated / returns login HTML form without leaking secret
        status, html_data, _ = self._raw_request(port, "GET", "/", headers={"Host": target_host})
        self.assertEqual(status, 200)
        self.assertIn(b"/api/auth/login", html_data)
        self.assertIn(b'type="password"', html_data)
        self.assertNotIn(secret.encode(), html_data)

        # Minimal style/icon allowed without auth, app.js blocked
        status, _, _ = self._raw_request(port, "GET", "/style.css", headers={"Host": target_host})
        self.assertEqual(status, 200)
        status, _, _ = self._raw_request(port, "GET", "/app.js", headers={"Host": target_host})
        self.assertEqual(status, 401)

        # Bearer authentication works and does not leak secret in /api/meta
        status, data, _ = self._raw_request(
            port,
            "GET",
            "/api/meta",
            headers={"Host": target_host, "Authorization": f"Bearer {secret}"},
        )
        self.assertEqual(status, 200)
        self.assertNotIn(secret.encode(), data)
        meta = json.loads(data)
        self.assertTrue(meta["authEnabled"])

        status, _, _ = self._raw_request(
            port,
            "POST",
            "/api/call",
            '{"method":"project.list","params":{}}',
            {
                "Host": target_host,
                "Origin": f"https://{target_host}",
                "Authorization": f"Bearer {secret}",
                "Content-Type": "application/json",
            },
        )
        self.assertEqual(status, 200)

        # Wrong token login fails
        status, _, _ = self._raw_request(
            port,
            "POST",
            "/api/auth/login",
            json.dumps({"token": "wrong-token"}),
            {"Host": target_host, "Origin": f"https://{target_host}", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 401)

        # Valid login issues HttpOnly SameSite=Lax Secure session cookie without raw token
        status, _, resp_headers = self._raw_request(
            port,
            "POST",
            "/api/auth/login",
            json.dumps({"token": secret}),
            {
                "Host": target_host,
                "Origin": f"https://{target_host}",
                "X-Forwarded-Proto": "https",
                "Content-Type": "application/json",
            },
        )
        self.assertEqual(status, 200)
        set_cookie = resp_headers.get("Set-Cookie", "")
        self.assertIn("ttjweb_session=", set_cookie)
        self.assertIn("HttpOnly", set_cookie)
        self.assertIn("SameSite=Lax", set_cookie)
        self.assertIn("Secure", set_cookie)
        self.assertNotIn(secret, set_cookie)

        cookie_pair = set_cookie.split(";", 1)[0]
        status, data, _ = self._raw_request(
            port, "GET", "/api/meta", headers={"Host": target_host, "Cookie": cookie_pair}
        )
        self.assertEqual(status, 200)
        self.assertNotIn(secret.encode(), data)

        status, page_data, _ = self._raw_request(
            port, "GET", "/", headers={"Host": target_host, "Cookie": cookie_pair}
        )
        self.assertEqual(status, 200)
        self.assertIn(b'data-view="tree"', page_data)

        status, _, logout_headers = self._raw_request(
            port,
            "POST",
            "/api/auth/logout",
            "{}",
            {"Host": target_host, "Origin": f"https://{target_host}", "Cookie": cookie_pair},
        )
        self.assertEqual(status, 200)
        self.assertIn("Max-Age=0", logout_headers.get("Set-Cookie", ""))
        self.assertEqual(len(core.calls), 1)

    def test_read_only_mode_allows_read_and_blocks_write(self):
        core, _, port = self._start_server(read_only=True)
        origin = f"http://127.0.0.1:{port}"

        status, data, _ = self._raw_request(port, "GET", "/api/meta")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(data)["readOnly"])

        # READ allowed
        status, data, _ = self._raw_request(
            port,
            "POST",
            "/api/call",
            '{"method":"project.list","params":{}}',
            {"Origin": origin, "Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["result"], {"ok": True})

        # WRITE blocked with 403
        for write_method in ["project.create", "status.set", "run.finish", "context.set"]:
            status, _, _ = self._raw_request(
                port,
                "POST",
                "/api/call",
                json.dumps({"method": write_method, "params": {}}),
                {"Origin": origin, "Content-Type": "application/json"},
            )
            self.assertEqual(status, 403, write_method)

        self.assertEqual([m for m, _ in core.calls], ["project.list"])

    def test_context_rpc_whitelist_permissions_and_profile_routing(self):
        core = FakeCore()
        core.request("context.get", {"actor": ["forged"], "mode": "management"})
        self.assertEqual(core.calls[-1], ("context.get", {}))

        core.request("context.transition", {"id": "job-abcdef-1", "actor": ["forged"]})
        self.assertEqual(core.calls[-1], ("context.transition", {"id": "job-abcdef-1"}))

        core.request("context.resume", {"id": "tkt-abcdef-1", "actor": ["forged"]})
        self.assertEqual(core.calls[-1], ("context.resume", {"id": "tkt-abcdef-1"}))

        core.request("context.set", {"context_mode": "ticket", "actor": ["forged"]})
        self.assertEqual(core.calls[-1], ("context.set", {"context_mode": "ticket"}))

        # Legacy Core rejects context.set and context.get cleanly
        legacy = FakeCore()
        legacy.protocol = LEGACY_PROTOCOL
        with self.assertRaises(CoreError):
            legacy.request("context.set", {"context_mode": "ticket"})
        with self.assertRaises(CoreError):
            legacy.request("context.get", {})

        # Multi-profile routes context.get/set to the selected profile
        prof_a, prof_b = FakeCore(), FakeCore()
        with ThreadingHTTPServer(("127.0.0.1", 0), make_handler(profiles={
            "alpha": ("Alpha", prof_a),
            "beta": ("Beta", prof_b),
        })) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            port = server.server_address[1]
            origin = f"http://127.0.0.1:{port}"
            try:
                status, _, _ = self._raw_request(
                    port,
                    "POST",
                    "/api/call?profile=beta",
                    json.dumps({"method": "context.set", "params": {"context_mode": "job"}}),
                    {"Origin": origin, "Content-Type": "application/json"},
                )
                self.assertEqual(status, 200)
                self.assertEqual(prof_a.calls, [])
                self.assertEqual(prof_b.calls, [("context.set", {"context_mode": "job"})])
            finally:
                server.shutdown()
                thread.join(timeout=3)


if __name__ == "__main__":
    unittest.main()
