"""Outbound HTTPS client talking to VisuHive AI Desk BFF (/api/ai-desk/neco-drive/*)."""

from __future__ import annotations

from dataclasses import dataclass
import json
import math
import os
import re
import urllib.error
import urllib.parse
import urllib.request

MCP_KEY_RE = re.compile(r"^mcpk_[A-Za-z0-9_-]{20,200}$")
CHUNK_PLAIN_BYTES = 4 * 1024 * 1024
MAX_FILE_BYTES = 512 * 1024 * 1024


class RemoteError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(f"HTTP {status} ({code}): {message}")
        self.status = status
        self.code = code
        self.message = message


@dataclass(frozen=True)
class Credentials:
    mcp_key: str
    aidesk_origin: str


def load_credentials(path: str) -> Credentials:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError("凭据文件格式错误：顶层必须是 JSON 对象")
    mcp_key = str(data.get("mcpKey") or "").strip()
    if not MCP_KEY_RE.match(mcp_key):
        raise ValueError("凭据文件缺少合法的 mcpKey（mcpk_...）")
    origin = str(data.get("aideskOrigin") or os.environ.get("AIDESK_ORIGIN") or "https://visuhive.com").strip().rstrip("/")
    parsed = urllib.parse.urlparse(origin)
    local = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    if (not parsed.hostname or parsed.username is not None or parsed.path or parsed.query or parsed.fragment
            or not (parsed.scheme == "https" or (local and parsed.scheme == "http"))):
        raise ValueError("aideskOrigin 必须是 HTTPS 源地址，只有本机回环允许 HTTP")
    return Credentials(mcp_key=mcp_key, aidesk_origin=origin)


def compute_chunk_count(size: int, chunk_plain_bytes: int = CHUNK_PLAIN_BYTES) -> int:
    if size < 0 or size > MAX_FILE_BYTES:
        raise ValueError(f"文件大小超出云端分块范围：{size}")
    return 1 if size == 0 else math.ceil(size / chunk_plain_bytes)


class NecoDriveApiClient:
    def __init__(self, creds: Credentials, timeout_s: float = 60.0):
        self.creds = creds
        self.timeout_s = timeout_s

    def _headers(self, content_type: str | None = None, accept: str = "application/json") -> dict[str, str]:
        hdrs = {
            "Accept": accept,
            "User-Agent": "neco-drive/1.0",
        }
        if content_type:
            hdrs["Content-Type"] = content_type
        return hdrs

    def _request_raw(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        content_type: str | None = None,
        accept: str = "application/json",
        timeout_s: float | None = None,
    ) -> bytes:
        url = f"{self.creds.aidesk_origin}{path}"
        req = urllib.request.Request(
            url,
            data=body,
            headers=self._headers(content_type=content_type, accept=accept),
            method=method,
        )
        req.add_unredirected_header("Authorization", f"Bearer {self.creds.mcp_key}")
        try:
            with urllib.request.urlopen(req, timeout=timeout_s or self.timeout_s) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            raw = b""
            try:
                raw = exc.read()
            except Exception:
                pass
            code = f"http_{exc.code}"
            msg = exc.reason or f"HTTP {exc.code}"
            if raw:
                try:
                    parsed = json.loads(raw.decode("utf-8", errors="replace"))
                    if isinstance(parsed, dict):
                        code = str(parsed.get("error") or parsed.get("code") or code)
                        msg = str(parsed.get("message") or parsed.get("error") or msg)
                except ValueError:
                    msg = raw.decode("utf-8", errors="replace")[:300]
            raise RemoteError(exc.code, code, msg) from None

    def _request_json(
        self,
        method: str,
        path: str,
        payload: dict | None = None,
        timeout_s: float | None = None,
    ) -> dict:
        body = None
        ctype = None
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            ctype = "application/json; charset=utf-8"
        raw = self._request_raw(method, path, body=body, content_type=ctype, accept="application/json", timeout_s=timeout_s)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise RemoteError(502, "bad_response", "服务端返回的不是 JSON 对象")
        return data

    def poll(self, node_id: str, disk_free_bytes: int, wait_ms: int = 25000) -> dict | None:
        res = self._request_json(
            "POST",
            "/api/ai-desk/neco-drive/poll",
            {"nodeId": node_id, "diskFreeBytes": disk_free_bytes, "waitMs": wait_ms},
            timeout_s=max(self.timeout_s, (wait_ms / 1000.0) + 15.0),
        )
        job = res.get("job")
        return job if isinstance(job, dict) else None

    def download_job_chunk(self, job_id: str, index: int) -> bytes:
        q_job = urllib.parse.quote(job_id, safe="")
        return self._request_raw(
            "GET",
            f"/api/ai-desk/neco-drive/jobs/{q_job}/chunk/{index}",
            accept="application/octet-stream",
            timeout_s=120.0,
        )

    def upload_job_chunk(self, job_id: str, index: int, data: bytes, is_last: bool) -> dict:
        q_job = urllib.parse.quote(job_id, safe="")
        flag = "1" if is_last else "0"
        return self._request_json_or_raw_put(
            f"/api/ai-desk/neco-drive/jobs/{q_job}/chunk/{index}?isLast={flag}",
            data,
        )

    def _request_json_or_raw_put(self, path: str, data: bytes) -> dict:
        raw = self._request_raw(
            "PUT",
            path,
            body=data,
            content_type="application/octet-stream",
            accept="application/json",
            timeout_s=120.0,
        )
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else {"ok": True}

    def complete_job(self, job_id: str, payload: dict) -> dict:
        q_job = urllib.parse.quote(job_id, safe="")
        return self._request_json("POST", f"/api/ai-desk/neco-drive/jobs/{q_job}/complete", payload)

    def get_active_refs(self) -> dict:
        data = self._request_json("GET", "/api/ai-desk/neco-drive/active-refs")
        refs = data.get("sourceRefs")
        if data.get("ok") is not True or not isinstance(refs, list) or not all(isinstance(r, str) for r in refs):
            raise RemoteError(502, "bad_response", "无法确认活动引用，拒绝回收")
        return data

    def upload_cache_blob(self, file_path: str, file_name: str, mime_type: str, size: int) -> dict:
        """Uploads a file's chunks into Vault via /api/ai-desk/mcp-blobs/upload-{init,chunk}
        and returns `{ uploadId, blobId }` ready to pass to `import-register` as `cacheUpload`."""
        init_res = self._request_json(
            "POST",
            "/api/ai-desk/mcp-blobs/upload-init",
            {"fileName": file_name, "mimeType": mime_type, "size": size},
        )
        upload_id = str(init_res["uploadId"])
        blob_id = str(init_res["blobId"])
        chunk_plain = int(init_res.get("chunkPlainBytes") or CHUNK_PLAIN_BYTES)
        chunk_count = int(init_res.get("chunkCount") or compute_chunk_count(size, chunk_plain))
        q_up = urllib.parse.quote(upload_id, safe="")
        q_blob = urllib.parse.quote(blob_id, safe="")

        try:
            with open(file_path, "rb") as fh:
                for idx in range(chunk_count):
                    offset = idx * chunk_plain
                    read_len = 0 if size == 0 else min(chunk_plain, max(0, size - offset))
                    fh.seek(offset)
                    buf = fh.read(read_len)
                    if len(buf) != read_len:
                        raise IOError(f"读取文件提前结束：{file_path}")
                    is_last = "1" if idx == chunk_count - 1 else "0"
                    self._request_json_or_raw_put(
                        f"/api/ai-desk/mcp-blobs/upload-chunk/{q_up}/{idx}?blobId={q_blob}&isLast={is_last}",
                        buf,
                    )
        except Exception:
            try:
                self._request_json("POST", f"/api/ai-desk/mcp-blobs/upload-abort/{q_up}", {})
            except Exception:
                pass
            raise
        return {"uploadId": upload_id, "blobId": blob_id}

    def import_register(self, record: dict) -> dict:
        return self._request_json("POST", "/api/ai-desk/neco-drive/import-register", record)
