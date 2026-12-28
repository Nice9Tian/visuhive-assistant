"""Unit and mock-HTTP integration tests for neco-drive."""

from __future__ import annotations

import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import stat
import sys
import tempfile
import threading
import unittest
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.abspath(os.path.join(HERE, "..", "neco-drive", "lib"))
if LIB not in sys.path:
    sys.path.insert(0, LIB)

from necodrive.cli import import_single_item  # noqa: E402
from necodrive.client import Credentials, NecoDriveApiClient, RemoteError  # noqa: E402
from necodrive.daemon import NecoDriveDaemon  # noqa: E402
from necodrive.storage import BlobStore, StorageError, source_ref_for_sha256  # noqa: E402


class FakeBffServer:
    def __init__(self):
        self.jobs: list[dict] = []
        self.completed: dict[str, dict] = {}
        self.vault_pull_chunks: dict[tuple[str, int], bytes] = {}
        self.vault_pushed_chunks: dict[tuple[str, int], tuple[bytes, str]] = {}
        self.cache_uploads: dict[str, list[bytes]] = {}
        self.registered_imports: list[dict] = []
        self.active_refs: list[str] = []
        self.reject_tier = False
        self._upload_seq = 0

        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                return

            def _check_auth(self) -> bool:
                auth = self.headers.get("Authorization", "")
                if not auth.startswith("Bearer mcpk_"):
                    self._send_json(401, {"error": "bad-key", "message": "missing key"})
                    return False
                if outer.reject_tier:
                    self._send_json(403, {"error": "forbidden-tier", "message": "internal tier required"})
                    return False
                return True

            def _send_json(self, code: int, payload: dict) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _read_body(self) -> bytes:
                length = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(length) if length > 0 else b""

            def do_GET(self):
                if not self._check_auth():
                    return
                parsed = urllib.parse.urlparse(self.path)
                p = parsed.path
                if p == "/api/ai-desk/neco-drive/active-refs":
                    self._send_json(200, {"ok": True, "manifestVersion": 7, "sourceRefs": outer.active_refs})
                    return
                parts = p.strip("/").split("/")
                # api/ai-desk/neco-drive/jobs/<jobId>/chunk/<idx>
                if len(parts) == 7 and parts[:4] == ["api", "ai-desk", "neco-drive", "jobs"] and parts[5] == "chunk":
                    job_id = urllib.parse.unquote(parts[4])
                    idx = int(parts[6])
                    data = outer.vault_pull_chunks.get((job_id, idx))
                    if data is None:
                        self._send_json(404, {"error": "not-found"})
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self._send_json(404, {"error": "not-found"})

            def do_POST(self):
                if not self._check_auth():
                    return
                parsed = urllib.parse.urlparse(self.path)
                p = parsed.path
                raw = self._read_body()
                body = json.loads(raw.decode("utf-8")) if raw else {}

                if p == "/api/ai-desk/neco-drive/poll":
                    job = outer.jobs.pop(0) if outer.jobs else None
                    self._send_json(200, {"ok": True, "job": job})
                    return

                parts = p.strip("/").split("/")
                if len(parts) == 6 and parts[:4] == ["api", "ai-desk", "neco-drive", "jobs"] and parts[5] == "complete":
                    job_id = urllib.parse.unquote(parts[4])
                    outer.completed[job_id] = body
                    self._send_json(200, {"ok": True})
                    return

                if p == "/api/ai-desk/mcp-blobs/upload-init":
                    outer._upload_seq += 1
                    uid = f"up_{outer._upload_seq}"
                    bid = f"blob_{outer._upload_seq:032x}"
                    outer.cache_uploads[uid] = []
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "uploadId": uid,
                            "blobId": bid,
                            "chunkPlainBytes": 1024,
                        },
                    )
                    return

                if p == "/api/ai-desk/neco-drive/import-register":
                    outer.registered_imports.append(body)
                    file_id = f"file_{len(outer.registered_imports)}"
                    outer.active_refs.append(body["sourceRef"])
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "deduplicated": False,
                            "file": {"id": file_id, **body},
                        },
                    )
                    return

                self._send_json(404, {"error": "not-found"})

            def do_DELETE(self):
                if not self._check_auth():
                    return
                prefix = "/api/ai-desk/mcp-blobs/uploads/"
                if self.path.startswith(prefix):
                    outer.cache_uploads.pop(urllib.parse.unquote(self.path[len(prefix):]), None)
                    self._send_json(200, {"ok": True})
                    return
                self._send_json(404, {"error": "not-found"})

            def do_PUT(self):
                if not self._check_auth():
                    return
                parsed = urllib.parse.urlparse(self.path)
                p = parsed.path
                qs = urllib.parse.parse_qs(parsed.query)
                data = self._read_body()
                parts = p.strip("/").split("/")

                # api/ai-desk/neco-drive/jobs/<jobId>/chunk/<idx>
                if len(parts) == 7 and parts[:4] == ["api", "ai-desk", "neco-drive", "jobs"] and parts[5] == "chunk":
                    job_id = urllib.parse.unquote(parts[4])
                    idx = int(parts[6])
                    outer.vault_pushed_chunks[(job_id, idx)] = (data, qs.get("isLast", [""])[0])
                    self._send_json(200, {"ok": True, "index": idx})
                    return

                # api/ai-desk/mcp-blobs/upload-chunk/<uploadId>/<idx>
                if len(parts) == 6 and parts[:4] == ["api", "ai-desk", "mcp-blobs", "upload-chunk"]:
                    uid = urllib.parse.unquote(parts[4])
                    outer.cache_uploads.setdefault(uid, []).append(data)
                    self._send_json(200, {"ok": True})
                    return

                self._send_json(404, {"error": "not-found"})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.origin = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class TestBlobStore(unittest.TestCase):
    def test_write_verify_and_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = BlobStore(tmp)
            store.ensure_dirs()
            payload = b"Test File\n" * 50
            sha = hashlib.sha256(payload).hexdigest()
            ref = store.write_from_chunks([payload[:100], payload[100:]], expected_sha256=sha, expected_size=len(payload))
            self.assertEqual(ref, f"{sha[:2]}/{sha}")
            path = store.blob_path(ref)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o640)
            self.assertTrue(store.has_valid_blob(ref, expected_size=len(payload), verify_hash=True))

    def test_reject_path_traversal_and_checksum_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = BlobStore(tmp)
            store.ensure_dirs()
            with self.assertRaises(StorageError):
                store.blob_path("../etc/passwd")
            with self.assertRaises(StorageError):
                store.blob_path("aa/" + ("b" * 64))

            bad = b"corrupted bytes"
            good_sha = hashlib.sha256(b"expected bytes").hexdigest()
            with self.assertRaises(StorageError) as ctx:
                store.write_from_chunks([bad], expected_sha256=good_sha, expected_size=len(bad))
            self.assertEqual(ctx.exception.code, "sha256_mismatch")
            self.assertEqual(store.list_all_refs(), [])
            os.symlink(tmp, os.path.join(store.blobs_dir, "aa"))
            with self.assertRaises(StorageError):
                store.delete_blob("aa/" + "a" * 64)


class TestDaemonAndImporter(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = BlobStore(os.path.join(self.tmp.name, "neco-drive"))
        self.store.ensure_dirs()
        self.server = FakeBffServer()
        self.creds = Credentials(mcp_key="mcpk_" + ("A" * 32), aidesk_origin=self.server.origin)
        self.api = NecoDriveApiClient(self.creds, timeout_s=5.0)
        self.logs: list[dict] = []
        self.daemon = NecoDriveDaemon(store=self.store, api=self.api, poll_wait_ms=10, log_fn=self.logs.append)

    def tearDown(self):
        self.server.close()
        self.tmp.cleanup()

    def test_pull_push_and_gc_jobs(self):
        # 1. pull_from_vault (VisuHive -> local storage transfer)
        content = b"0123456789abcdef" * 200
        sha = hashlib.sha256(content).hexdigest()
        ref = source_ref_for_sha256(sha)
        self.server.vault_pull_chunks[("job_pull_1", 0)] = content[:1024]
        self.server.vault_pull_chunks[("job_pull_1", 1)] = content[1024:]
        pull_job = {
            "jobId": "job_pull_1",
            "type": "pull_from_vault",
            "fileId": "file_abc",
            "blobId": "blob_1",
            "size": len(content),
            "sha256": sha,
            "chunkCount": 2,
            "chunkPlainBytes": 1024,
        }
        self.daemon.execute_job(pull_job)
        self.assertEqual(
            self.server.completed["job_pull_1"],
            {"ok": True, "sourceRef": ref, "sha256": sha, "size": len(content)},
        )
        self.assertTrue(self.store.has_valid_blob(ref, expected_size=len(content), verify_hash=True))

        # 2. push_to_vault (on-demand cache fill / local storage -> VisuHive transfer)
        push_job = {
            "jobId": "job_push_1",
            "type": "push_to_vault",
            "fileId": "file_abc",
            "sourceRef": ref,
            "size": len(content),
            "sha256": sha,
            "chunkCount": 4,
            "chunkPlainBytes": 1024,
        }
        self.daemon.execute_job(push_job)
        self.assertTrue(self.server.completed["job_push_1"]["ok"])
        reassembled = b"".join(self.server.vault_pushed_chunks[("job_push_1", i)][0] for i in range(4))
        self.assertEqual(reassembled, content)
        self.assertEqual(self.server.vault_pushed_chunks[("job_push_1", 0)][1], "0")
        self.assertEqual(self.server.vault_pushed_chunks[("job_push_1", 3)][1], "1")

        # 3. gc_blobs
        gc_job = {"jobId": "job_gc_1", "type": "gc_blobs", "unreferencedSourceRefs": [ref]}
        self.server.active_refs = [ref]
        self.daemon.execute_job(gc_job)
        self.assertEqual(self.server.completed["job_gc_1"], {"ok": True, "deleted": 0})
        self.assertTrue(self.store.has_valid_blob(ref))
        self.server.active_refs.clear()
        self.daemon.execute_job(gc_job)
        self.assertEqual(self.server.completed["job_gc_1"], {"ok": True, "deleted": 1})
        self.assertFalse(self.store.has_valid_blob(ref))

    def test_import_small_cached_vs_large_uncached(self):
        small_file = os.path.join(self.tmp.name, "sample.pdf")
        small_bytes = b"%PDF-1.7 sample" * 80
        with open(small_file, "wb") as fh:
            fh.write(small_bytes)

        res_small = import_single_item(
            store=self.store,
            api=self.api,
            item={
                "path": small_file,
                "title": "测试文档",
                "group": "文档",
                "protected": True,
                "access": "secret",
            },
            auto_cache_max_bytes=10_000,
        )
        self.assertTrue(res_small["cached"])
        self.assertEqual(self.server.registered_imports[0]["protected"], True)
        self.assertEqual(self.server.registered_imports[0]["access"], "secret")
        self.assertIn("cacheUpload", self.server.registered_imports[0])
        up_id = self.server.registered_imports[0]["cacheUpload"]["uploadId"]
        self.assertEqual(b"".join(self.server.cache_uploads[up_id]), small_bytes)

        large_file = os.path.join(self.tmp.name, "sample.mp4")
        large_bytes = b"MP4DATA" * 3000
        with open(large_file, "wb") as fh:
            fh.write(large_bytes)

        res_large = import_single_item(
            store=self.store,
            api=self.api,
            item={
                "path": large_file,
                "title": "测试视频",
                "group": "视频",
                "protected": True,
                "access": "normal",
            },
            auto_cache_max_bytes=10_000,  # threshold smaller than large_bytes -> uncached
        )
        self.assertFalse(res_large["cached"])
        self.assertNotIn("cacheUpload", self.server.registered_imports[1])

    def test_abort_partial_cache_upload_on_short_read(self):
        path = os.path.join(self.tmp.name, "short.bin")
        with open(path, "wb") as fh:
            fh.write(b"x" * 1024)
        with self.assertRaisesRegex(IOError, "提前结束"):
            self.api.upload_cache_blob(path, "short.bin", "application/octet-stream", 1025)
        self.assertEqual(self.server._upload_seq, 1)
        self.assertEqual(self.server.cache_uploads, {})

    def test_external_tier_rejected_cleanly(self):
        self.server.reject_tier = True
        with self.assertRaises(RemoteError) as ctx:
            self.api.poll("test-node", 1024, wait_ms=10)
        self.assertEqual(ctx.exception.status, 403)
        self.assertEqual(ctx.exception.code, "forbidden-tier")


if __name__ == "__main__":
    unittest.main()
