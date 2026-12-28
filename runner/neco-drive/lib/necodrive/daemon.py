"""Long-polling sync worker for neco-drive.service."""

from __future__ import annotations

import json
import socket
import sys
import time
from typing import Callable

from .client import CHUNK_PLAIN_BYTES, NecoDriveApiClient, RemoteError, compute_chunk_count
from .storage import BlobStore, StorageError


def default_log(record: dict) -> None:
    sys.stderr.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stderr.flush()


class NecoDriveDaemon:
    def __init__(
        self,
        store: BlobStore,
        api: NecoDriveApiClient,
        node_id: str | None = None,
        poll_wait_ms: int = 25000,
        log_fn: Callable[[dict], None] = default_log,
    ):
        self.store = store
        self.api = api
        self.node_id = node_id or socket.gethostname()
        self.poll_wait_ms = poll_wait_ms
        self.log_fn = log_fn
        self._stop = False

    def stop(self) -> None:
        self._stop = True

    def _audit(self, event: str, **fields) -> None:
        rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event, **fields}
        try:
            self.log_fn(rec)
        except Exception:
            pass

    def execute_job(self, job: dict) -> None:
        job_id = str(job.get("jobId") or "").strip()
        job_type = str(job.get("type") or "").strip()
        if not job_id or not job_type:
            self._audit("skip_invalid_job", raw_type=job_type)
            return

        t0 = time.monotonic()
        try:
            if job_type == "pull_from_vault":
                with self.store.lock():
                    res = self._handle_pull_from_vault(job_id, job)
            elif job_type == "push_to_vault":
                res = self._handle_push_to_vault(job_id, job)
            elif job_type == "gc_blobs":
                with self.store.lock():
                    res = self._handle_gc_blobs(job)
            else:
                raise StorageError("unsupported_job", f"不支持的任务类型：{job_type}")

            self.api.complete_job(job_id, {"ok": True, **res})
            self._audit(
                "job_ok",
                jobId=job_id,
                type=job_type,
                fileId=job.get("fileId"),
                ms=round((time.monotonic() - t0) * 1000, 1),
            )
        except Exception as exc:
            err_msg = f"{getattr(exc, 'code', exc.__class__.__name__)}: {exc}"
            self._audit(
                "job_failed",
                jobId=job_id,
                type=job_type,
                fileId=job.get("fileId"),
                error=err_msg,
            )
            try:
                self.api.complete_job(job_id, {"ok": False, "error": err_msg[:400]})
            except Exception as report_exc:
                self._audit("job_report_failed", jobId=job_id, error=str(report_exc)[:200])

    def _handle_pull_from_vault(self, job_id: str, job: dict) -> dict:
        size = int(job["size"])
        sha256 = str(job["sha256"]).strip().lower()
        chunk_plain = int(job.get("chunkPlainBytes") or CHUNK_PLAIN_BYTES)
        chunk_count = int(job.get("chunkCount") or compute_chunk_count(size, chunk_plain))

        def _fetch_chunks():
            for idx in range(chunk_count):
                yield self.api.download_job_chunk(job_id, idx)

        source_ref = self.store.write_from_chunks(_fetch_chunks(), expected_sha256=sha256, expected_size=size)
        return {"sourceRef": source_ref, "sha256": sha256, "size": size}

    def _handle_push_to_vault(self, job_id: str, job: dict) -> dict:
        source_ref = str(job["sourceRef"]).strip()
        size = int(job["size"])
        sha256 = str(job["sha256"]).strip().lower()
        chunk_plain = int(job.get("chunkPlainBytes") or CHUNK_PLAIN_BYTES)
        chunk_count = int(job.get("chunkCount") or compute_chunk_count(size, chunk_plain))

        # Verify full plaintext sha256 on disk BEFORE uploading chunks so corrupt disk data never enters Vault cache
        self.store.verify_full_blob(source_ref, expected_sha256=sha256, expected_size=size)

        for idx in range(chunk_count):
            chunk = self.store.read_chunk(source_ref, idx, chunk_plain, size)
            is_last = idx == (chunk_count - 1)
            self.api.upload_job_chunk(job_id, idx, chunk, is_last=is_last)

        return {"sourceRef": source_ref, "sha256": sha256, "size": size}

    def _handle_gc_blobs(self, job: dict) -> dict:
        refs = job.get("unreferencedSourceRefs")
        if not isinstance(refs, list):
            return {"deleted": 0}
        # Queued GC may refer to content re-imported since the job was issued.
        active = set(self.api.get_active_refs()["sourceRefs"])
        deleted = 0
        for raw_ref in refs:
            if not isinstance(raw_ref, str) or raw_ref.strip() in active:
                continue
            try:
                if self.store.delete_blob(raw_ref):
                    deleted += 1
            except StorageError as exc:
                self._audit("gc_skip_bad_ref", ref=raw_ref, error=exc.message)
        return {"deleted": deleted}

    def run_forever(self) -> None:
        self.store.ensure_dirs()
        self._audit("daemon_started", root=self.store.root_dir, origin=self.api.creds.aidesk_origin, node=self.node_id)
        backoff_s = 1.0

        while not self._stop:
            try:
                free_bytes = self.store.disk_free_bytes()
                job = self.api.poll(node_id=self.node_id, disk_free_bytes=free_bytes, wait_ms=self.poll_wait_ms)
                backoff_s = 1.0
                if job is not None:
                    self.execute_job(job)
            except RemoteError as exc:
                # 401 / 403 (e.g. key not yet promoted to `internal` or deploy in progress): back off quietly without spamming
                wait = 15.0 if exc.status in (401, 403, 404) else min(30.0, backoff_s)
                self._audit("poll_http_error", status=exc.status, code=exc.code, message=exc.message, retryInS=wait)
                self._sleep_interruptible(wait)
                backoff_s = min(30.0, backoff_s * 2.0)
            except Exception as exc:
                wait = min(30.0, backoff_s)
                self._audit("poll_network_error", error=str(exc)[:250], retryInS=wait)
                self._sleep_interruptible(wait)
                backoff_s = min(30.0, backoff_s * 2.0)

        self._audit("daemon_stopped")

    def _sleep_interruptible(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while not self._stop:
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            time.sleep(min(0.5, rem))
