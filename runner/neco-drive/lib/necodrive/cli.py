"""CLI for neco-drive (`daemon`, `status`, `import-file`, `import-manifest`, `gc`)."""

from __future__ import annotations

import argparse
import grp
import json
import os
import pwd
import signal
import sys
import time

from .client import MAX_FILE_BYTES, NecoDriveApiClient, RemoteError, load_credentials
from .daemon import NecoDriveDaemon
from .storage import DEFAULT_ROOT, BlobStore

DEFAULT_CREDS_PATH = "/etc/neco-drive/credentials.json"
DEFAULT_AUTO_CACHE_MAX_BYTES = 32 * 1024 * 1024

EXT_MIME_MAP = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/msword",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xls": "application/vnd.ms-excel",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
    ".html": "text/html",
    ".htm": "text/html",
    ".xml": "application/xml",
    ".css": "text/css",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".ts": "text/typescript",
    ".py": "text/x-python",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".tar": "application/x-tar",
    ".7z": "application/x-7z-compressed",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
}


def infer_mime_type(file_path: str) -> str:
    ext = os.path.splitext(file_path)[1].lower()
    return EXT_MIME_MAP.get(ext, "application/octet-stream")


def resolve_service_ids(user_name: str = "neco-drive", group_name: str = "neco-drive") -> tuple[int | None, int | None]:
    if os.geteuid() != 0:
        return None, None
    try:
        uid = pwd.getpwnam(user_name).pw_uid
        gid = grp.getgrnam(group_name).gr_gid
        return uid, gid
    except KeyError:
        return None, None


def import_single_item(
    store: BlobStore,
    api: NecoDriveApiClient,
    item: dict,
    auto_cache_max_bytes: int = DEFAULT_AUTO_CACHE_MAX_BYTES,
    uid: int | None = None,
    gid: int | None = None,
) -> dict:
    src_path = os.path.abspath(str(item["path"]))
    file_name = str(item.get("fileName") or os.path.basename(src_path)).strip()
    title = str(item.get("title") or file_name).strip()
    mime_type = str(item.get("mimeType") or infer_mime_type(file_name)).strip()
    group = str(item.get("group") or "").strip()
    summary = str(item.get("summary") or "").strip()
    protected = bool(item.get("protected", True))
    access = "secret" if str(item.get("access") or "normal").strip() == "secret" else "normal"
    should_cache = bool(item.get("cache", True))

    source_ref, sha256, size = store.import_local_file(src_path, uid=uid, gid=gid)

    cache_upload = None
    if should_cache and 0 <= size <= min(auto_cache_max_bytes, MAX_FILE_BYTES):
        try:
            cache_upload = api.upload_cache_blob(
                file_path=store.blob_path(source_ref),
                file_name=file_name,
                mime_type=mime_type,
                size=size,
            )
        except RemoteError as exc:
            # If Vault cache quota is full, fall back cleanly to uncached registration
            if exc.status not in (413, 507):
                raise

    payload: dict = {
        "fileName": file_name,
        "title": title,
        "mimeType": mime_type,
        "size": size,
        "sha256": sha256,
        "sourceRef": source_ref,
        "protected": protected,
        "access": access,
    }
    if group:
        payload["group"] = group
    if summary:
        payload["summary"] = summary
    if cache_upload:
        payload["cacheUpload"] = cache_upload

    res = api.import_register(payload)
    return {
        "ok": True,
        "path": src_path,
        "sourceRef": source_ref,
        "sha256": sha256,
        "size": size,
        "cached": cache_upload is not None,
        "deduplicated": bool(res.get("deduplicated")),
        "fileId": (res.get("file") or {}).get("id"),
        "title": title,
        "group": group,
    }


def cmd_daemon(args: argparse.Namespace) -> int:
    creds = load_credentials(args.credentials)
    store = BlobStore(args.root)
    api = NecoDriveApiClient(creds)
    daemon = NecoDriveDaemon(store=store, api=api, poll_wait_ms=args.poll_wait_ms)

    def _on_sig(_signum, _frame):
        daemon.stop()

    signal.signal(signal.SIGTERM, _on_sig)
    signal.signal(signal.SIGINT, _on_sig)
    daemon.run_forever()
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    store = BlobStore(args.root)
    refs = store.list_all_refs()
    total_bytes = sum(sz for _, sz, _ in refs)
    info: dict = {
        "root": store.root_dir,
        "localBlobCount": len(refs),
        "localTotalBytes": total_bytes,
        "diskFreeBytes": store.disk_free_bytes(),
    }
    if os.path.isfile(args.credentials):
        try:
            creds = load_credentials(args.credentials)
            api = NecoDriveApiClient(creds, timeout_s=15.0)
            remote = api.get_active_refs()
            active = set(remote.get("sourceRefs") or [])
            info["upstream"] = {
                "ok": True,
                "origin": creds.aidesk_origin,
                "activeRefCount": len(active),
                "manifestVersion": remote.get("manifestVersion"),
                "unreferencedLocalCount": sum(1 for r, _, _ in refs if r not in active),
            }
        except Exception as exc:
            info["upstream"] = {"ok": False, "error": str(exc)}
    else:
        info["upstream"] = {"ok": False, "error": f"凭据文件不存在：{args.credentials}"}

    sys.stdout.write(json.dumps(info, ensure_ascii=False, indent=2) + "\n")
    return 0


def cmd_import_file(args: argparse.Namespace) -> int:
    creds = load_credentials(args.credentials)
    store = BlobStore(args.root)
    api = NecoDriveApiClient(creds, timeout_s=180.0)
    uid, gid = resolve_service_ids()

    out = import_single_item(
        store=store,
        api=api,
        item={
            "path": args.path,
            "title": args.title,
            "fileName": args.file_name,
            "group": args.group,
            "summary": args.summary,
            "protected": not args.unprotected,
            "access": "secret" if args.secret else "normal",
            "cache": not args.no_cache,
        },
        auto_cache_max_bytes=args.auto_cache_max_bytes,
        uid=uid,
        gid=gid,
    )
    sys.stdout.write(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
    return 0


def cmd_import_manifest(args: argparse.Namespace) -> int:
    with open(args.manifest, encoding="utf-8") as fh:
        spec = json.load(fh)
    items = spec.get("items") if isinstance(spec, dict) else spec
    if not isinstance(items, list):
        raise ValueError("manifest JSON 必须是数组或包含 items 数组的对象")

    creds = load_credentials(args.credentials)
    store = BlobStore(args.root)
    api = NecoDriveApiClient(creds, timeout_s=180.0)
    uid, gid = resolve_service_ids()

    results = []
    cached_bytes_acc = 0
    max_total_cache = int(args.max_batch_cache_bytes)

    for idx, item in enumerate(items, 1):
        if not isinstance(item, dict) or not item.get("path"):
            raise ValueError(f"第 {idx} 项缺少 path")
        st_size = os.stat(str(item["path"])).st_size
        allow_cache = bool(item.get("cache", True)) and (cached_bytes_acc + st_size <= max_total_cache)
        entry = {**item, "cache": allow_cache}
        res = import_single_item(
            store=store,
            api=api,
            item=entry,
            auto_cache_max_bytes=args.auto_cache_max_bytes,
            uid=uid,
            gid=gid,
        )
        if res["cached"]:
            cached_bytes_acc += res["size"]
        results.append(res)
        sys.stderr.write(
            f"[{idx}/{len(items)}] {res['group'] or '-'} / {res['title']} "
            f"({res['size']} B, cached={res['cached']}, id={res['fileId']})\n"
        )

    summary = {
        "ok": True,
        "total": len(results),
        "totalBytes": sum(r["size"] for r in results),
        "cachedCount": sum(1 for r in results if r["cached"]),
        "cachedBytes": sum(r["size"] for r in results if r["cached"]),
        "deduplicatedCount": sum(1 for r in results if r["deduplicated"]),
        "items": results,
    }
    sys.stdout.write(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    return 0


def cmd_gc(args: argparse.Namespace) -> int:
    creds = load_credentials(args.credentials)
    store = BlobStore(args.root)
    api = NecoDriveApiClient(creds, timeout_s=30.0)
    remote = api.get_active_refs()
    active = set(remote.get("sourceRefs") or [])
    now_ts = time.time()
    deleted = []
    kept = 0
    for ref, sz, mtime in store.list_all_refs():
        if ref in active:
            kept += 1
            continue
        if (now_ts - mtime) < args.grace_seconds:
            kept += 1
            continue
        if not args.dry_run:
            store.delete_blob(ref)
        deleted.append({"sourceRef": ref, "size": sz})

    sys.stdout.write(
        json.dumps(
            {"ok": True, "dryRun": args.dry_run, "kept": kept, "deletedCount": len(deleted), "deleted": deleted},
            ensure_ascii=False,
            indent=2,
        )
        + "\n"
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="neco-drive", description="本地源云盘存储守护服务与迁移工具")
    p.add_argument(
        "--root",
        default=os.environ.get("NECO_DRIVE_ROOT", DEFAULT_ROOT),
        help="本地真相源存储根目录（默认 /var/lib/neco-drive）",
    )
    p.add_argument(
        "--credentials",
        default=os.environ.get("NECO_DRIVE_CREDENTIALS_FILE", DEFAULT_CREDS_PATH),
        help="内部 MCP 密钥凭据文件路径",
    )
    sub = p.add_subparsers(dest="cmd", required=True)

    d = sub.add_parser("daemon", help="运行长轮询同步守护进程")
    d.add_argument("--poll-wait-ms", type=int, default=25000)
    d.set_defaults(func=cmd_daemon)

    s = sub.add_parser("status", help="查看本地存储统计与云端对账状态")
    s.set_defaults(func=cmd_status)

    imf = sub.add_parser("import-file", help="导入单个本地文件到 本地源云盘")
    imf.add_argument("path")
    imf.add_argument("--title", default="")
    imf.add_argument("--file-name", default="")
    imf.add_argument("--group", default="")
    imf.add_argument("--summary", default="")
    imf.add_argument("--secret", action="store_true", help="标记 access=secret")
    imf.add_argument("--unprotected", action="store_true", help="不开启 protected 防改锁（默认开启）")
    imf.add_argument("--no-cache", action="store_true", help="跳过预热上传 VisuHive 加密缓存")
    imf.add_argument("--auto-cache-max-bytes", type=int, default=DEFAULT_AUTO_CACHE_MAX_BYTES)
    imf.set_defaults(func=cmd_import_file)

    imm = sub.add_parser("import-manifest", help="按 JSON 清单批量导入本地文件到 本地源云盘")
    imm.add_argument("manifest")
    imm.add_argument("--auto-cache-max-bytes", type=int, default=DEFAULT_AUTO_CACHE_MAX_BYTES)
    imm.add_argument("--max-batch-cache-bytes", type=int, default=512 * 1024 * 1024)
    imm.set_defaults(func=cmd_import_manifest)

    g = sub.add_parser("gc", help="对比云端 files.json 回收无引用的本地孤儿块")
    g.add_argument("--grace-seconds", type=int, default=3600)
    g.add_argument("--dry-run", action="store_true")
    g.set_defaults(func=cmd_gc)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.cmd in {"gc", "import-file", "import-manifest"}:
        store = BlobStore(args.root)
        store.ensure_dirs()
        with store.lock():
            return args.func(args)
    return args.func(args)
