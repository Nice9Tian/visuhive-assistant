"""Content-addressed local blob storage under /var/lib/neco-drive/blobs/<aa>/<sha256>.

Security invariants:
- `sourceRef` MUST strictly match `^[0-9a-f]{2}/[0-9a-f]{64}$` where prefix == sha256[:2].
- Blobs are written atomically to a `.tmp-*` file inside the target shard directory,
  verified against expected `(size, sha256)`, `fsync`ed, `chmod 0640` (group-readable by
  the service group for read-only access), and `os.replace`d.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import os
import re
import secrets
import shutil
import stat
from typing import Iterable, Iterator

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SOURCE_REF_RE = re.compile(r"^([0-9a-f]{2})/([0-9a-f]{64})$")
DEFAULT_ROOT = "/var/lib/neco-drive"
IO_BUF_BYTES = 1024 * 1024


class StorageError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def source_ref_for_sha256(sha256: str) -> str:
    digest = str(sha256 or "").strip().lower()
    if not SHA256_RE.match(digest):
        raise StorageError("bad_sha256", f"非法的 SHA-256 摘要：{sha256!r}")
    return f"{digest[:2]}/{digest}"


def validate_source_ref(source_ref: str, expected_sha256: str | None = None) -> tuple[str, str]:
    ref = str(source_ref or "").strip()
    m = SOURCE_REF_RE.match(ref)
    if not m:
        raise StorageError("bad_source_ref", f"非法的 sourceRef 格式：{source_ref!r}")
    prefix, digest = m.group(1), m.group(2)
    if prefix != digest[:2]:
        raise StorageError("bad_source_ref", f"sourceRef 分片前缀与摘要不匹配：{source_ref!r}")
    if expected_sha256 is not None:
        exp = str(expected_sha256).strip().lower()
        if digest != exp:
            raise StorageError("sha256_mismatch", f"sourceRef ({digest}) 与期望 sha256 ({exp}) 不一致")
    return ref, digest


def compute_file_sha256(path: str) -> tuple[str, int]:
    h = hashlib.sha256()
    total = 0
    with open(path, "rb") as fh:
        while True:
            buf = fh.read(IO_BUF_BYTES)
            if not buf:
                break
            h.update(buf)
            total += len(buf)
    return h.hexdigest(), total


class BlobStore:
    def __init__(self, root_dir: str = DEFAULT_ROOT, file_mode: int = 0o640, dir_mode: int = 0o2750):
        self.root_dir = os.path.abspath(root_dir)
        self.blobs_dir = os.path.join(self.root_dir, "blobs")
        self.file_mode = file_mode
        self.dir_mode = dir_mode

    @contextlib.contextmanager
    def lock(self):
        # Serialize GC against import (including registration) and local writes.
        fd = os.open(self.root_dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def ensure_dirs(self) -> None:
        if os.path.islink(self.blobs_dir):
            raise StorageError("path_escape", "存储目录不能是符号链接")
        os.makedirs(self.blobs_dir, mode=0o750, exist_ok=True)
        with contextlib.suppress(OSError):
            os.chmod(self.blobs_dir, self.dir_mode)

    def blob_path(self, source_ref: str, expected_sha256: str | None = None) -> str:
        ref, _ = validate_source_ref(source_ref, expected_sha256=expected_sha256)
        prefix, digest = ref.split("/", 1)
        full = os.path.abspath(os.path.join(self.blobs_dir, prefix, digest))
        if os.path.islink(self.blobs_dir) or os.path.islink(os.path.dirname(full)):
            raise StorageError("path_escape", "目标路径越界")
        return full

    def has_valid_blob(self, source_ref: str, expected_size: int | None = None, verify_hash: bool = False) -> bool:
        try:
            ref, digest = validate_source_ref(source_ref)
            p = self.blob_path(ref)
            st = os.lstat(p)
        except (StorageError, OSError):
            return False
        if not stat.S_ISREG(st.st_mode):
            return False
        if expected_size is not None and st.st_size != expected_size:
            return False
        if verify_hash:
            actual_sha, actual_size = compute_file_sha256(p)
            if actual_sha != digest or (expected_size is not None and actual_size != expected_size):
                return False
        return True

    def write_from_chunks(
        self,
        chunks: Iterable[bytes],
        expected_sha256: str,
        expected_size: int,
        uid: int | None = None,
        gid: int | None = None,
    ) -> str:
        ref = source_ref_for_sha256(expected_sha256)
        exp_sha = expected_sha256.strip().lower()
        if expected_size < 0:
            raise StorageError("bad_size", f"非法的 expected_size：{expected_size}")

        # Fast deduplication if already present and verified
        if self.has_valid_blob(ref, expected_size=expected_size, verify_hash=True):
            return ref

        target = self.blob_path(ref, expected_sha256=exp_sha)
        shard_dir = os.path.dirname(target)
        os.makedirs(shard_dir, mode=0o750, exist_ok=True)
        if uid is not None and gid is not None:
            with contextlib.suppress(OSError):
                os.chown(shard_dir, uid, gid)
        with contextlib.suppress(OSError):
            os.chmod(shard_dir, self.dir_mode)

        tmp_path = os.path.join(shard_dir, f".{exp_sha}.tmp-{secrets.token_hex(6)}")
        hasher = hashlib.sha256()
        written = 0
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "wb") as fh:
                for chunk in chunks:
                    if chunk:
                        if written + len(chunk) > expected_size:
                            raise StorageError("size_mismatch", "写入字节数超过声明大小")
                        fh.write(chunk)
                        hasher.update(chunk)
                        written += len(chunk)
                fh.flush()
                os.fsync(fh.fileno())

            actual_sha = hasher.hexdigest()
            if written != expected_size:
                raise StorageError(
                    "size_mismatch",
                    f"写入字节数不一致：期望 {expected_size}，实际 {written}",
                )
            if actual_sha != exp_sha:
                raise StorageError(
                    "sha256_mismatch",
                    f"SHA-256 校验失败：期望 {exp_sha}，实际 {actual_sha}",
                )

            if uid is not None and gid is not None:
                os.chown(tmp_path, uid, gid)
            os.chmod(tmp_path, self.file_mode)
            os.replace(tmp_path, target)
            return ref
        except Exception:
            with contextlib.suppress(OSError):
                os.unlink(tmp_path)
            raise

    def import_local_file(
        self,
        src_path: str,
        uid: int | None = None,
        gid: int | None = None,
    ) -> tuple[str, str, int]:
        st = os.stat(src_path)
        if not stat.S_ISREG(st.st_mode):
            raise StorageError("not_a_file", f"不是普通文件：{src_path}")
        sha256, size = compute_file_sha256(src_path)

        def _reader() -> Iterator[bytes]:
            with open(src_path, "rb") as fh:
                while True:
                    buf = fh.read(IO_BUF_BYTES)
                    if not buf:
                        break
                    yield buf

        ref = self.write_from_chunks(_reader(), expected_sha256=sha256, expected_size=size, uid=uid, gid=gid)
        return ref, sha256, size

    def read_chunk(self, source_ref: str, chunk_index: int, chunk_plain_bytes: int, expected_size: int) -> bytes:
        if chunk_index < 0 or chunk_plain_bytes <= 0:
            raise StorageError("bad_chunk", f"非法分块参数 index={chunk_index}, chunk_size={chunk_plain_bytes}")
        p = self.blob_path(source_ref)
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode):
            raise StorageError("enoent", f"本地真相源文件不存在：{source_ref}")
        if st.st_size != expected_size:
            raise StorageError("size_mismatch", f"本地文件大小异常：期望 {expected_size}，实际 {st.st_size}")
        offset = chunk_index * chunk_plain_bytes
        read_len = 0 if expected_size == 0 else min(chunk_plain_bytes, max(0, expected_size - offset))
        with open(p, "rb") as fh:
            fh.seek(offset)
            data = fh.read(read_len)
        if len(data) != read_len:
            raise StorageError("short_read", f"读取本地分块不足：期望 {read_len}，实际 {len(data)}")
        return data

    def verify_full_blob(self, source_ref: str, expected_sha256: str, expected_size: int) -> None:
        p = self.blob_path(source_ref, expected_sha256=expected_sha256)
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode):
            raise StorageError("enoent", f"本地真相源文件不存在：{source_ref}")
        actual_sha, actual_size = compute_file_sha256(p)
        if actual_size != expected_size or actual_sha != expected_sha256.strip().lower():
            raise StorageError(
                "checksum_mismatch",
                f"本地真相源文件校验失败：期望 ({expected_size}, {expected_sha256})，实际 ({actual_size}, {actual_sha})",
            )

    def delete_blob(self, source_ref: str) -> bool:
        p = self.blob_path(source_ref)
        try:
            os.unlink(p)
            return True
        except FileNotFoundError:
            return False

    def list_all_refs(self) -> list[tuple[str, int, float]]:
        """Returns list of (source_ref, size_bytes, mtime_epoch) for all valid blobs."""
        results: list[tuple[str, int, float]] = []
        if not os.path.isdir(self.blobs_dir):
            return results
        for entry in sorted(os.listdir(self.blobs_dir)):
            if len(entry) != 2:
                continue
            shard_path = os.path.join(self.blobs_dir, entry)
            if not os.path.isdir(shard_path) or os.path.islink(shard_path):
                continue
            for fname in sorted(os.listdir(shard_path)):
                if fname.startswith("."):
                    continue
                candidate = f"{entry}/{fname}"
                if not SOURCE_REF_RE.fullmatch(candidate) or not fname.startswith(entry):
                    continue
                fpath = os.path.join(shard_path, fname)
                try:
                    st = os.lstat(fpath)
                except OSError:
                    continue
                if stat.S_ISREG(st.st_mode):
                    results.append((candidate, st.st_size, st.st_mtime))
        return results

    def disk_free_bytes(self) -> int:
        target = self.blobs_dir if os.path.isdir(self.blobs_dir) else os.path.dirname(self.root_dir) or "/"
        return shutil.disk_usage(target).free
