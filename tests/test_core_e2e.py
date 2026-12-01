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


def _supports_ttj_1_2(binary):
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
        return data.get("protocol") == "TTJ/1.2.0"
    except Exception:
        return False
    finally:
        shutil.rmtree(probe_home, ignore_errors=True)


def _resolve_core_binary():
    candidates = [
        os.environ.get("TTJWEB_TEST_CORE"),
        shutil.which("ttjcore"),
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            if _supports_ttj_1_2(candidate):
                return candidate
    return None


REAL_CORE = _resolve_core_binary()


@unittest.skipUnless(REAL_CORE, "TTJ/1.2.0 ttjcore binary not available in this environment")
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
            "worker_name": "OneShot worker",
            "record": {"title": "Verify the release", "criteria": ["The link opens"]},
        })
        task = created["task"]["record"]
        ticket = created["ticket"]["record"]
        self.assertEqual(ticket["task_id"], task["id"])
        self.assertEqual(len(ticket["jobs"]), 1)
        self.assertEqual(ticket["jobs"][0]["title"], task["title"])
        self.assertEqual(ticket["jobs"][0]["criteria"], task["criteria"])
        workers = self.call_ok("worker.list")["items"]
        self.assertEqual([item["record"]["id"] for item in workers], [ticket["worker_id"]])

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
        missing_job = {"task_id": tsk_id, "worker_id": w1["record"]["id"], "title": "Empty plan", "jobs": []}
        self.assertEqual(self.call_api("ticket.create", {"record": missing_job})[0], 422)
        tkt = self.call_ok(
            "ticket.create",
            {
                "record": {
                    "task_id": tsk_id,
                    "worker_id": w1["record"]["id"],
                    "title": "E2E Ticket",
                    "jobs": [
                        {"title": "Job 1", "criteria": ["J1完了"], "run": True, "display": {"icon": "edit"}},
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
                "patch": {"resume": None, "refs": [], "artifacts": [], "depends": []},
                "display": {"summary": "更新済み"},
                "reason": "update ticket",
            },
        )

        self.assertEqual(tsk["record"]["title"], "E2E Task Edited")
        tsnap = self.call_ok("ticket.snapshot", {"id": tkt_id})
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
        task_row = tsnap["task"]
        self.call_ok("task.update", {"id": tsk_id, "revision": task_row["revision"], "ticket_id": tkt_id,
                                      "patch": {"handoffs": [{"current_job_id": second_id, "context": "Job 2 の申し送り"}]}})
        self.assertEqual(self.call_ok("ticket.snapshot", {"id": first_id})["context"], [context_content])
        self.assertEqual(self.call_ok("ticket.snapshot", {"id": second_id})["context"], [context_content, "Job 2 の申し送り"])
        self.assertEqual(self.call_ok("ticket.snapshot", {"id": tkt_id})["context"], [context_content, "Job 2 の申し送り"])

        started = self.call_ok("run.start", {"ticket_id": tkt_id, "job": first_id, "revision": job1["revision"]})
        run1 = started["run"]
        run1_id = run1["record"]["id"]
        self.assertNotIn("progress", run1)
        self.assertEqual(self.call_api("run.progress", {"ticket_id": tkt_id})[0], 422)

        # Retry without a safety prompt payload, then complete Job 1 with evidence.
        self.call_ok("run.finish", {"ticket_id": tkt_id, "id": run1_id, "revision": run1["revision"], "result": "failed"})
        job1 = self.call_ok("ticket.snapshot", {"id": tkt_id})["job"]
        retry = self.call_ok("run.start", {"ticket_id": tkt_id, "job": first_id, "revision": job1["revision"]})["run"]
        self.call_ok("run.finish", {"ticket_id": tkt_id, "id": retry["record"]["id"], "revision": retry["revision"], "result": "succeeded"})
        tsnap = self.call_ok("ticket.snapshot", {"id": tkt_id})
        job1 = tsnap["job"]
        self.call_ok("status.set", {"id": job1["record"]["id"], "revision": job1["revision"], "status": "completed", "result": "J1 ok"})

        # Job 2 may start and finish without a Run.
        tsnap = self.call_ok("ticket.snapshot", {"id": tkt_id})
        job2 = tsnap["job"]
        self.call_ok("status.set", {"id": job2["record"]["id"], "revision": job2["revision"], "status": "doing"})
        tsnap = self.call_ok("ticket.snapshot", {"id": tkt_id})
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

        # Knowledge CRUD & supersede
        kn1 = self.call_ok("knowledge.create", {"parent": pj_id, "record": {"content": "方針1\n根拠1"}, "reason": "add"})
        kn2 = self.call_ok("knowledge.create", {"parent": pj_id, "record": {"content": "方針2\n根拠2", "supersedes": kn1["record"]["id"]}, "reason": "replace"})
        kn2 = self.call_ok("knowledge.update", {"id": kn2["record"]["id"], "revision": kn2["revision"], "patch": {"status": "supersed"}, "reason": "retire"})
        self.call_ok("knowledge.delete", {"id": kn2["record"]["id"], "revision": kn2["revision"], "reason": "delete"})

        # Task purge & Project delete
        psnap = self.call_ok("project.snapshot", {"id": pj_id})
        tsk_now = psnap["tasks"][0]["task"]
        self.call_ok("task.purge", {"id": tsk_id, "revision": tsk_now["revision"]})
        psnap = self.call_ok("project.snapshot", {"id": pj_id})
        pj_now = psnap["project"]
        self.call_ok("project.delete", {"id": pj_id, "revision": pj_now["revision"], "reason": "done"})


if __name__ == "__main__":
    unittest.main()
