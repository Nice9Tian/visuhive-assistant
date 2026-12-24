"""Open-Meteo weather and independently derived clothing suggestions.

Only fixed HTTPS API hosts are used. Preferences and cache live in user data.
Current conditions are model output, not station measurements.

也注册成组件 Weather（be_read / search / set_location / refresh）：Agent 换了地点后推 weather_location，天气分页立刻改显示。
"""
import copy
import json
import math
import threading
import time
from datetime import datetime, timezone
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import events
import extensions
from paths import user_file
from registry import UserError

_lock = threading.RLock()
_fetch_lock = threading.Lock()
_attempts = {}
# 界面每 10 分钟自动更新一次；缓存有效期略短于它，到点的那次请求一定取到新数据（等于 600 时会差几百毫秒撞上旧缓存，变成 20 分钟一次）
TTL = 540
# 抓来超过这么久还没更新成功才算「已过期」（界面据此提示）；比 TTL 宽，正常的更新间隙里不会误报
STALE_AFTER = 900
CURRENT_MAX_AGE = 7200


def _read(name):
    try:
        data = json.loads(user_file(name).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write(name, data):
    with _lock:
        target = user_file(name)
        temp = target.with_suffix(".json.tmp")
        temp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")
        temp.replace(target)


def _number(value, low=-1e10, high=1e10):
    if isinstance(value, bool) or not isinstance(value, (float, int)):
        return None
    return value if math.isfinite(value) and low <= value <= high else None


def _location(raw):
    if not isinstance(raw, dict):
        raise UserError("地点数据无效，请重新搜索城市")
    ident = raw.get("id")
    lat, lon = _number(raw.get("latitude"), -90, 90), _number(raw.get("longitude"), -180, 180)
    name = raw.get("name")
    if type(ident) is not int or ident <= 0 or lat is None or lon is None or not isinstance(name, str) or not name.strip():
        raise UserError("地点数据无效，请重新搜索城市")
    return {"id": ident, "name": name[:120], "region": str(raw.get("admin1", raw.get("region", "")))[:120],
            "country": str(raw.get("country", ""))[:120], "latitude": lat, "longitude": lon}


def settings_get():
    with _lock:
        raw = _read("weather-settings.json").get("location")
    try:
        return {"location": _location(raw)}
    except UserError:
        return {"location": None}


def _request(host, endpoint, params):
    url = f"https://{host}/{endpoint}?{urlencode(params)}"
    request = Request(url, headers={"User-Agent": "WinAuto-Weather/0.1 (desktop widget)", "Accept": "application/json"})
    with urlopen(request, timeout=12) as response:
        payload = response.read(1024 * 1024 + 1)
    if len(payload) > 1024 * 1024:
        raise UserError("天气服务返回内容过大")
    data = json.loads(payload)
    if not isinstance(data, dict) or data.get("error"):
        raise UserError("天气服务暂时不可用")
    return data


def search(query):
    query = str(query).strip()
    if not 2 <= len(query) <= 100:
        raise UserError("请输入 2 至 100 个字符的城市名，可加国家或地区")
    try:
        raw = _request("geocoding-api.open-meteo.com", "v1/search", {"name": query, "count": 6, "language": "zh", "format": "json"})
        results = []
        for item in raw.get("results", []):
            try:
                results.append(_location(item))
            except UserError:
                continue
        return results
    except (OSError, ValueError, TypeError):
        raise UserError("城市搜索暂时不可用，请检查网络后重试") from None


def location_set(location_id):
    if type(location_id) is not int or location_id <= 0:
        raise UserError("请选择搜索结果中的城市")
    try:
        data = _request("geocoding-api.open-meteo.com", "v1/get", {"id": location_id, "language": "zh"})
        location = _location(data)
        if location["id"] != location_id:
            raise UserError("地点核对失败，请重新搜索")
        _write("weather-settings.json", {"location": location})
        return {"location": location}
    except (OSError, ValueError, TypeError):
        raise UserError("地点未保存，请检查网络或文件权限后重试") from None


def clothing(temp):
    if temp is None:
        return "暂无温度依据"
    for threshold, label in [(28, "轻薄短袖"), (23, "短袖或薄长袖"), (18, "长袖衬衫"), (13, "长袖＋薄外套"), (8, "针织衫＋外套"), (3, "保暖内层＋厚外套")]:
        if temp >= threshold:
            return label
    return "厚外套、围巾与手套"


def condition(code, is_day):
    if code == 0: return ("晴", "sun" if is_day else "moon")
    if code in (1, 2): return ("少云" if code == 1 else "多云", "cloud")
    if code == 3: return ("阴", "cloud")
    if code in (45, 48): return ("雾", "fog")
    if code in (51, 53, 55, 56, 57): return ("毛毛雨", "rain")
    if code in (61, 63, 65, 66, 67, 80, 81, 82): return ("雨", "rain")
    if code in (71, 73, 75, 77, 85, 86): return ("雪", "snow")
    if code in (95, 96, 99): return ("雷雨", "storm")
    return ("天气状态未知", "unknown")


def _normalize(raw, location):
    current = raw.get("current") or {}
    daily = raw.get("daily") or {}
    epoch = _number(current.get("time"), 0)
    temp = _number(current.get("temperature_2m"), -100, 70)
    offset = _number(raw.get("utc_offset_seconds"), -86400, 86400)
    if epoch is None or temp is None or offset is None:
        raise UserError("天气服务缺少有效温度或时间")
    if (raw.get("current_units") or {}).get("temperature_2m") != "°C":
        raise UserError("天气服务温度单位不匹配")
    local_date = datetime.fromtimestamp(epoch + offset, timezone.utc).date().isoformat()
    times = daily.get("time") or []
    index = next((i for i, value in enumerate(times) if _number(value, 0) is not None and datetime.fromtimestamp(value + offset, timezone.utc).date().isoformat() == local_date), None)
    def day(key, low=-100, high=70):
        values = daily.get(key) or []
        return _number(values[index], low, high) if index is not None and index < len(values) else None
    apparent = _number(current.get("apparent_temperature"), -120, 90)
    wind = _number(current.get("wind_speed_10m"), 0, 500)
    rain = day("precipitation_probability_max", 0, 100)
    now_rain = _number(current.get("precipitation"), 0, 2000)
    high, low = day("temperature_2m_max"), day("temperature_2m_min")
    name, icon = condition(current.get("weather_code"), current.get("is_day") != 0)
    notes = []
    if rain is not None and rain >= 40 or now_rain is not None and now_rain > 0:
        notes.append("出门带伞，选择易干鞋服")
    if wind is not None and wind >= 25:
        notes.append("风较大，外层选择防风材质")
    if high is not None and low is not None and high - low >= 8:
        notes.append("日温差较大，备一件可脱穿的外套")
    return {"location": location, "observed_at": epoch, "timezone": str(raw.get("timezone", "")), "utc_offset_seconds": offset,
            "temperature": temp, "apparent": apparent, "high": high, "low": low, "rain_probability": rain,
            "wind": wind, "condition": name, "icon": icon, "clothing_now": clothing(apparent if apparent is not None else temp),
            "clothing_day": clothing(high), "clothing_cool": clothing(low), "notes": notes,
            "fetched_at": time.time(), "source": "Open-Meteo"}


def _cache(location):
    data = _read("weather-cache.json")
    if not isinstance(data.get("location"), dict) or data["location"].get("id") != location["id"]:
        return None
    if _number(data.get("fetched_at"), 0) is None or _number(data.get("observed_at"), 0) is None or _number(data.get("temperature"), -100, 70) is None:
        return None
    if time.time() - data["fetched_at"] < -60:
        return None
    if _number(data.get("utc_offset_seconds"), -86400, 86400) is None:
        return None
    if any(not isinstance(data.get(key), str) for key in ("timezone", "condition", "icon", "clothing_now", "clothing_day", "clothing_cool")):
        return None
    if not isinstance(data.get("notes"), list) or any(not isinstance(note, str) for note in data["notes"]):
        return None
    for key, low, high in [("apparent", -120, 90), ("high", -100, 70), ("low", -100, 70), ("wind", 0, 500), ("rain_probability", 0, 100)]:
        data[key] = _number(data.get(key), low, high)
    return data


def _result(location, data, error=None):
    if data:
        data = copy.deepcopy(data)
        age = time.time() - data["observed_at"]
        stale = bool(error) or not -1800 <= age <= CURRENT_MAX_AGE or time.time() - data["fetched_at"] > STALE_AFTER
    else:
        stale = False
    return {"location": location, "data": data, "stale": stale, "error": error}


def weather_get(force=False):
    with _fetch_lock:
        location = settings_get()["location"]
        if not location:
            return _result(None, None)
        data = _cache(location)
        now = time.time()
        key = location["id"]
        attempt = _attempts.get(key)
        if attempt and time.monotonic() - attempt[0] < 30:
            return _result(location, data, attempt[1])
        if not force and data and now - data["fetched_at"] <= TTL and -1800 <= now - data["observed_at"] <= CURRENT_MAX_AGE:
            return _result(location, data)
        error = None
        try:
            raw = _request("api.open-meteo.com", "v1/forecast", {
                "latitude": location["latitude"], "longitude": location["longitude"],
                "current": "temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,precipitation",
                "daily": "temperature_2m_max,temperature_2m_min,precipitation_probability_max", "forecast_days": 1,
                "temperature_unit": "celsius", "wind_speed_unit": "kmh", "precipitation_unit": "mm", "timeformat": "unixtime", "timezone": "auto"})
            data = _normalize(raw, location)
            try:
                _write("weather-cache.json", data)
            except OSError:
                error = "天气已获取，但本地缓存未保存"
        except (OSError, ValueError, TypeError, KeyError, OverflowError, UserError):
            error = "天气更新失败，请稍后重试"
        _attempts[key] = (time.monotonic(), error)
        return _result(location, data, error)


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("weather_status", "读取天气分页显示的内容：地点、当前温度、体感、最高最低、降水概率、风速、天气状况、穿衣建议；"
              "location 为空表示用户还没选城市，stale 为真表示数据过期", access="read",
              component="Weather", method="be_read")
    def weather_status():
        return weather_get()

    @mcp.tool("weather_search", "按城市名搜索地点（可加国家或地区），返回候选地点和 id；选好后用 weather_set_location",
              {"query": {"type": "string", "description": "城市名，2–100 个字符"}}, ["query"], access="read",
              component="Weather", method="search", describe="搜索城市「{query}」")
    def weather_search(query):
        return search(query)

    @mcp.tool("weather_set_location", "把天气分页换到某个地点（id 来自 weather_search），保存后返回新地点的天气",
              {"location_id": {"type": "integer", "description": "weather_search 返回的地点 id"}}, ["location_id"],
              access="write", targets=["panel:weather"],
              component="Weather", method="set_location", describe="把天气地点换成 {location_id}")
    def weather_set_location(location_id):
        location_set(location_id)
        result = weather_get(force=True)
        events.emit("weather_location", result)
        return result

    @mcp.tool("weather_refresh", "立刻重新获取天气（和天气分页的刷新按钮一样）", access="use", targets=["panel:weather"],
              component="Weather", method="refresh", describe="刷新天气")
    def weather_refresh():
        result = weather_get(force=True)
        events.emit("weather_location", result)
        return result


_register_tools()
