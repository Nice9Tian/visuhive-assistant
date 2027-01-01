"""Runner-owned CLI catalog. Only route IDs cross the client selection boundary."""

from dataclasses import dataclass, replace
import json
import os
import re


SUPPORTED_CLIS = {"opencode", "agy", "claude", "codex"}
STANDARD = ("low", "medium", "high", "xhigh", "max")
ULTRA = (*STANDARD, "ultra")
FLASH = "opencode:deepseek/deepseek-flash#high"
# Resolve old selections/jobs, never rewrite old messages or reuse an implicit-effort session.
LEGACY_IDS = {
    "opencode:deepseek/deepseek-flash": FLASH,
    "claude:sonnet": "claude:sonnet#high",
    "claude:opus": "claude:opus#high",
    "codex:default": "codex:gpt-6.3-astra#high",
}


@dataclass(frozen=True)
class RouteSpec:
    id: str
    cli: str
    model: str
    label: str
    provider: str
    cache_ttl_sec: int
    default: bool = False
    verified: bool = True
    effort: str = ""
    unavailable_reason: str = ""
    # Local provider aliases are not part of the public model name or route ID.
    opencode_provider: str = ""

    def to_public_dict(self, available: bool = True) -> dict:
        reason = self.unavailable_reason or ("" if available else "CLI 未安装或不可执行")
        return {
            "id": self.id,
            "cli": self.cli,
            "model": self.model,
            "label": self.label,
            "provider": self.provider,
            "cacheTtlSec": self.cache_ttl_sec,
            "default": self.default,
            "verified": self.verified,
            "available": not reason,
            **({"unavailableReason": reason} if reason else {}),
            **({"effort": self.effort} if self.effort else {}),
        }


def _builtin_routes():
    # agy encodes effort in --model itself; preserve its existing session IDs.
    families = (
        ("opencode", "deepseek/deepseek-flash", "DeepSeek V4 Flash", ("none", "low", "high", "max")),
        ("opencode", "openai/gpt-6.3-astra", "GPT-6.3 Astra", STANDARD),
        ("opencode", "openai/gpt-6.3-astra-fast", "GPT-6.3 Astra Fast", STANDARD),
        ("agy", "gemini-4-neon", "Gemini 4 Neon", STANDARD[:4]),
        ("agy", "gemini-4-carbon", "Gemini 4 Carbon", STANDARD[:3]),
        ("agy", "gemini-helium", "Gemini Helium", STANDARD[:4]),
        ("agy", "claude-sonnet-5-5", "Claude Sonnet 5.5", STANDARD[:3]),
        ("agy", "claude-opus-5-5", "Claude Opus 5.5", STANDARD[:3]),
        ("claude", "sonnet", "Claude Sonnet", STANDARD),
        ("claude", "opus", "Claude Opus", STANDARD),
        ("codex", "gpt-6.3-astra", "GPT-6.3 Astra", (*ULTRA, "persistent")),
        ("codex", "gpt-6.2-sol", "GPT-6.2 Sol", ULTRA),
        ("codex", "gpt-6.1-terra", "GPT-6.1 Terra", ULTRA),
        ("codex", "gpt-6-luna", "GPT-6 Luna", STANDARD),
    )
    providers = {"opencode": "OpenCode", "agy": "Antigravity", "claude": "Claude Code", "codex": "Codex"}
    ttl = {"opencode": 1500, "agy": 3600, "claude": 270, "codex": 1500}
    for cli, base, name, efforts in families:
        for effort in efforts:
            model = f"{base}-{effort}" if cli == "agy" else base
            rid = f"agy:{model}" if cli == "agy" else f"{cli}:{model}#{effort}"
            provider = providers[cli]
            display_cli = "agy CLI" if cli == "agy" else provider
            deepseek = base.startswith("deepseek/")
            yield RouteSpec(rid, cli, model, f"{name} · {effort} ({display_cli})", provider,
                            43200 if deepseek else ttl[cli], default=rid == FLASH,
                            verified=deepseek or cli == "agy", effort=effort)


BUILTIN_ROUTES = tuple(_builtin_routes())


def _custom_routes(path):
    with open(path, encoding="utf-8") as fh:
        rows = json.load(fh)
    if not isinstance(rows, list) or not rows:
        raise ValueError("ASSISTANT_ROUTES_FILE 必须为非空 JSON 数组")
    seen = set()
    for index, row in enumerate(rows, 1):
        if (not isinstance(row, dict)
                or not all(isinstance(row.get(k), str) and row[k].strip() for k in ("id", "cli", "label", "provider"))
                or len(row["id"]) > 160 or row["cli"] not in SUPPORTED_CLIS or row["id"] in seen or row["id"] != row["id"].strip()
                or not isinstance(row.get("model"), str)
                or type(row.get("cacheTtlSec")) is not int or row["cacheTtlSec"] < 0
                or not all(isinstance(row.get(k), bool) for k in ("default", "verified"))):
            raise ValueError(f"无效或重复的路由（第 {index} 项）")
        seen.add(row["id"])
        yield RouteSpec(row["id"], row["cli"], row["model"], row["label"], row["provider"],
                        row["cacheTtlSec"], row["default"], row["verified"])


def load_routes() -> tuple[tuple[RouteSpec, ...], str]:
    path = os.environ.get("ASSISTANT_ROUTES_FILE")
    provider = os.environ.get("ASSISTANT_OPENCODE_OPENAI_PROVIDER", "openai")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", provider):
        raise ValueError("ASSISTANT_OPENCODE_OPENAI_PROVIDER 必须是 provider 标识符")
    disabled = {s.strip() for s in os.environ.get("ASSISTANT_DISABLED_ROUTES", "").split(",")}
    routes = []
    for route in _custom_routes(path) if path else BUILTIN_ROUTES:
        cli = route.cli
        text = re.sub('[^a-z0-9]', '', f'{route.id} {route.model} {route.label}'.lower())
        if ((cli == 'opencode' and 'deepseekv4pro' in text) or (cli == 'codex' and '62astra' in text)
                or (cli == 'agy' and 'hydrogen' in text)):
            continue
        reason = ""
        if cli == "opencode" and route.model.startswith("openai/"):
            route = replace(route, opencode_provider=provider)
        if route.id in disabled:
            reason = "运行器已禁用"
        elif cli == "claude" and os.environ.get("ASSISTANT_CLAUDE_ENABLED") == "0":
            reason = "Claude Code 未授权或已禁用"
        elif cli == "codex" or (cli == "opencode" and (route.opencode_provider or "gpt" in text)):
            if os.environ.get(f"ASSISTANT_{cli.upper()}_GPT_ENABLED") != "1":
                reason = "OpenAI 未授权"
        routes.append(replace(route, unavailable_reason=reason))
    if not routes:
        raise ValueError("没有受支持的路由")
    default = os.environ.get("ASSISTANT_DEFAULT_ROUTE")
    if not path:
        default = LEGACY_IDS.get(default, default)
    enabled = [r for r in routes if not r.unavailable_reason] or routes
    if not any(r.id == default for r in enabled):
        default = next((r.id for r in enabled if r.default), enabled[0].id)
    return tuple(replace(r, default=r.id == default) for r in routes), default


ROUTE_SPECS, DEFAULT_ROUTE_ID = load_routes()
ROUTES_BY_ID: dict[str, RouteSpec] = {r.id: r for r in ROUTE_SPECS}


def resolve_route(route_id: str | None) -> RouteSpec:
    rid = (route_id or "").strip()
    if rid not in ROUTES_BY_ID:
        rid = LEGACY_IDS.get(rid, rid)
    return ROUTES_BY_ID.get(rid, ROUTES_BY_ID[DEFAULT_ROUTE_ID])
