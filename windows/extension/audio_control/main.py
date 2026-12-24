"""Audio endpoint presets and Bluetooth radio controls for Windows.

Applying a preset whose Bluetooth device is not connected is asynchronous:
``preset_apply`` returns ``status: "pending"`` at once and a daemon thread turns
the radio on if needed, asks the driver to reconnect the device, polls the
endpoint catalog and only sets the default roles once every target endpoint is
active.  The current / last switch lives in ``_applying`` and is pushed with
``set_state(audioControl=...)`` on every change.
"""
from __future__ import annotations

import json
import threading
import time
import uuid

import core_audio
import radio
import extensions
from paths import user_file
from registry import UserError, set_state


_lock = threading.RLock()          # 预设文件
_FILE = "audio-control.json"

CONNECT_TIMEOUT = 30.0             # 从点「切换」算起，目标端点最迟多久变 active
POLL_INTERVAL = 2.0                # 等待时每隔多久重读一次端点
RECONNECT_INTERVAL = 8.0           # 端点仍 unplugged 时，每隔多久补发一次 KS 重连
CONNECTING_TEXT = "正在连接 {name}…"
NOT_FOUND_TEXT = "找不到设备，切换失败"
_STATE_ORDER = {"active": 0, "unplugged": 1, "notpresent": 2}

_apply_lock = threading.Lock()     # _applying / _job
_switch_lock = threading.Lock()    # 设默认角色 + 回读，同一时刻只有一个
_applying = None                   # {"presetId", "status": pending|applied|failed, "message", "notice"}
_job = None                        # 进行中的后台连接任务的取消标志（threading.Event）

# 测试替换这三个就不用真等 30 秒、不用真起线程
_clock = time.monotonic


def _wait(job, seconds):
    """等 seconds 秒；期间被新的请求取消就提前返回 True。"""
    return job.wait(seconds)


def _spawn(target):
    threading.Thread(target=target, name="audio-control-connect", daemon=True).start()


def _read():
    try:
        raw = json.loads(user_file(_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return {"version": 1, "presets": []}
    presets = []
    for item in raw.get("presets", []) if isinstance(raw, dict) else []:
        if not isinstance(item, dict):
            continue
        ident, name = str(item.get("id", "")), str(item.get("name", "")).strip()
        output_id, input_id = str(item.get("outputId", "")), str(item.get("inputId", ""))
        if ident and name and output_id and input_id:
            presets.append({"id": ident[:64], "name": name[:80], "outputId": output_id[:1000],
                            "outputName": str(item.get("outputName", ""))[:300],
                            "outputContainerId": str(item.get("outputContainerId", ""))[:64],
                            "inputId": input_id[:1000],
                            "inputName": str(item.get("inputName", ""))[:300],
                            "inputContainerId": str(item.get("inputContainerId", ""))[:64]})
    return {"version": 1, "presets": presets}


def _write(data):
    target = user_file(_FILE)
    temp = target.with_suffix(".json.tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(target)


def _state(endpoint):
    return core_audio.endpoint_state(endpoint)


def _radio_on(status):
    state = (status or {}).get("state")
    return True if state == "On" else False if state in ("Off", "Disabled") else None


def _raw_endpoints():
    try:
        return core_audio.all_endpoints()
    except Exception as error:
        raise UserError(f"声音设备读取失败：{error}") from None


def _catalog(bluetooth_on=None):
    """(全部端点, 界面目录, 当前默认设备, NVIDIA Broadcast 信息)。"""
    raw = _raw_endpoints()
    endpoints = core_audio.visible_endpoints(raw, bluetooth_on)
    active = [item for item in endpoints if _state(item) == "active"]
    defaults = {"output": None, "input": None}
    for endpoint in active:
        if "multimedia" in endpoint.get("defaultRoles", []):
            defaults[endpoint["flow"]] = endpoint
    broadcast_input = next((item for item in active if item["flow"] == "input" and
                            "nvidia broadcast" in item["name"].lower()), None)
    broadcast_output = next((item for item in active if item["flow"] == "output" and
                             "nvidia broadcast" in item["name"].lower()), None)
    return raw, endpoints, defaults, {"installed": bool(broadcast_input or broadcast_output),
                                      "inputEndpoint": broadcast_input, "outputEndpoint": broadcast_output,
                                      "sourceControl": "app-only"}


def _bluetooth_status():
    try:
        return radio.status()
    except Exception as error:
        return {"available": False, "state": "Unknown", "radios": [], "error": str(error)}


def _applying_snapshot():
    with _apply_lock:
        return dict(_applying) if _applying else None


def get_state():
    bluetooth = _bluetooth_status()
    _raw, endpoints, defaults, broadcast = _catalog(_radio_on(bluetooth))
    with _lock:
        presets = _read()["presets"]
    return {"endpoints": endpoints, "defaults": defaults, "presets": presets,
            "bluetooth": bluetooth, "broadcast": broadcast, "applying": _applying_snapshot()}


def _publish(result=None):
    state = get_state()
    set_state(audioControl=state)
    return result if result is not None else state


def _label(flow):
    return "输出" if flow == "output" else "输入"


def _endpoint(endpoint_id, flow, endpoints, raw=()):
    """保存组合时的校验：界面目录里的端点，或（目录和 Radio 状态不同步时）没停用的蓝牙端点。"""
    ident = str(endpoint_id)
    match = next((item for item in endpoints if item["id"] == ident and item["flow"] == flow), None)
    if not match:
        match = next((item for item in raw if item["id"] == ident and item["flow"] == flow and
                      item.get("bluetooth") and _state(item) != "disabled"), None)
    if not match:
        raise UserError(f"选择的{_label(flow)}设备当前不可用，请刷新后重新选择")
    return match


def _clear_applying(preset_id=None):
    """对组合的新操作清掉上一次切换的结果；进行中的切换只有动到它自己那条组合时才取消。"""
    global _applying, _job
    with _apply_lock:
        if _applying and _applying.get("status") == "pending":
            if preset_id and _applying.get("presetId") == preset_id:
                if _job:
                    _job.set()
                _job = None
                _applying = None
        else:
            _applying = None


def preset_save(name, output_id, input_id, preset_id=""):
    name = str(name or "").strip()
    if not 1 <= len(name) <= 80:
        raise UserError("预设名称需要 1 至 80 个字符")
    raw, endpoints, _defaults, _broadcast = _catalog()
    output = _endpoint(output_id, "output", endpoints, raw)
    input_device = _endpoint(input_id, "input", endpoints, raw)
    with _lock:
        data = _read()
        preset_id = str(preset_id or "")[:64]
        current = next((item for item in data["presets"] if item["id"] == preset_id), None)
        if not current:
            current = {"id": uuid.uuid4().hex[:12]}
            data["presets"].append(current)
        # ContainerId 只对蓝牙端点有意义：电脑内置、虚拟设备常常共用同一个容器
        current.update(name=name, outputId=output["id"], outputName=output["name"],
                       outputContainerId=output.get("containerId", "") if output.get("bluetooth") else "",
                       inputId=input_device["id"], inputName=input_device["name"],
                       inputContainerId=input_device.get("containerId", "") if input_device.get("bluetooth") else "")
        _write(data)
    _clear_applying(preset_id)
    return _publish(dict(current))


def preset_mark_current(name):
    _raw, _endpoints, defaults, _broadcast = _catalog()
    if not defaults["output"] or not defaults["input"]:
        raise UserError("当前默认扬声器或麦克风不可用，无法标记")
    return preset_save(name, defaults["output"]["id"], defaults["input"]["id"])


def preset_delete(preset_id):
    with _lock:
        data = _read()
        before = len(data["presets"])
        data["presets"] = [item for item in data["presets"] if item["id"] != str(preset_id)]
        if len(data["presets"]) == before:
            raise UserError("没有这个声音预设")
        _write(data)
    _clear_applying(str(preset_id))
    return _publish({"deleted": str(preset_id)})


def _best(candidates, prefer=None):
    """active 优先，其次 unplugged，再次 notpresent；同一档里优先原来那个 id。"""
    candidates = [item for item in candidates if _state(item) in _STATE_ORDER]
    if not candidates:
        return None
    return min(candidates, key=lambda item: (_STATE_ORDER[_state(item)], item is not prefer))


def _follow(endpoint_id, container_id, flow, raw):
    """按 id 找端点；id 不在、或是 notpresent 幽灵时，按同一个蓝牙容器、同一方向找真端点。"""
    same_flow = [item for item in raw if item["flow"] == flow]
    by_id = next((item for item in same_flow if item["id"] == endpoint_id), None)
    if by_id and _state(by_id) == "active":
        return by_id
    if by_id and by_id.get("bluetooth") and by_id.get("containerId"):
        container_id = by_id["containerId"]
    if container_id:
        group = [item for item in same_flow if item.get("bluetooth") and item.get("containerId") == container_id]
        best = _best(group, by_id)
        if best:
            return best
    return by_id if by_id and _state(by_id) != "disabled" else None


def _resolve(preset, flow, raw):
    """解析组合的一侧：先 id，再蓝牙容器，都没有就按保存的设备名匹配一次（带提示）。"""
    key = "output" if flow == "output" else "input"
    found = _follow(preset[f"{key}Id"], preset.get(f"{key}ContainerId", ""), flow, raw)
    if found:
        return found, ""
    name = preset.get(f"{key}Name", "")
    if name:
        match = _best([item for item in raw if item["flow"] == flow and item.get("name") == name])
        if match:
            device = "扬声器" if flow == "output" else "麦克风"
            return match, f"没找到原来的{device}，已按名称匹配到“{match['name']}”"
    return None, ""


def _apply_pair(output, input_device):
    before = core_audio.role_assignments()
    try:
        core_audio.set_default_roles(output["id"], "output")
        core_audio.set_default_roles(input_device["id"], "input")
    except Exception as error:
        rollback = core_audio.restore_roles(before)
        detail = f"；回滚也有失败：{'；'.join(rollback)}" if rollback else "；原默认设备已恢复"
        raise UserError(f"声音设备组合没有完整切换：{error}{detail}") from None
    defaults = core_audio.default_endpoints()
    if defaults["output"] and defaults["input"] and defaults["output"]["id"] == output["id"] \
            and defaults["input"]["id"] == input_device["id"]:
        return {"output": defaults["output"], "input": defaults["input"]}
    rollback = core_audio.restore_roles(before)
    detail = f"；回滚也有失败：{'；'.join(rollback)}" if rollback else "；原默认设备已恢复"
    raise UserError(f"系统回读结果与目标设备不一致{detail}")


def _switch(output, input_device):
    with _switch_lock:
        try:
            return _apply_pair(output, input_device)
        except UserError:
            raise
        except Exception as error:
            raise UserError(f"声音设备切换失败：{error}") from None


def _begin(preset_id, message, notice=""):
    """开始对组合的一次切换：取消进行中的那个，记成 pending，返回这一次的取消标志。"""
    global _applying, _job
    with _apply_lock:
        if _job:
            _job.set()
        _job = threading.Event()
        _applying = {"presetId": preset_id, "status": "pending", "message": message, "notice": notice}
        return _job


def _finish(job, preset_id, status, message, notice=""):
    """后台任务收尾；它已经被新的请求取代时什么都不写。"""
    global _applying, _job
    with _apply_lock:
        if job is not _job:
            return False
        _job = None
        _applying = {"presetId": preset_id, "status": status, "message": message, "notice": notice}
    try:
        _publish()
    except Exception:
        pass
    return True


def _applied_text(applied):
    return f"已切换：{applied['output']['name']} / {applied['input']['name']}"


def _connecting_name(targets):
    names, containers = [], set()
    for endpoint in targets.values():
        if _state(endpoint) == "active":
            continue
        container = endpoint.get("containerId") or endpoint["id"]
        if container in containers:
            continue
        containers.add(container)
        name = endpoint.get("deviceName") or endpoint.get("name") or ""
        if name and name not in names:
            names.append(name)
    return "、".join(names) or "蓝牙设备"


def _connect_worker(job, preset, targets, started, notice):
    """后台：开蓝牙 → 发 KS 重连 → 每 POLL_INTERVAL 秒重读端点 → 全部 active 才设角色并回读。"""
    preset_id = preset["id"]
    try:
        status = _bluetooth_status()
        if status.get("state") != "On":
            try:
                radio.set_enabled(True)
            except Exception as error:
                _finish(job, preset_id, "failed", f"蓝牙没有打开：{error}；切换失败", notice)
                return
        kicked = {}
        while not job.is_set():
            try:
                raw = core_audio.all_endpoints()
            except Exception:
                raw = None
            if raw is not None:
                current = {flow: _follow(item["id"], item.get("containerId", "") if item.get("bluetooth") else "",
                                         flow, raw)
                           for flow, item in targets.items()}
                if all(item and _state(item) == "active" for item in current.values()):
                    with _switch_lock:
                        if job.is_set():
                            return
                        try:
                            applied = _apply_pair(current["output"], current["input"])
                        except UserError as error:
                            failure = str(error)
                        except Exception as error:
                            failure = f"声音设备切换失败：{error}"
                        else:
                            failure = ""
                    if failure:
                        _finish(job, preset_id, "failed", failure, notice)
                    else:
                        _finish(job, preset_id, "applied", _applied_text(applied), notice)
                    return
                now = _clock()
                for flow, item in current.items():
                    if not item or not item.get("bluetooth") or _state(item) != "unplugged":
                        continue
                    if flow in kicked and now - kicked[flow] < RECONNECT_INTERVAL:
                        continue
                    kicked[flow] = now
                    try:
                        core_audio.reconnect_endpoint(item["id"])
                    except Exception:
                        pass  # 驱动还没就绪：下一轮再发
            if _clock() - started >= CONNECT_TIMEOUT:
                _finish(job, preset_id, "failed", NOT_FOUND_TEXT, notice)
                return
            if _wait(job, POLL_INTERVAL):
                return
    except Exception as error:
        _finish(job, preset_id, "failed", f"声音设备切换失败：{error}", notice)


def preset_apply(preset_id):
    with _lock:
        preset = next((dict(item) for item in _read()["presets"] if item["id"] == str(preset_id)), None)
    if not preset:
        raise UserError("没有这个声音预设")
    started = _clock()
    raw = _raw_endpoints()
    targets, notices, problem = {}, [], ""
    for flow in ("output", "input"):
        endpoint, notice = _resolve(preset, flow, raw)
        if endpoint and _state(endpoint) != "active" and not endpoint.get("bluetooth"):
            endpoint = None  # 没插的耳机孔、停用的设备：没有办法替用户接上
        if not endpoint and not problem:
            problem = f"选择的{_label(flow)}设备当前不可用，请刷新后重新选择"
        targets[flow] = endpoint
        if notice:
            notices.append(notice)
    notice = "；".join(notices)
    if problem:
        _finish(_begin(preset["id"], "", notice), preset["id"], "failed", problem, notice)
        raise UserError(problem)
    if all(_state(item) == "active" for item in targets.values()):
        job = _begin(preset["id"], f"正在切换到“{preset['name']}”…", notice)
        try:
            applied = _switch(targets["output"], targets["input"])
        except UserError as error:
            _finish(job, preset["id"], "failed", str(error), notice)
            raise
        _finish(job, preset["id"], "applied", _applied_text(applied), notice)
        return {"status": "applied", "presetId": preset["id"], "preset": preset,
                "message": _applied_text(applied), "notice": notice, **applied}
    message = CONNECTING_TEXT.format(name=_connecting_name(targets))
    job = _begin(preset["id"], message, notice)
    _spawn(lambda: _connect_worker(job, preset, targets, started, notice))
    return _publish({"status": "pending", "presetId": preset["id"], "preset": preset,
                     "message": message, "notice": notice})


def bluetooth_set(enabled):
    if not isinstance(enabled, bool):
        raise UserError("enabled 必须是 true 或 false")
    try:
        result = radio.set_enabled(enabled)
    except Exception as error:
        raise UserError(f"蓝牙没有切换：{error}") from None
    return _publish(result)


def bluetooth_toggle():
    try:
        result = radio.toggle()
    except Exception as error:
        raise UserError(f"蓝牙没有切换：{error}") from None
    return _publish(result)


def register_tools():
    mcp = extensions.module("mcp")

    @mcp.tool("audio_device_status", "读取当前默认扬声器、麦克风、可选的声音端点（带 state：active / unplugged / notpresent）、"
              "已保存预设和最近一次切换的进度（applying）。",
              access="read", targets=["panel:audio_control"], component="AudioControl", method="be_read")
    def tool_status():
        state = get_state()
        output = state["defaults"]["output"]
        input_device = state["defaults"]["input"]
        return {"defaultOutput": output, "defaultInput": input_device, "endpoints": state["endpoints"],
                "bluetooth": state["bluetooth"], "presets": state["presets"], "applying": state["applying"]}

    @mcp.tool("audio_preset_apply", "切换到一个已保存的扬声器和麦克风组合；会设置全部三个 Windows 设备角色并回读验证。"
              "返回 status：applied（已切换）、pending（正在开蓝牙并连接设备，稍后用 audio_device_status 的 applying 看结果）"
              "或 failed（message 是原因）。",
              {"id": {"type": "string", "description": "声音预设 id"}}, ["id"],
              access="use", targets=["panel:audio_control"],
              component="AudioControl", method="apply_preset", describe="切换到声音预设 {id}")
    def tool_apply(id):
        try:
            return preset_apply(id)
        except UserError as error:
            return {"status": "failed", "presetId": str(id), "message": str(error)}

    @mcp.tool("bluetooth_set", "显式开启或关闭 Windows 蓝牙 Radio；系统拒绝权限时不会伪装成功。",
              {"enabled": {"type": "boolean"}}, ["enabled"],
              access="use", targets=["panel:audio_control"],
              component="AudioControl", method="set_bluetooth", describe="把蓝牙设为 {enabled}")
    def tool_bluetooth(enabled):
        return bluetooth_set(enabled)


register_tools()
