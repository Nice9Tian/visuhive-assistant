"""AI 配置和 API 路线：配置（走哪条路线、地址、模型、Key）、三种协议的流式调用、带工具的对话循环。

路线（route）：
  api     直接调接口（参考 PromptCut 的「自定义 API」），工具调用循环就是「模型要调工具 → 执行 → 把结果交回去再问」，
          最多 MAX_ROUNDS 轮
  claude  Claude Code CLI、codex  Codex CLI、agy  Antigravity CLI：见 cli_runner.py，用 CLI 自己登录的账号

配置存 %APPDATA%\\WinAuto\\ai.json：
  route        "api" / "claude" / "codex" / "agy"
  claudeModel  Claude CLI 的模型（opus|sonnet 之类，多个用 | 分开；空 = CLI 默认）
  codexModel   Codex CLI 的模型（同上）
  agyModel     Antigravity CLI 的模型（agy models 列出来的名字，如 gemini-3.8-flash-low；同上）
  vendor    "openai"（OpenAI 兼容）/ "anthropic" / "gemini"
  baseUrl    接口地址，如 https://api.openai.com/v1
  model      模型，多个用 | 分开（对话框里可以切，不选用第一个）
  maxTokens  单次回复最多多少 token
Key 用 Windows DPAPI 加密后存 keys\\api.key（只有本机本用户能解开），ai.json 里不存。
还没配置过时，沿用老的 key.txt（OpenAI 兼容地址 + api_key）和 Prompt_config.ini 的 defaultModel。
界面命令 ai_config_get / ai_config_set / ai_config_clear_key / ai_models_fetch / ai_cli_status 由 main.py 转给这里。

消息在内部统一用 Anthropic 的块格式保存，发请求时再换成各家的格式：
  {"role": "user" | "assistant", "content": [
      {"type": "text", "text": ...},                  （附件转来的文字块多一个 "attachment": 文件名）
      {"type": "image", "media_type": ..., "data": base64, "name": 文件名},
      {"type": "tool_use", "id": ..., "name": ..., "input": {...}},
      {"type": "tool_result", "tool_use_id": ..., "content": "文字", "is_error": bool}]}
"""
from __future__ import annotations

import configparser
import json
import re
import threading
import uuid

from paths import user_data_dir, user_file
from registry import UserError

VENDORS = ("openai", "anthropic", "gemini")
ROUTES = ("api", "claude", "codex", "agy")
DEFAULTS = {"route": "api", "vendor": "openai", "baseUrl": "", "model": "", "maxTokens": 4096, "claudeModel": "", "codexModel": "", "agyModel": ""}
MAX_ROUNDS = 24
TIMEOUT = 120
_lock = threading.RLock()


class AiError(Exception):
    """接口报错、没配置、回复格式不对。消息直接给用户看。"""


# ---------------------------------------------------------------- 配置

def _config_file():
    return user_data_dir() / "ai.json"


def _key_file():
    return user_file("keys", "api.key")


def _legacy():
    """老的 key.txt + Prompt_config.ini：还没用对话框配置过时的兜底。"""
    values = {}
    try:
        for line in (user_data_dir() / "key.txt").read_text(encoding="utf-8").splitlines():
            name, sep, value = line.partition("=")
            if sep:
                values[name.strip()] = value.strip().strip("\"'")
    except OSError:
        pass
    model = ""
    prompt = configparser.ConfigParser(interpolation=None)
    try:
        prompt.read(user_data_dir() / "Prompt_config.ini", encoding="utf-8")
        model = prompt.get("General", "defaultModel", fallback="")
    except configparser.Error:
        pass
    return values.get("base_url", ""), values.get("api_key", ""), model


def _read_key() -> str:
    try:
        data = _key_file().read_bytes()
    except OSError:
        return ""
    try:
        import win32crypt
        return win32crypt.CryptUnprotectData(data, None, None, None, 0)[1].decode("utf-8")
    except Exception as e:
        print(f"[ai] 解密 API Key 失败: {e}")
        return ""


def _write_key(key: str):
    import win32crypt
    data = win32crypt.CryptProtectData(key.encode("utf-8"), "WinAuto API Key", None, None, None, 0)
    _key_file().write_bytes(data)


def load() -> dict:
    """生效的配置（含明文 key，只在后台用）。source: "ai.json" / "key.txt" / ""。"""
    with _lock:
        try:
            saved = json.loads(_config_file().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            saved = None
        if saved is not None:
            config = {**DEFAULTS, **{k: v for k, v in saved.items() if k in DEFAULTS}}
            config["apiKey"] = _read_key()
            config["source"] = "ai.json"
            return config
        base_url, key, model = _legacy()
        return {**DEFAULTS, "baseUrl": base_url, "model": model, "apiKey": key, "source": "key.txt" if key else ""}


def models_of(config, route=None) -> list[str]:
    """某条路线（默认当前路线）可选的模型。"""
    route = route or config.get("route", "api")
    field = {"api": "model", "claude": "claudeModel", "codex": "codexModel", "agy": "agyModel"}.get(route, "model")
    return [m.strip() for m in str(config.get(field, "")).split("|") if m.strip()]


def pick_model(config, model=None) -> str:
    models = models_of(config, "api")
    if model and model in models:
        return model
    if models:
        return models[0]
    raise AiError("还没设置模型，请点「配置」填写")


def public(config=None) -> dict:
    config = config or load()
    key = config.get("apiKey", "")
    return {
        "route": config["route"], "vendor": config["vendor"], "baseUrl": config["baseUrl"], "model": config["model"],
        "claudeModel": config["claudeModel"], "codexModel": config["codexModel"], "agyModel": config["agyModel"],
        "models": models_of(config), "maxTokens": config["maxTokens"], "source": config["source"],
        "apiKey": {"set": bool(key), "last4": key[-4:] if len(key) >= 4 else ""},
    }


def _clean(vendor, base_url, model, max_tokens):
    vendor = str(vendor or "openai")
    if vendor not in VENDORS:
        raise UserError("厂商只能是 OpenAI 兼容、Anthropic 或 Gemini")
    base_url = str(base_url or "").strip().rstrip("/")
    if base_url and not re.match(r"^https?://", base_url):
        raise UserError("API 地址要以 http:// 或 https:// 开头")
    model = "|".join(m.strip() for m in str(model or "").split("|") if m.strip())
    try:
        max_tokens = int(max_tokens)
    except (TypeError, ValueError):
        raise UserError("最大输出要填数字")
    if not 1 <= max_tokens <= 1_000_000:
        raise UserError("最大输出要在 1 到 1000000 之间")
    return vendor, base_url, model, max_tokens


def ai_config_get():
    return public()


def ai_config_set(vendor="openai", baseUrl="", model="", maxTokens=4096, apiKey=None, route="api", claudeModel="", codexModel="", agyModel=""):
    """保存配置。apiKey 为 None 或空字符串时保留原来的 Key（第一次保存时沿用 key.txt 里的）。"""
    vendor, base_url, model, max_tokens = _clean(vendor, baseUrl, model, maxTokens)
    if route not in ROUTES:
        raise UserError("路线只能是 API、Claude CLI、Codex CLI 或 Antigravity CLI")
    split = lambda value: "|".join(m.strip() for m in str(value or "").split("|") if m.strip())
    with _lock:
        previous = load()
        key = str(apiKey).strip() if apiKey else ""
        if key:
            _write_key(key)
        elif previous["source"] == "key.txt" and previous["apiKey"] and not _key_file().exists():
            _write_key(previous["apiKey"])
        data = {"route": route, "vendor": vendor, "baseUrl": base_url, "model": model, "maxTokens": max_tokens,
                "claudeModel": split(claudeModel), "codexModel": split(codexModel), "agyModel": split(agyModel)}
        tmp = _config_file().with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(_config_file())
        return public()


def ai_cli_status(route="claude"):
    import cli_runner
    if route not in cli_runner.RUNNERS:
        raise UserError("只能检查 claude、codex 或 agy")
    return cli_runner.status(route)


def ai_cli_models(route="agy"):
    """从 CLI 读模型清单（只有 agy 有 models 命令）。"""
    import cli_runner
    if route != "agy":
        raise UserError("只有 Antigravity CLI 能列出模型")
    try:
        models = cli_runner.agy_models()
    except cli_runner.CliError as e:
        raise UserError(str(e))
    if not models:
        raise UserError("agy 没有列出模型，可能还没登录（在命令行运行 agy 登录一次）")
    return models


def ai_config_clear_key():
    with _lock:
        try:
            _key_file().unlink()
        except FileNotFoundError:
            pass
        return public()


def ai_models_fetch(vendor="openai", baseUrl="", apiKey=""):
    """从接口读模型列表（用对话框里正在填的地址；Key 没填就用已保存的）。"""
    vendor, base_url, _, _ = _clean(vendor, baseUrl, "", 1)
    if not base_url:
        raise UserError("先填 API 地址")
    key = str(apiKey or "").strip() or load()["apiKey"]
    if not key:
        raise UserError("先填 API Key")
    import httpx
    if vendor == "gemini":
        url, headers = f"{_root(base_url, 'v1beta')}/models", {"x-goog-api-key": key}
    else:
        url = f"{_root(base_url, 'v1')}/models"
        headers = {"Authorization": f"Bearer {key}"}
        if vendor == "anthropic":
            headers.update({"x-api-key": key, "anthropic-version": "2023-06-01"})
    try:
        res = httpx.get(url, headers=headers, timeout=20)
    except httpx.HTTPError as e:
        raise UserError(f"连不上接口：{e}")
    if res.status_code in (401, 403):
        raise UserError(f"接口拒绝了这个 Key（HTTP {res.status_code}）")
    if res.status_code >= 400:
        raise UserError(f"读取失败（HTTP {res.status_code}）：{res.text[:200]}")
    try:
        body = res.json()
    except ValueError:
        raise UserError("接口返回的不是 JSON")
    items = body if isinstance(body, list) else body.get("data") or body.get("models") or []
    names = []
    for item in items:
        name = item.get("id") or item.get("name") if isinstance(item, dict) else str(item)
        if name:
            names.append(str(name).removeprefix("models/"))
    if not names:
        raise UserError("接口没有返回模型")
    return sorted(set(names))


def _root(base_url, version):
    """地址已经以 /v1（或 /v1beta）结尾就直接用，否则补上。"""
    base = base_url.rstrip("/")
    return base if re.search(r"/v\d+(beta\d*)?$", base) else f"{base}/{version}"


# ---------------------------------------------------------------- 流式调用

def _sse(response):
    """逐条产出 SSE 的 data（已解析的 JSON）。"""
    for line in response.iter_lines():
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if not data or data == "[DONE]":
            continue
        try:
            yield json.loads(data)
        except ValueError:
            continue


def _check(response, vendor):
    if response.status_code < 400:
        return
    body = response.read().decode("utf-8", "replace")
    try:
        parsed = json.loads(body)
        err = parsed.get("error", parsed)
        message = err.get("message") if isinstance(err, dict) else str(err)
    except ValueError:
        message = body
    raise AiError(f"{vendor} HTTP {response.status_code}：{str(message)[:300]}")


def _stream_openai(config, model, messages, system, tools, stop):
    import httpx
    out = [{"role": "system", "content": system}] if system else []
    for m in messages:
        if m["role"] == "user":
            texts = [b["text"] for b in m["content"] if b["type"] == "text"]
            images = [b for b in m["content"] if b["type"] == "image"]
            for b in m["content"]:
                if b["type"] == "tool_result":
                    out.append({"role": "tool", "tool_call_id": b["tool_use_id"], "content": b["content"]})
            if images:
                parts = [{"type": "text", "text": "\n\n".join(texts)}] if texts else []
                parts += [{"type": "image_url", "image_url": {"url": f"data:{b['media_type']};base64,{b['data']}"}} for b in images]
                out.append({"role": "user", "content": parts})
            elif texts:
                out.append({"role": "user", "content": "\n\n".join(texts)})
        else:
            text = "".join(b["text"] for b in m["content"] if b["type"] == "text")
            calls = [{"id": b["id"], "type": "function",
                      "function": {"name": b["name"], "arguments": json.dumps(b["input"], ensure_ascii=False)}}
                     for b in m["content"] if b["type"] == "tool_use"]
            msg = {"role": "assistant", "content": text or None}
            if calls:
                msg["tool_calls"] = calls
            out.append(msg)
    body = {"model": model, "messages": out, "stream": True, "max_tokens": config["maxTokens"]}
    if tools:
        body["tools"] = [{"type": "function", "function": {"name": t["name"], "description": t["description"],
                                                            "parameters": t["inputSchema"]}} for t in tools]
    url = f"{_root(config['baseUrl'], 'v1')}/chat/completions"
    headers = {"Authorization": f"Bearer {config['apiKey']}"}
    calls: dict[int, dict] = {}
    with httpx.stream("POST", url, json=body, headers=headers, timeout=TIMEOUT) as res:
        _check(res, "OpenAI 兼容接口")
        for chunk in _sse(res):
            if stop.is_set():
                return
            for choice in chunk.get("choices") or []:
                delta = choice.get("delta") or {}
                if delta.get("content"):
                    yield {"type": "text", "text": delta["content"]}
                for tc in delta.get("tool_calls") or []:
                    slot = calls.setdefault(tc.get("index", len(calls)), {"id": "", "name": "", "args": ""})
                    slot["id"] = tc.get("id") or slot["id"]
                    fn = tc.get("function") or {}
                    slot["name"] += fn.get("name") or ""
                    slot["args"] += fn.get("arguments") or ""
    for slot in calls.values():
        yield _tool_use(slot["id"], slot["name"], slot["args"])


def _stream_anthropic(config, model, messages, system, tools, stop):
    import httpx
    def block(b):
        # 只留接口认识的字段（内部块上有 name、attachment 这些界面用的字段）
        if b["type"] == "text":
            return {"type": "text", "text": b["text"]}
        if b["type"] == "image":
            return {"type": "image", "source": {"type": "base64", "media_type": b["media_type"], "data": b["data"]}}
        if b["type"] == "tool_use":
            return {"type": "tool_use", "id": b["id"], "name": b["name"], "input": b["input"]}
        return {"type": "tool_result", "tool_use_id": b["tool_use_id"], "content": b["content"], "is_error": b.get("is_error", False)}

    body = {"model": model, "max_tokens": config["maxTokens"], "stream": True,
            "messages": [{"role": m["role"], "content": [block(b) for b in m["content"]]} for m in messages]}
    if system:
        body["system"] = system
    if tools:
        body["tools"] = [{"name": t["name"], "description": t["description"], "input_schema": t["inputSchema"]} for t in tools]
    url = f"{_root(config['baseUrl'], 'v1')}/messages"
    headers = {"x-api-key": config["apiKey"], "anthropic-version": "2023-06-01",
               "Authorization": f"Bearer {config['apiKey']}"}
    blocks: dict[int, dict] = {}
    with httpx.stream("POST", url, json=body, headers=headers, timeout=TIMEOUT) as res:
        _check(res, "Anthropic 接口")
        for event in _sse(res):
            if stop.is_set():
                return
            kind = event.get("type")
            if kind == "content_block_start":
                block = event.get("content_block") or {}
                if block.get("type") == "tool_use":
                    blocks[event["index"]] = {"id": block.get("id", ""), "name": block.get("name", ""), "args": ""}
            elif kind == "content_block_delta":
                delta = event.get("delta") or {}
                if delta.get("type") == "text_delta":
                    yield {"type": "text", "text": delta.get("text", "")}
                elif delta.get("type") == "input_json_delta" and event.get("index") in blocks:
                    blocks[event["index"]]["args"] += delta.get("partial_json", "")
            elif kind == "content_block_stop" and event.get("index") in blocks:
                slot = blocks.pop(event["index"])
                yield _tool_use(slot["id"], slot["name"], slot["args"])
            elif kind == "error":
                raise AiError(f"Anthropic 接口：{(event.get('error') or {}).get('message', event)}")


def _gemini_schema(schema):
    if isinstance(schema, dict):
        return {k: _gemini_schema(v) for k, v in schema.items() if k not in ("additionalProperties", "$schema", "default")}
    if isinstance(schema, list):
        return [_gemini_schema(v) for v in schema]
    return schema


def _stream_gemini(config, model, messages, system, tools, stop):
    import httpx
    names = {}
    contents = []
    for m in messages:
        parts = []
        for b in m["content"]:
            if b["type"] == "text":
                parts.append({"text": b["text"]})
            elif b["type"] == "image":
                parts.append({"inlineData": {"mimeType": b["media_type"], "data": b["data"]}})
            elif b["type"] == "tool_use":
                names[b["id"]] = b["name"]
                parts.append({"functionCall": {"name": b["name"], "args": b["input"]}})
            elif b["type"] == "tool_result":
                parts.append({"functionResponse": {"name": names.get(b["tool_use_id"], "tool"),
                                                   "response": {"result": b["content"]}}})
        if parts:
            contents.append({"role": "user" if m["role"] == "user" else "model", "parts": parts})
    body = {"contents": contents, "generationConfig": {"maxOutputTokens": config["maxTokens"]}}
    if system:
        body["systemInstruction"] = {"parts": [{"text": system}]}
    if tools:
        body["tools"] = [{"functionDeclarations": [
            {"name": t["name"], "description": t["description"], "parameters": _gemini_schema(t["inputSchema"])}
            for t in tools]}]
    url = f"{_root(config['baseUrl'], 'v1beta')}/models/{model}:streamGenerateContent?alt=sse"
    with httpx.stream("POST", url, json=body, headers={"x-goog-api-key": config["apiKey"]}, timeout=TIMEOUT) as res:
        _check(res, "Gemini 接口")
        for chunk in _sse(res):
            if stop.is_set():
                return
            for cand in chunk.get("candidates") or []:
                for part in (cand.get("content") or {}).get("parts") or []:
                    if part.get("text") and not part.get("thought"):
                        yield {"type": "text", "text": part["text"]}
                    elif part.get("functionCall"):
                        call = part["functionCall"]
                        yield {"type": "tool_use", "id": f"call_{uuid.uuid4().hex[:12]}",
                               "name": call.get("name", ""), "input": call.get("args") or {}}


def _tool_use(tid, name, args):
    try:
        data = json.loads(args) if args.strip() else {}
    except ValueError:
        data = None
    return {"type": "tool_use", "id": tid or f"call_{uuid.uuid4().hex[:12]}", "name": name,
            "input": data if isinstance(data, dict) else {}, "inputError": data is None or not isinstance(data, dict)}


_PROVIDERS = {"openai": _stream_openai, "anthropic": _stream_anthropic, "gemini": _stream_gemini}


def _ready(config):
    if not config["baseUrl"]:
        raise AiError("还没配置 API 地址，请点「语音 · AI」里的「配置」填写")
    if not config["apiKey"]:
        raise AiError("还没配置 API Key，请点「语音 · AI」里的「配置」填写")


def stream(messages, system="", tools=None, model=None, stop=None, config=None):
    """流式调用一轮：产出 {"type": "text", "text"} 和 {"type": "tool_use", "id", "name", "input"}。"""
    import httpx
    config = config or load()
    _ready(config)
    stop = stop or threading.Event()
    try:
        yield from _PROVIDERS[config["vendor"]](config, pick_model(config, model), messages, system, tools or [], stop)
    except httpx.TimeoutException:
        raise AiError(f"接口超过 {TIMEOUT} 秒没有响应")
    except httpx.HTTPError as e:
        raise AiError(f"连不上接口：{e}")


def complete(prompt, system="", model=None) -> str:
    """不带工具的一问一答，返回全文（讲述、工作总结用）。按配置里的路线走 API 或 CLI。"""
    config = load()
    if config["route"] == "api":
        parts = [ev["text"] for ev in stream([{"role": "user", "content": [{"type": "text", "text": prompt}]}], system,
                                             model=model, config=config) if ev["type"] == "text"]
    else:
        import cli_runner
        parts = []
        models = models_of(config)
        try:
            cli_runner.RUNNERS[config["route"]](prompt, system, model=model or (models[0] if models else ""),
                                                stop=threading.Event(),
                                                on_event=lambda ev: parts.append(ev["text"]) if ev["type"] == "text" else None)
        except cli_runner.CliError as e:
            raise AiError(str(e))
    text = "".join(parts).strip()
    if not text:
        raise AiError("接口没有返回文字")
    return text


def run_agent(messages, system, tools, execute, on_event, stop, model=None):
    """带工具的对话循环。messages 会被原地追加（助手回复、工具结果）。

    execute(name, input) -> (文字, 是否出错)；on_event(dict) 收到
      {"type": "text", "text"} / {"type": "tool", "name", "input"} / {"type": "tool_result", "name", "text", "error"}
    """
    config = load()
    _ready(config)
    for _ in range(MAX_ROUNDS):
        text, uses = "", []
        for ev in stream(messages, system, tools, model, stop, config):
            if ev["type"] == "text":
                text += ev["text"]
                on_event(ev)
            else:
                uses.append(ev)
        if stop.is_set():
            if text:
                messages.append({"role": "assistant", "content": [{"type": "text", "text": text}]})
            return
        content = ([{"type": "text", "text": text}] if text else []) + [
            {"type": "tool_use", "id": u["id"], "name": u["name"], "input": u["input"]} for u in uses]
        if not content:
            raise AiError("接口没有返回文字或工具调用")
        messages.append({"role": "assistant", "content": content})
        if not uses:
            return
        results = []
        for u in uses:
            if stop.is_set():
                # 每个工具调用都要有结果，否则下一轮接口会报错
                results.append({"type": "tool_result", "tool_use_id": u["id"], "content": "用户停止了，没有执行", "is_error": True})
                continue
            on_event({"type": "tool", "name": u["name"], "input": u["input"]})
            if u.get("inputError"):
                result, error = "工具参数不是合法的 JSON 对象", True
            else:
                result, error = execute(u["name"], u["input"])
            on_event({"type": "tool_result", "name": u["name"], "text": result[:1000], "error": error})
            results.append({"type": "tool_result", "tool_use_id": u["id"], "content": result, "is_error": error})
        messages.append({"role": "user", "content": results})
        if stop.is_set():
            return
    on_event({"type": "text", "text": f"\n\n（工具调用超过 {MAX_ROUNDS} 轮，先停在这里）"})
