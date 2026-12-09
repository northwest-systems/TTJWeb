"""End-to-end integration tests against a real ttjcore binary in an isolated temp home."""
import http.client
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

from server import CoreClient, make_handler


def isolated_core_env():
    env = os.environ.copy()
    env.pop("TTJCORE_DATABASE_URL", None)
    return env


def _supports_ttj_2(binary):
    probe_home = tempfile.mkdtemp(prefix="ttjweb-probe-")
    try:
        res = subprocess.run(
            [binary, "--home", probe_home, "init"],
            env=isolated_core_env(),
            capture_output=True,
            text=True,
            timeout=10,
        )
        if res.returncode != 0:
            return False
        data = json.loads(res.stdout)
        return data.get("protocol") == "TTJ/2.0.0"
    except Exception:
        return False
    finally:
        shutil.rmtree(probe_home, ignore_errors=True)


def _resolve_core_binary():
    configured = os.environ.get("TTJCORE_BIN") or os.environ.get("TTJWEB_TEST_CORE")
    name = "ttjcore.exe" if os.name == "nt" else "ttjcore"
    adjacent = Path(__file__).resolve().parents[2] / "TTJCore" / "target" / "debug" / name
    candidates = [configured] if configured else [str(adjacent), shutil.which("ttjcore")]
    for candidate in candidates:
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            if _supports_ttj_2(candidate):
                return candidate
    if configured:
        raise RuntimeError("The configured TTJCore binary must support TTJ/2.0.0")
    return None


REAL_CORE = _resolve_core_binary()


@unittest.skipUnless(REAL_CORE, "TTJ/2.0.0 ttjcore binary not available in this environment")
class RealCoreE2ETests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="ttjweb-e2e-home-")
        self.core_proc = None
        self.http_server = None
        self.http_thread = None

        subprocess.run(
            [REAL_CORE, "--home", self.home, "init"],
            env=isolated_core_env(),
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.core_proc = subprocess.Popen(
            [REAL_CORE, "--home", self.home, "serve"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=isolated_core_env(),
        )

        # Wait until ttjcore IPC is ready
        client = CoreClient(REAL_CORE, self.home, "ttjweb")
        deadline = time.monotonic() + 10.0
        last_err = None
        while time.monotonic() < deadline:
            try:
                client.check()
                break
            except Exception as err:
                last_err = err
                time.sleep(0.1)
        else:
            self._cleanup()
            raise RuntimeError(f"ttjcore failed to become ready: {last_err}")

        self.client = client
        self.http_server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.client))
        self.port = self.http_server.server_address[1]
        self.origin = f"http://127.0.0.1:{self.port}"
        self.http_thread = threading.Thread(target=self.http_server.serve_forever, daemon=True)
        self.http_thread.start()

    def _cleanup(self):
        if self.http_server is not None:
            self.http_server.shutdown()
            self.http_server.server_close()
            self.http_server = None
        if self.http_thread is not None:
            self.http_thread.join(timeout=5)
            self.http_thread = None
        if self.core_proc is not None:
            try:
                self.client.invoke("core.stop", {})
            except Exception:
                pass
            self.core_proc.terminate()
            try:
                self.core_proc.wait(timeout=5)
            except Exception:
                self.core_proc.kill()
                self.core_proc.wait(timeout=3)
            for stream in (self.core_proc.stdout, self.core_proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
            self.core_proc = None
        if os.path.isdir(self.home):
            shutil.rmtree(self.home, ignore_errors=True)

    def tearDown(self):
        self._cleanup()

    def call_api(self, method, params=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        body = json.dumps({"method": method, "params": params or {}}, ensure_ascii=False).encode("utf-8")
        conn.request(
            "POST",
            "/api/call",
            body=body,
            headers={
                "Content-Type": "application/json",
                "Host": f"127.0.0.1:{self.port}",
                "Origin": self.origin,
            },
        )
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8")
        status = resp.status
        conn.close()
        return status, json.loads(raw)

    def call_ok(self, method, params=None):
        status, data = self.call_api(method, params)
        self.assertEqual(status, 200, f"{method} failed with {status}: {data}")
        return data["result"]

    def test_one_shot_creates_a_task_ticket_and_one_job(self):
        project = self.call_ok("project.create", {"record": {"name": "Quick tasks"}})
        created = self.call_ok("task.create_one_shot", {
            "parent": project["record"]["id"],
            "worker": self.call_ok("worker.create", {"record": {"name": "OneShot worker"}})["record"]["id"],
            "record": {"title": "Verify the release", "criteria": ["The link opens"]},
        })
        task = created["task"]["record"]
        ticket = created["ticket"]["record"]
        self.assertEqual(ticket["task"], task["id"])
        self.assertEqual(len(ticket["jobs"]), 1)
        self.assertEqual(ticket["jobs"][0]["title"], task["title"])
        self.assertEqual(ticket["jobs"][0]["criteria"], task["criteria"])
        workers = self.call_ok("worker.list")["items"]
        self.assertEqual([item["record"]["id"] for item in workers], [ticket["worker"]])
        self.call_ok("job.create", {
            "parent": ticket["id"], "revision": created["ticket"]["revision"],
            "jobs": [{"title": "Record the result", "criteria": ["Result available"]}],
        })
        brief = self.call_ok("ticket.brief", {"id": ticket["id"]})
        self.assertTrue(brief["ticket"]["record"]["appended"])
        self.assertEqual(len(brief["ticket"]["record"]["jobs"]), 2)

    def test_efficiency_rpc_contract(self):
        project = self.call_ok("project.create", {"record": {"name": "Efficiency"}})["record"]["id"]
        work = self.call_ok("task.create_one_shot", {
            "parent": project,
            "worker": self.call_ok("worker.create", {"record": {"name": "Sample worker"}})["record"]["id"],
            "record": {"title": "Review change", "criteria": ["Review recorded"]},
        })
        task = work["task"]["record"]["id"]
        ticket = work["ticket"]["record"]["id"]
        brief = self.call_ok("ticket.brief", {"id": ticket})
        self.assertEqual(brief["project"], project)
        self.assertEqual(brief["task"]["record"]["id"], task)

        self.client.invoke("watch.upsert", {
            "actor": ["sample"], "project": project, "kind": "github_pr", "target": "team/repo#42",
            "ticket": ticket,
        })
        board = self.call_ok("project.board", {"id": project})
        self.assertEqual((board["completed"], board["canceled"]), (0, 0))
        self.assertEqual(board["watches"][0]["target"], "team/repo#42")
        self.assertEqual(self.call_ok("watch.list", {"project": project})["items"][0]["ticket"], ticket)

        self.call_ok("icons.upsert", {"project": project, "key": "custom-review", "label": "Review"})
        self.assertEqual(self.call_ok("icons.list", {"project": project})["custom"][0]["key"], "custom-review")
        self.call_ok("icons.delete", {"project": project, "key": "custom-review"})
        self.assertEqual(self.call_ok("icons.list", {"project": project})["custom"], [])

        job = brief["job"]
        started = self.call_ok("run.start", {
            "ticket": ticket, "job": job["record"]["id"], "revision": job["revision"],
        })
        run = started["run"]
        self.call_ok("run.wait", {
            "ticket": ticket, "id": run["record"]["id"], "revision": run["revision"],
            "wait": {"watch": {"kind": "file", "target": "review.md", "match": {"present": True}, "key": "review"}},
        })
        watches = self.call_ok("watch.list", {"project": project, "active": True})["items"]
        run_watch = next(watch for watch in watches if watch["source"] == "run_wait")
        self.assertEqual((run_watch["ticket"], run_watch["job"], run_watch["run"]),
                         (ticket, job["record"]["id"], run["record"]["id"]))
        self.assertEqual(run_watch["match"], {"present": True})
        saved_wait = self.call_ok("ticket.brief", {"id": ticket})["run"]["record"]["wait"]
        self.assertEqual(saved_wait["watch"]["key"], "review")

        artifact = self.client.invoke("artifact.create", {
            "actor": ["sample"], "parent": project,
            "record": {"title": "Review", "kind": "file", "uri": "review.md", "summary": "Review notes", "task": task},
        })["record"]
        task_row = self.call_ok("task.get", {"id": task})
        self.call_ok("task.update", {"id": task, "revision": task_row["revision"], "patch": {"artifacts": [artifact["id"]]}})
        updated_board = self.call_ok("project.board", {"id": project})
        self.assertEqual(updated_board["tasks"][0]["task"]["record"]["artifacts"], [artifact["id"]])
        self.assertEqual(self.call_ok("artifact.list", {"parent": project})["items"][0]["record"], artifact)
        self.assertEqual(self.call_ok("artifact.get", {"id": artifact["id"]})["record"], artifact)
        self.client.invoke("finding.report", {
            "actor": ["sample"], "project": project, "kind": "proposal", "summary": "Share the review",
            "detail": "Publish the notes", "paths": ["review.md"], "tickets": [ticket],
        })
        finding = self.call_ok("finding.list", {"project": project})["items"][0]["record"]
        self.assertEqual((finding["detail"], finding["count"], finding["tickets"]), ("Publish the notes", 1, [ticket]))
        self.assertEqual(self.call_ok("finding.get", {"id": finding["id"]})["record"], finding)
        self.assertEqual(self.call_ok("ticket.brief", {"id": ticket})["findings"][0]["id"], finding["id"])
        self.assertTrue(self.call_ok("events.wait", {"project": project, "cursor": board["cursor"]})["events"])
        page = self.call_ok("timeline.list", {"project": project, "limit": 2, "paginated": True})
        self.assertTrue(page["has_more"])
        older = self.call_ok("timeline.list", {
            "project": project, "before_cursor": page["next_cursor"], "limit": 2, "paginated": True,
        })
        self.assertTrue(all(item["id"] < page["next_cursor"] for item in older["items"]))
        self.assertEqual(self.call_ok("task.list", {
            "project": project, "status": ["completed", "canceled"], "summary": True, "limit": 30,
        })["items"], [])

    def test_current_work_model_and_write_operations_end_to_end(self):
        # Worker CRUD
        w1 = self.call_ok("worker.create", {"record": {"name": "E2E Worker"}})
        w1 = self.call_ok("worker.update", {"id": w1["record"]["id"], "revision": w1["revision"], "patch": {"name": "E2E Worker Renamed"}})
        w_tmp = self.call_ok("worker.create", {"record": {"name": "Unused Worker"}})
        self.call_ok("worker.delete", {"id": w_tmp["record"]["id"], "revision": w_tmp["revision"], "reason": "cleanup"})

        pj = self.call_ok("project.create", {"record": {"name": "E2E Project"}})
        pj_id = pj["record"]["id"]
        pj = self.call_ok("project.update", {"id": pj_id, "revision": pj["revision"], "patch": {"name": "E2E Project Updated"}, "reason": "   "})

        tsk = self.call_ok(
            "task.create",
            {
                "parent": pj_id,
                "record": {"title": "E2E Task", "criteria": ["基準1"]},
                "display": {"summary": "タスク補足"},
            },
        )
        tsk_id = tsk["record"]["id"]
        tsk = self.call_ok(
            "task.update",
            {
                "id": tsk_id,
                "revision": tsk["revision"],
                "patch": {"title": "E2E Task Edited", "criteria": ["基準1", "基準2"], "deadline": None},
                "display": {"summary": ""},
            },
        )

        # Pause & release Task
        tsk = self.call_ok("status.set", {"id": tsk_id, "revision": tsk["revision"], "status": "paused", "release": False, "reason": "hold"})
        tsk = self.call_ok("status.set", {"id": tsk_id, "revision": tsk["revision"], "status": "todo", "release": True, "reason": "resume"})

        # Ticket create & update
        missing_job = {"task": tsk_id, "worker": w1["record"]["id"], "title": "Empty plan", "jobs": []}
        self.assertEqual(self.call_api("ticket.create", {"record": missing_job})[0], 422)
        tkt = self.call_ok(
            "ticket.create",
            {
                "record": {
                    "task": tsk_id,
                    "worker": w1["record"]["id"],
                    "title": "E2E Ticket",
                    "paths": ["review.md"], "permissions": ["read"], "noask": True,
                    "jobs": [
                        {"title": "Job 1", "criteria": ["J1完了"], "resume": "Start at review", "paths": ["review.md"], "display": {"icon": "edit"}},
                        {"title": "Job 2", "criteria": ["J2完了"], "display": {"icon": "test"}},
                    ],
                },
                "display": {"summary": "チケット補足"},
            },
        )
        tkt_id = tkt["record"]["id"]
        tkt = self.call_ok(
            "ticket.update",
            {
                "id": tkt_id,
                "revision": tkt["revision"],
                "patch": {"refs": [], "depends": []},
                "display": {"summary": "更新済み"},
                "reason": "update ticket",
            },
        )

        self.assertEqual(tsk["record"]["title"], "E2E Task Edited")
        tsnap = self.call_ok("ticket.brief", {"id": tkt_id})
        job1 = tsnap["job"]
        self.assertEqual(tsnap["ticket"]["record"]["title"], "E2E Ticket")
        self.assertEqual(job1["record"]["title"], "Job 1")
        first_id = job1["record"]["id"]
        second_id = tsnap["ticket"]["record"]["jobs"][1]["id"]
        context_content = "確認事項\\n判断理由"
        adopted = self.call_ok("knowledge.create", {"parent": pj_id, "record": {"content": context_content}})
        ticket_row = tsnap["ticket"]
        self.call_ok("ticket.update", {"id": tkt_id, "revision": ticket_row["revision"],
                                        "patch": {"knowledges": [adopted["record"]["id"]]}})
        ticket_row = self.call_ok("ticket.brief", {"id": tkt_id})["ticket"]
        handoff = self.call_ok("handoff.set", {
            "id": tkt_id, "revision": ticket_row["revision"], "content": "Inspect the review",
        })
        self.assertEqual(handoff["record"]["handoff"]["content"], "Inspect the review")
        self.assertTrue(handoff["record"]["handoff"]["updated"])
        for target in [tkt_id, first_id, second_id]:
            self.assertEqual(self.call_ok("ticket.brief", {"id": target})["context"],
                             [context_content, "Inspect the review"])
        self.call_ok("handoff.clear", {"id": tkt_id, "revision": handoff["revision"]})
        self.assertEqual(self.call_ok("ticket.brief", {"id": tkt_id})["context"], [context_content])
        self.assertEqual(job1["record"]["resume"], "Start at review")

        started = self.call_ok("run.start", {"ticket": tkt_id, "job": first_id, "revision": job1["revision"]})
        run1 = started["run"]
        run1_id = run1["record"]["id"]
        self.assertNotIn("progress", run1)
        self.assertEqual(self.call_api("run.progress", {"ticket": tkt_id})[0], 422)

        # Retry without a safety prompt payload, then complete Job 1 with evidence.
        self.call_ok("run.finish", {"ticket": tkt_id, "id": run1_id, "revision": run1["revision"], "result": "failed"})
        job1 = self.call_ok("ticket.brief", {"id": tkt_id})["job"]
        retry = self.call_ok("run.start", {"ticket": tkt_id, "job": first_id, "revision": job1["revision"]})["run"]
        self.call_ok("run.finish", {"ticket": tkt_id, "id": retry["record"]["id"], "revision": retry["revision"], "result": "succeeded"})
        tsnap = self.call_ok("ticket.brief", {"id": tkt_id})
        job1 = tsnap["job"]
        job_done = self.call_ok("status.set", {
            "id": first_id, "revision": job1["revision"], "status": "completed", "result": "J1 ok",
            "evidence": [{"title": "Review", "kind": "file", "uri": "review.md", "summary": "Evidence"}],
        })
        evidence = job_done["record"]["evidence"][0]
        artifact = self.call_ok("artifact.get", {"id": evidence})["record"]
        self.assertEqual((artifact["task"], artifact["job"]), (tsk_id, first_id))

        for key, category in [("ticket", "external"), ("job", "ambiguity")]:
            row = self.call_ok("ticket.brief", {"id": tkt_id})[key]
            block_params = {"id": row["record"]["id"], "revision": row["revision"], "status": "blocked"}
            self.assertEqual(self.call_api("status.set", block_params)[0], 422)
            blocked = self.call_ok("status.set", {**block_params, "block": category})
            self.assertEqual(blocked["record"]["block"], category)
            unblocked = self.call_ok("status.set", {
                "id": row["record"]["id"], "revision": blocked["revision"],
                "status": "doing" if blocked["started"] else "todo", "resolved": True,
            })
            self.assertNotIn("block", unblocked["record"])

        # Job 2 may start and finish without a Run.
        tsnap = self.call_ok("ticket.brief", {"id": tkt_id})
        job2 = tsnap["job"]
        self.call_ok("status.set", {"id": job2["record"]["id"], "revision": job2["revision"], "status": "doing"})
        tsnap = self.call_ok("ticket.brief", {"id": tkt_id})
        job2 = tsnap["job"]
        self.assertIsNone(tsnap["run"])
        rejected, _ = self.call_api("status.set", {"id": job2["record"]["id"], "revision": job2["revision"],
                                                    "status": "completed", "result": "  "})
        self.assertEqual(rejected, 422)
        completed = self.call_ok("status.set", {"id": job2["record"]["id"], "revision": job2["revision"], "status": "completed"})
        self.assertEqual(completed["record"]["status"], "completed")
        self.assertNotIn("result", completed["record"])

        psnap = self.call_ok("project.snapshot", {"id": pj_id})
        tsk_now = psnap["tasks"][0]["task"]
        completed_task = self.call_ok("status.set", {"id": tsk_id, "revision": tsk_now["revision"], "status": "completed"})
        self.assertEqual(completed_task["record"]["status"], "completed")
        other = self.call_ok("task.create_one_shot", {
            "parent": pj_id, "worker": w1["record"]["id"], "record": {"title": "Canceled", "criteria": ["Done"]},
        })
        other_ticket = other["ticket"]
        reason = "out of scope"
        canceled_ticket = self.call_ok("status.set", {
            "id": other_ticket["record"]["id"], "revision": other_ticket["revision"],
            "status": "canceled", "reason": reason,
        })
        self.assertEqual(canceled_ticket["record"]["reason"], reason)
        other_task = self.call_ok("task.get", {"id": other["task"]["record"]["id"]})
        self.call_ok("status.set", {
            "id": other_task["record"]["id"], "revision": other_task["revision"], "status": "canceled", "reason": reason,
        })
        board = self.call_ok("project.board", {"id": pj_id})
        self.assertEqual((board["completed"], board["canceled"], board["tasks"]), (1, 1, []))
        terminal = self.call_ok("task.list", {"project": pj_id, "status": ["completed", "canceled"], "summary": True, "limit": 1})
        self.assertTrue(terminal["has_more"])
        older = self.call_ok("task.list", {"project": pj_id, "status": ["completed", "canceled"],
                                           "summary": True, "limit": 1, "cursor": terminal["next_cursor"]})
        self.assertEqual({terminal["items"][0]["record"]["status"], older["items"][0]["record"]["status"]},
                         {"completed", "canceled"})

        # Knowledge CRUD & supersede
        kn1 = self.call_ok("knowledge.create", {"parent": pj_id, "record": {"content": "方針1\n根拠1"}, "reason": "add"})
        kn2 = self.call_ok("knowledge.create", {"parent": pj_id, "record": {"content": "方針2\n根拠2", "prev": kn1["record"]["id"]}, "reason": "replace"})
        kn2 = self.call_ok("knowledge.update", {"id": kn2["record"]["id"], "revision": kn2["revision"], "patch": {"status": "replaced"}, "reason": "retire"})
        self.call_ok("knowledge.delete", {"id": kn2["record"]["id"], "revision": kn2["revision"], "reason": "delete"})

        # Task purge & Project delete
        tsk_now = self.call_ok("task.get", {"id": tsk_id})
        self.call_ok("task.purge", {"id": tsk_id, "revision": tsk_now["revision"]})
        psnap = self.call_ok("project.snapshot", {"id": pj_id})
        pj_now = psnap["project"]
        self.call_ok("project.delete", {"id": pj_id, "revision": pj_now["revision"], "reason": "done"})

    def test_context_mode_sync_transition_candidates_and_off_return(self):
        # Default mode is off
        self.assertEqual(self.call_ok("context.get"), {"context_mode": "off"})

        # TTJWeb change is immediately visible in CLI
        self.assertEqual(self.call_ok("context.set", {"context_mode": "ticket"}), {"context_mode": "ticket"})
        cli_out = subprocess.run(
            [REAL_CORE, "--home", self.home, "work", "context-mode"],
            env=isolated_core_env(),
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(cli_out.stdout.strip(), "ticket")

        # CLI change is immediately visible in TTJWeb without Core restart
        subprocess.run(
            [REAL_CORE, "--home", self.home, "work", "context-mode", "job"],
            env=isolated_core_env(),
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(self.call_ok("context.get"), {"context_mode": "job"})

        # Build a Ticket with 2 Jobs and 2 dependent Tickets
        pj_id = self.call_ok("project.create", {"record": {"name": "Context E2E"}})["record"]["id"]
        wkr_id = self.call_ok("worker.create", {"record": {"name": "Worker 1"}})["record"]["id"]
        tsk_id = self.call_ok("task.create", {
            "parent": pj_id,
            "record": {"title": "Flow", "criteria": ["done"]},
        })["record"]["id"]
        tkt1 = self.call_ok("ticket.create", {
            "record": {
                "task": tsk_id,
                "worker": wkr_id,
                "title": "Root",
                "jobs": [
                    {"title": "Job 1", "criteria": ["j1"]},
                    {"title": "Job 2", "criteria": ["j2"]},
                ],
            },
        })["record"]
        tkt_a = self.call_ok("ticket.create", {
            "record": {
                "task": tsk_id,
                "worker": wkr_id,
                "title": "Next A",
                "depends": [tkt1["id"]],
                "jobs": [{"title": "Job A", "criteria": ["a"]}],
            },
        })["record"]
        tkt_b = self.call_ok("ticket.create", {
            "record": {
                "task": tsk_id,
                "worker": wkr_id,
                "title": "Next B",
                "depends": [tkt1["id"]],
                "jobs": [{"title": "Job B", "criteria": ["b"]}],
            },
        })["record"]

        # Complete Job 1 -> job mode proposes Job 2 with brief size and resume prompt
        j1_id, j2_id = tkt1["jobs"][0]["id"], tkt1["jobs"][1]["id"]
        j1 = self.call_ok("job.get", {"id": j1_id, "summary": True})
        self.call_ok("status.set", {"id": j1_id, "revision": j1["revision"], "status": "doing"})
        j1 = self.call_ok("job.get", {"id": j1_id, "summary": True})
        self.call_ok("status.set", {"id": j1_id, "revision": j1["revision"], "status": "completed", "result": "j1 ok"})

        tr_job = self.call_ok("context.transition", {"id": j1_id})
        self.assertTrue(tr_job["should_propose"])
        self.assertEqual(tr_job["boundary"], "job")
        self.assertEqual(tr_job["selection"], "unique")
        self.assertEqual(tr_job["next"]["job_id"], j2_id)
        self.assertIn(f"Job: {j2_id}", tr_job["next"]["resume_prompt"])
        self.assertGreater(tr_job["next"]["brief_size"]["chars"], 0)
        self.assertGreater(tr_job["next"]["brief_size"]["bytes"], 0)

        # Complete Job 2 -> Ticket completes and unblocks Next A & Next B (ambiguous candidates)
        j2 = self.call_ok("job.get", {"id": j2_id, "summary": True})
        self.call_ok("status.set", {"id": j2_id, "revision": j2["revision"], "status": "doing"})
        j2 = self.call_ok("job.get", {"id": j2_id, "summary": True})
        self.call_ok("status.set", {"id": j2_id, "revision": j2["revision"], "status": "completed", "result": "j2 ok"})

        tr_tkt = self.call_ok("context.transition", {"id": tkt1["id"]})
        self.assertTrue(tr_tkt["should_propose"])
        self.assertEqual(tr_tkt["boundary"], "ticket")
        self.assertEqual(tr_tkt["selection"], "ambiguous")
        self.assertEqual({c["ticket_id"] for c in tr_tkt["candidates"]}, {tkt_a["id"], tkt_b["id"]})

        # Selecting one candidate calls context.resume and yields prompt + brief size
        resume_a = self.call_ok("context.resume", {"id": tkt_a["id"]})
        self.assertEqual(resume_a["ticket_id"], tkt_a["id"])
        self.assertIn(f"Ticket: {tkt_a['id']}", resume_a["resume_prompt"])
        self.assertGreater(resume_a["brief_size"]["bytes"], 0)

        # Returning to off immediately stops proposals without changing records
        cursor_before = self.call_ok("events.list")["cursor"]
        self.assertEqual(self.call_ok("context.set", {"context_mode": "off"}), {"context_mode": "off"})
        self.assertEqual(self.call_ok("context.transition", {"id": tkt1["id"]}), {"mode": "off", "should_propose": False})
        self.assertEqual(self.call_ok("events.list")["cursor"], cursor_before)


if __name__ == "__main__":
    unittest.main()
