import http.client
import json
import os
from http.server import ThreadingHTTPServer
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.parse import urlencode

from artifact_preview import MAX_PREVIEW_BYTES
from server import make_handler


class ArtifactPreviewTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name)
        self.root = base / "artifacts"
        self.root.mkdir()
        self.outside = base / "outside.md"
        self.outside.write_text("# Outside", encoding="utf-8")
        self.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), make_handler(artifact_roots=[self.root], auth_token="test-token"),
        )
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)

    def request(self, path, authenticated=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            headers = {"Authorization": "Bearer test-token"} if authenticated else {}
            conn.request("GET", "/api/artifact-preview?" + urlencode({"uri": path, "kind": "file"}), headers=headers)
            response = conn.getresponse()
            self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    def test_markdown_text_and_image(self):
        markdown = self.root / "notes & check.md"
        markdown.write_bytes(b"# Heading\n<script>unsafe</script>")
        for path in (markdown.name, str(markdown), markdown.as_uri()):
            with self.subTest(form=path == markdown.name):
                self.assertEqual(self.request(path), (200, {
                    "kind": "markdown", "content": "# Heading\n<script>unsafe</script>",
                }))
        (self.root / "check.txt").write_text("plain text", encoding="utf-8")
        self.assertEqual(self.request("check.txt"), (200, {"kind": "text", "content": "plain text"}))
        (self.root / "sample.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        self.assertEqual(self.request("sample.png"), (
            200, {"kind": "image", "mime": "image/png", "data": "iVBORw0KGgo="},
        ))

    def test_rejects_traversal_unapproved_paths_and_remote_file_uris(self):
        for path in ("../outside.md", r"..\outside.md", str(self.outside), self.outside.as_uri(),
                     "file:///reports/%2E%2E/outside.md", "file://example.test/share/file.md"):
            self.assertEqual(self.request(path)[0], 403)
        self.assertEqual(self.request("missing.md")[0], 404)
        self.assertEqual(self.request("missing.md", authenticated=False)[0], 401)

    def test_rejects_links(self):
        link = self.root / "linked-dir"
        outside_dir = self.outside.parent / "separate"
        outside_dir.mkdir()
        (outside_dir / "note.md").write_text("# Outside", encoding="utf-8")
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(outside_dir), str(link))
            self.addCleanup(link.rmdir)
        else:
            link.symlink_to(outside_dir, target_is_directory=True)
        self.assertEqual(self.request("linked-dir/note.md")[0], 403)

    def test_rejects_binary_and_oversized_files(self):
        (self.root / "sample.bin").write_bytes(b"abc\x00")
        self.assertEqual(self.request("sample.bin")[0], 415)
        with (self.root / "large.txt").open("wb") as stream:
            stream.truncate(MAX_PREVIEW_BYTES + 1)
        self.assertEqual(self.request("large.txt")[0], 413)
