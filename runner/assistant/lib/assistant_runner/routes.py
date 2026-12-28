"""Canonical CLI route definitions and cache TTL characteristics."""

from dataclasses import dataclass, replace
import json
import os


SUPPORTED_CLIS = {"opencode", "agy", "claude", "codex"}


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

    def to_public_dict(self, available: bool = True) -> dict:
        return {
            "id": self.id,
            "cli": self.cli,
            "model": self.model,
            "label": self.label,
            "provider": self.provider,
            "cacheTtlSec": self.cache_ttl_sec,
            "default": self.default,
            "verified": self.verified,
            "available": available,
        }


BUILTIN_ROUTES: tuple[RouteSpec, ...] = (
    RouteSpec(
        id="opencode:deepseek/deepseek-flash",
        cli="opencode",
        model="deepseek/deepseek-flash",
        label="DeepSeek V4 Flash (OpenCode)",
        provider="OpenCode",
        cache_ttl_sec=12 * 3600,
        default=True,
        verified=True,
    ),
    RouteSpec(
        id="opencode:deepseek/deepseek-v4-pro",
        cli="opencode",
        model="deepseek/deepseek-v4-pro",
        label="DeepSeek V4 Pro (OpenCode)",
        provider="OpenCode",
        cache_ttl_sec=12 * 3600,
        default=False,
        verified=True,
    ),
    RouteSpec(
        id="agy:gemini-4-neon-medium",
        cli="agy",
        model="gemini-4-neon-medium",
        label="Gemini Neon (agy CLI)",
        provider="Antigravity",
        cache_ttl_sec=60 * 60,
        default=False,
        verified=True,
    ),
    RouteSpec(
        id="agy:gemini-4-neon-high",
        cli="agy",
        model="gemini-4-neon-high",
        label="Gemini Neon High (agy CLI)",
        provider="Antigravity",
        cache_ttl_sec=60 * 60,
        default=False,
        verified=True,
    ),
    RouteSpec(
        id="agy:gemini-4-carbon-medium",
        cli="agy",
        model="gemini-4-carbon-medium",
        label="Gemini Carbon (agy CLI)",
        provider="Antigravity",
        cache_ttl_sec=60 * 60,
        default=False,
        verified=True,
    ),
    RouteSpec(
        id="agy:gemini-4-carbon-high",
        cli="agy",
        model="gemini-4-carbon-high",
        label="Gemini Carbon High (agy CLI)",
        provider="Antigravity",
        cache_ttl_sec=60 * 60,
        default=False,
        verified=True,
    ),
    RouteSpec(
        id="agy:gemini-helium-medium",
        cli="agy",
        model="gemini-helium-medium",
        label="Gemini Helium (agy CLI)",
        provider="Antigravity",
        cache_ttl_sec=60 * 60,
        default=False,
        verified=True,
    ),
    RouteSpec(
        id="claude:sonnet",
        cli="claude",
        model="sonnet",
        label="Claude Sonnet (Claude Code)",
        provider="Claude Code",
        cache_ttl_sec=270,
        default=False,
        verified=False,
    ),
    RouteSpec(
        id="claude:opus",
        cli="claude",
        model="opus",
        label="Claude Opus (Claude Code)",
        provider="Claude Code",
        cache_ttl_sec=270,
        default=False,
        verified=False,
    ),
    RouteSpec(
        id="codex:default",
        cli="codex",
        model="",
        label="Codex (OpenAI Codex CLI)",
        provider="Codex",
        cache_ttl_sec=1500,
        default=False,
        verified=False,
    ),
)

def load_routes() -> tuple[tuple[RouteSpec, ...], str]:
    routes = BUILTIN_ROUTES
    path = os.environ.get("ASSISTANT_ROUTES_FILE")
    if path:
        with open(path, encoding="utf-8") as fh:
            rows = json.load(fh)
        if not isinstance(rows, list) or not rows:
            raise ValueError("ASSISTANT_ROUTES_FILE 必须为非空 JSON 数组")
        parsed = []
        seen = set()
        for row in rows:
            if (not isinstance(row, dict)
                    or not all(isinstance(row.get(k), str) and row[k].strip() for k in ("id", "cli", "label", "provider"))
                    or len(row["id"]) > 160 or row["cli"] not in SUPPORTED_CLIS or row["id"] in seen or row["id"] != row["id"].strip()
                    or not isinstance(row.get("model"), str)
                    or type(row.get("cacheTtlSec")) is not int or row["cacheTtlSec"] < 0
                    or not all(isinstance(row.get(k), bool) for k in ("default", "verified"))):
                raise ValueError(f"无效或重复的路由（第 {len(parsed) + 1} 项）")
            seen.add(row["id"])
            parsed.append(RouteSpec(row["id"], row["cli"], row["model"], row["label"], row["provider"],
                                    row["cacheTtlSec"], row["default"], row["verified"]))
        routes = tuple(parsed)
    default = os.environ.get("ASSISTANT_DEFAULT_ROUTE")
    if not any(r.id == default for r in routes):
        default = next((r.id for r in routes if r.default), routes[0].id)
    return tuple(replace(r, default=r.id == default) for r in routes), default


ROUTE_SPECS, DEFAULT_ROUTE_ID = load_routes()
ROUTES_BY_ID: dict[str, RouteSpec] = {r.id: r for r in ROUTE_SPECS}


def resolve_route(route_id: str | None) -> RouteSpec:
    rid = (route_id or "").strip()
    if rid in ROUTES_BY_ID:
        return ROUTES_BY_ID[rid]
    return ROUTES_BY_ID[DEFAULT_ROUTE_ID]
