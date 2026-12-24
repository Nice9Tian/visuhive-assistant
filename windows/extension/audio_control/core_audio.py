"""Minimal Windows Core Audio endpoint catalog, default-role switcher and
Bluetooth audio reconnect.

Enumeration uses the documented MMDevice interfaces over every endpoint state
(active / unplugged / disabled / notpresent).  ``all_endpoints()`` returns the
raw list; ``visible_endpoints()`` is the pure filter that decides what the panel
may offer: every active endpoint plus paired-but-not-connected Bluetooth
endpoints, with ghost endpoints left behind by old adapters folded into the
real endpoint of the same (ContainerId, flow).

Windows does not expose setting the system default endpoint through the
documented MMDevice API, so the write path is isolated behind the Windows
PolicyConfig COM interface, only accepts active endpoints and always verifies
by reading all three roles back.

``reconnect_endpoint()`` asks the Bluetooth audio driver to connect a paired
device: endpoint -> IDeviceTopology -> connector -> KS filter device ->
IKsControl, then KSPROPERTY_ONESHOT_RECONNECT (KSPROPSETID_BtAudio, GET, no
data).  Success only means the driver accepted the attempt; callers must wait
for the endpoint to become active.  When the KS filter is not present (radio
off, device removed) it raises ``EndpointNotReady``.
"""
from __future__ import annotations

import ctypes
import os
import uuid
from ctypes import wintypes


E_RENDER = 0
E_CAPTURE = 1
ROLES = (0, 1, 2)  # console, multimedia, communications
ROLE_NAMES = {0: "console", 1: "multimedia", 2: "communications"}
DEVICE_STATE_ACTIVE = 0x00000001
DEVICE_STATEMASK_ALL = 0x0000000F
STATE_NAMES = {0x1: "active", 0x2: "disabled", 0x4: "notpresent", 0x8: "unplugged"}
BLUETOOTH_ENUMERATORS = ("BTHENUM", "BTHHFENUM")
CLSCTX_INPROC_SERVER = 0x1
CLSCTX_ALL = 0x17
VT_LPWSTR = 31
VT_CLSID = 72
COINIT_MULTITHREADED = 0x0
RPC_E_CHANGED_MODE = 0x80010106
STGM_READ = 0


class GUID(ctypes.Structure):
    _fields_ = (("Data1", wintypes.DWORD), ("Data2", wintypes.WORD), ("Data3", wintypes.WORD),
                ("Data4", ctypes.c_ubyte * 8))

    @classmethod
    def parse(cls, value: str):
        return cls.from_buffer_copy(uuid.UUID(value.strip("{}" )).bytes_le)


class PROPERTYKEY(ctypes.Structure):
    _fields_ = (("fmtid", GUID), ("pid", wintypes.DWORD))


class PROPVARIANT_VALUE(ctypes.Union):
    _fields_ = (("pwszVal", ctypes.c_wchar_p), ("ulVal", wintypes.ULONG),
                ("uhVal", ctypes.c_ulonglong), ("punkVal", ctypes.c_void_p),
                ("raw", ctypes.c_ubyte * 16))


class PROPVARIANT(ctypes.Structure):
    _anonymous_ = ("value",)
    _fields_ = (("vt", wintypes.USHORT), ("wReserved1", wintypes.USHORT),
                ("wReserved2", wintypes.USHORT), ("wReserved3", wintypes.USHORT),
                ("value", PROPVARIANT_VALUE))


CLSID_MMDEVICE_ENUMERATOR = GUID.parse("bcde0395-e52f-467c-8e3d-c4579291692e")
IID_IMMDEVICE_ENUMERATOR = GUID.parse("a95664d2-9614-4f35-a746-de8db63617e6")
CLSID_POLICY_CONFIG_CLIENT = GUID.parse("870af99c-171d-4f9e-af0d-e63df40c2bc9")
IID_IPOLICY_CONFIG = GUID.parse("f8679f50-850a-41cf-9c72-430f290290c8")
PKEY_DEVICE_FRIENDLY_NAME = PROPERTYKEY(GUID.parse("a45c254e-df1c-4efd-8020-67d146a850e0"), 14)
PKEY_DEVICE_ENUMERATOR_NAME = PROPERTYKEY(GUID.parse("a45c254e-df1c-4efd-8020-67d146a850e0"), 24)
PKEY_DEVICE_CONTAINER_ID = PROPERTYKEY(GUID.parse("8c7ed206-3f8a-4827-b3ab-ae9e1faefc6c"), 2)
# 端点所属 KS filter 设备的描述（如「JBL Go 3」）；未公开文档，只用于显示，读不到退回端点名
PKEY_FILTER_DEVICE_DESC = PROPERTYKEY(GUID.parse("b3f8fa53-0004-438e-9003-51a46e139bfc"), 6)
IID_IDEVICE_TOPOLOGY = GUID.parse("2a07407e-6497-4a18-9787-32f79bd0d98f")
IID_IKS_CONTROL = GUID.parse("28f54685-06fd-11d2-b27a-00a0c9223196")
KSPROPSETID_BT_AUDIO = GUID.parse("7fa06c40-b8f6-4c7e-8556-e8c33a12e54d")
KSPROPERTY_ONESHOT_RECONNECT = 0
KSPROPERTY_TYPE_GET = 0x1


class KSPROPERTY(ctypes.Structure):
    _fields_ = (("Set", GUID), ("Id", wintypes.ULONG), ("Flags", wintypes.ULONG))


class EndpointNotReady(OSError):
    """蓝牙端点背后的 KS filter 还不在（蓝牙没开、设备没配对）：调用方当作「还没好」继续等。"""


def _signed_hresult(value):
    value = int(value) & 0xFFFFFFFF
    return value - 0x100000000 if value & 0x80000000 else value


def _check(hr, operation):
    hr = _signed_hresult(hr)
    if hr < 0:
        raise OSError(f"{operation} 失败：HRESULT 0x{hr & 0xFFFFFFFF:08X}")


def _method(obj, index, restype, *argtypes):
    table = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(table[index])


def _release(obj):
    if obj:
        _method(obj, 2, wintypes.ULONG)(obj)


class _Com:
    def __enter__(self):
        if os.name != "nt":
            raise OSError("声音设备控制仅支持 Windows")
        self.ole32 = ctypes.windll.ole32
        self.ole32.CoInitializeEx.argtypes = (ctypes.c_void_p, wintypes.DWORD)
        self.ole32.CoInitializeEx.restype = ctypes.c_long
        hr = _signed_hresult(self.ole32.CoInitializeEx(None, COINIT_MULTITHREADED))
        self.uninitialize = hr in (0, 1)
        if hr < 0 and (hr & 0xFFFFFFFF) != RPC_E_CHANGED_MODE:
            _check(hr, "CoInitializeEx")
        self.ole32.CoCreateInstance.argtypes = (
            ctypes.POINTER(GUID), ctypes.c_void_p, wintypes.DWORD,
            ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p),
        )
        self.ole32.CoCreateInstance.restype = ctypes.c_long
        self.ole32.CoTaskMemFree.argtypes = (ctypes.c_void_p,)
        self.ole32.PropVariantClear.argtypes = (ctypes.POINTER(PROPVARIANT),)
        return self

    def create(self, clsid, iid, operation):
        result = ctypes.c_void_p()
        _check(self.ole32.CoCreateInstance(ctypes.byref(clsid), None, CLSCTX_INPROC_SERVER,
                                           ctypes.byref(iid), ctypes.byref(result)), operation)
        return result

    def __exit__(self, *_exc):
        if self.uninitialize:
            self.ole32.CoUninitialize()


def _device_id(com: _Com, device) -> str:
    raw = ctypes.c_void_p()
    _check(_method(device, 5, ctypes.c_long, ctypes.POINTER(ctypes.c_void_p))(device, ctypes.byref(raw)),
           "读取声音设备 ID")
    try:
        return ctypes.cast(raw, ctypes.c_wchar_p).value or ""
    finally:
        com.ole32.CoTaskMemFree(raw)


def _read_property(com: _Com, store, key) -> str:
    """读一个字符串或 CLSID 属性；读不到（很多幽灵端点读名字报 0xE000020B）返回空串，不抛。"""
    prop = PROPVARIANT()
    try:
        hr = _signed_hresult(_method(store, 5, ctypes.c_long, ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))(
            store, ctypes.byref(key), ctypes.byref(prop)))
        if hr < 0:
            return ""
        if prop.vt == VT_LPWSTR:
            return str(prop.pwszVal or "")
        if prop.vt == VT_CLSID and prop.punkVal:
            raw = ctypes.cast(prop.punkVal, ctypes.POINTER(GUID)).contents
            return "{" + str(uuid.UUID(bytes_le=bytes(raw))) + "}"
        return ""
    finally:
        com.ole32.PropVariantClear(ctypes.byref(prop))


def _properties(com: _Com, device) -> dict:
    store = ctypes.c_void_p()
    hr = _signed_hresult(_method(device, 4, ctypes.c_long, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p))(
        device, STGM_READ, ctypes.byref(store)))
    if hr < 0 or not store:
        return {"name": "", "enumerator": "", "containerId": "", "deviceName": ""}
    try:
        return {"name": _read_property(com, store, PKEY_DEVICE_FRIENDLY_NAME),
                "enumerator": _read_property(com, store, PKEY_DEVICE_ENUMERATOR_NAME).upper(),
                "containerId": _read_property(com, store, PKEY_DEVICE_CONTAINER_ID).lower(),
                "deviceName": _read_property(com, store, PKEY_FILTER_DEVICE_DESC)}
    finally:
        _release(store)


def _device_state(device) -> str:
    state = wintypes.DWORD()
    hr = _signed_hresult(_method(device, 6, ctypes.c_long, ctypes.POINTER(wintypes.DWORD))(device, ctypes.byref(state)))
    return STATE_NAMES.get(state.value, "notpresent") if hr >= 0 else "notpresent"


def _enumerator(com: _Com):
    return com.create(CLSID_MMDEVICE_ENUMERATOR, IID_IMMDEVICE_ENUMERATOR, "创建声音设备枚举器")


def _default_id(com: _Com, enumerator, flow: int, role: int):
    device = ctypes.c_void_p()
    hr = _signed_hresult(_method(enumerator, 4, ctypes.c_long, ctypes.c_int, ctypes.c_int,
                                 ctypes.POINTER(ctypes.c_void_p))(
        enumerator, flow, role, ctypes.byref(device)))
    if hr < 0:
        return ""
    try:
        return _device_id(com, device)
    finally:
        _release(device)


def all_endpoints():
    """Every render/capture endpoint in every state, with the roles assigned to each.

    Each item: id, name, flow (output / input), state (active / unplugged /
    disabled / notpresent), containerId, enumerator, bluetooth, deviceName,
    defaultRoles.  Only active endpoints can hold default roles.
    """
    with _Com() as com:
        enumerator = _enumerator(com)
        try:
            defaults = {(flow, role): _default_id(com, enumerator, flow, role)
                        for flow in (E_RENDER, E_CAPTURE) for role in ROLES}
            output = []
            for flow, flow_name in ((E_RENDER, "output"), (E_CAPTURE, "input")):
                collection = ctypes.c_void_p()
                try:
                    _check(_method(enumerator, 3, ctypes.c_long, ctypes.c_int, wintypes.DWORD,
                                   ctypes.POINTER(ctypes.c_void_p))(
                        enumerator, flow, DEVICE_STATEMASK_ALL, ctypes.byref(collection)),
                        "枚举声音设备")
                    count = wintypes.UINT()
                    _check(_method(collection, 3, ctypes.c_long, ctypes.POINTER(wintypes.UINT))(
                        collection, ctypes.byref(count)), "读取声音设备数量")
                    for index in range(count.value):
                        device = ctypes.c_void_p()
                        try:
                            _check(_method(collection, 4, ctypes.c_long, wintypes.UINT,
                                           ctypes.POINTER(ctypes.c_void_p))(
                                collection, index, ctypes.byref(device)), "读取声音设备")
                            ident = _device_id(com, device)
                            props = _properties(com, device)
                            state = _device_state(device)
                            output.append({
                                "id": ident, "name": props["name"] or ident, "flow": flow_name, "state": state,
                                "containerId": props["containerId"], "enumerator": props["enumerator"],
                                "bluetooth": props["enumerator"] in BLUETOOTH_ENUMERATORS,
                                "deviceName": props["deviceName"] or props["name"] or ident,
                                "defaultRoles": [ROLE_NAMES[role] for role in ROLES
                                                 if state == "active" and defaults[(flow, role)] == ident]})
                        finally:
                            _release(device)
                finally:
                    _release(collection)
            return output
        finally:
            _release(enumerator)


def endpoint_state(endpoint) -> str:
    """端点状态；没带 state 的旧数据当 active。"""
    return endpoint.get("state") or "active"


def bluetooth_seems_on(endpoints) -> bool:
    """没有 Radio 状态时的推断：有任何蓝牙端点是 active / unplugged，蓝牙栈就在。"""
    return any(item.get("bluetooth") and endpoint_state(item) in ("active", "unplugged") for item in endpoints)


def visible_endpoints(endpoints, bluetooth_on=None):
    """What the panel may offer: every active endpoint plus non-active Bluetooth endpoints.

    Bluetooth endpoints are grouped by (containerId, flow).  A group that has an
    active or unplugged endpoint hides its notpresent ghosts (left by an old
    adapter).  A group that is only notpresent is hidden while Bluetooth is on
    (unpaired / service removed) and kept as one entry while it is off, when
    real and removed devices cannot be told apart.  Disabled endpoints and
    non-Bluetooth inactive endpoints (empty jacks, HDAUDIO ghosts) are never
    offered.  Active endpoints keep enumeration order; the others follow,
    sorted by flow and name.
    """
    endpoints = list(endpoints)
    if bluetooth_on is None:
        bluetooth_on = bluetooth_seems_on(endpoints)
    groups = {}
    for item in endpoints:
        if item.get("bluetooth"):
            groups.setdefault((item.get("containerId") or item["id"], item["flow"]), []).append(item)
    active, inactive = [], []
    for item in endpoints:
        state = endpoint_state(item)
        if state == "active":
            active.append(item)
            continue
        if not item.get("bluetooth") or state == "disabled":
            continue
        if state == "unplugged":
            inactive.append(item)
            continue
        group = groups[(item.get("containerId") or item["id"], item["flow"])]
        if bluetooth_on or any(endpoint_state(other) in ("active", "unplugged") for other in group):
            continue
        # 代表条目：读得到名字的优先；输出优先 A2DP（BTHENUM），免提的输出端点只是老系统留下的
        ghosts = [other for other in group if endpoint_state(other) == "notpresent"]
        ghosts.sort(key=lambda other: (not other.get("name") or other["name"] == other["id"],
                                       item["flow"] == "output" and other.get("enumerator") != "BTHENUM"))
        if item is ghosts[0]:
            inactive.append(item)
    inactive.sort(key=lambda item: (item["flow"], str(item.get("name") or "")))
    return active + inactive


def endpoint_catalog(bluetooth_on=None):
    """Endpoints for the panel: see ``visible_endpoints``."""
    return visible_endpoints(all_endpoints(), bluetooth_on)


def active_endpoints():
    return [item for item in all_endpoints() if endpoint_state(item) == "active"]


def default_endpoints():
    catalog = active_endpoints()
    result = {"output": None, "input": None}
    for flow in result:
        matches = [item for item in catalog if item["flow"] == flow and "multimedia" in item["defaultRoles"]]
        result[flow] = dict(matches[0]) if matches else None
    return result


def set_default_roles(endpoint_id: str, flow: str, roles=ROLES):
    """Set and verify one active endpoint for the requested system roles."""
    endpoint_id = str(endpoint_id or "")
    flow_value = E_RENDER if flow == "output" else E_CAPTURE if flow == "input" else None
    if flow_value is None:
        raise ValueError("flow must be output or input")
    roles = tuple(int(role) for role in roles)
    if not endpoint_id or any(role not in ROLES for role in roles):
        raise ValueError("invalid endpoint or role")
    active = {item["id"]: item for item in active_endpoints() if item["flow"] == flow}
    if endpoint_id not in active:
        raise OSError("目标声音设备当前不可用，未切换")
    with _Com() as com:
        policy = com.create(CLSID_POLICY_CONFIG_CLIENT, IID_IPOLICY_CONFIG, "创建声音策略控制器")
        try:
            set_default = _method(policy, 13, ctypes.c_long, ctypes.c_wchar_p, ctypes.c_int)
            for role in roles:
                _check(set_default(policy, endpoint_id, role), f"设置{ROLE_NAMES[role]}默认设备")
        finally:
            _release(policy)
        enumerator = _enumerator(com)
        try:
            actual = {role: _default_id(com, enumerator, flow_value, role) for role in roles}
        finally:
            _release(enumerator)
    failed = [ROLE_NAMES[role] for role, ident in actual.items() if ident != endpoint_id]
    if failed:
        raise OSError(f"系统没有确认默认设备切换：{', '.join(failed)}")
    return active[endpoint_id]


def restore_roles(assignments):
    """Best-effort rollback map of {(flow, role): endpoint_id}."""
    errors = []
    for (flow, role), endpoint_id in assignments.items():
        if not endpoint_id:
            continue
        try:
            set_default_roles(endpoint_id, flow, (role,))
        except Exception as error:
            errors.append(f"{flow}/{ROLE_NAMES.get(role, role)}: {error}")
    return errors


def role_assignments():
    assignments = {}
    for item in active_endpoints():
        for role_name in item["defaultRoles"]:
            assignments[(item["flow"], next(role for role, name in ROLE_NAMES.items() if name == role_name))] = item["id"]
    return assignments


def _hresult_text(hr) -> str:
    return f"HRESULT 0x{int(hr) & 0xFFFFFFFF:08X}"


def _get_device(enumerator, device_id: str, operation: str):
    device = ctypes.c_void_p()
    hr = _signed_hresult(_method(enumerator, 5, ctypes.c_long, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_void_p))(
        enumerator, device_id, ctypes.byref(device)))
    if hr < 0 or not device:
        raise EndpointNotReady(f"{operation}失败：{_hresult_text(hr)}")
    return device


def _activate(device, iid, operation: str):
    result = ctypes.c_void_p()
    hr = _signed_hresult(_method(device, 3, ctypes.c_long, ctypes.POINTER(GUID), wintypes.DWORD, ctypes.c_void_p,
                                 ctypes.POINTER(ctypes.c_void_p))(
        device, ctypes.byref(iid), CLSCTX_ALL, None, ctypes.byref(result)))
    if hr < 0 or not result:
        raise EndpointNotReady(f"{operation}失败：{_hresult_text(hr)}")
    return result


def reconnect_endpoint(endpoint_id: str):
    """Ask the Bluetooth audio driver behind one endpoint to connect its device.

    Raises EndpointNotReady when the KS filter cannot be reached (radio off,
    device not paired on the current adapter), OSError when the driver refuses
    the request.  Returning only means the attempt was accepted; the caller
    waits for the endpoint to become active.
    """
    endpoint_id = str(endpoint_id or "")
    if not endpoint_id:
        raise ValueError("invalid endpoint")
    with _Com() as com:
        enumerator = _enumerator(com)
        objects = []
        try:
            device = _get_device(enumerator, endpoint_id, "打开蓝牙声音端点")
            objects.append(device)
            topology = _activate(device, IID_IDEVICE_TOPOLOGY, "读取蓝牙声音端点拓扑")
            objects.append(topology)
            connector = ctypes.c_void_p()
            hr = _signed_hresult(_method(topology, 4, ctypes.c_long, wintypes.UINT, ctypes.POINTER(ctypes.c_void_p))(
                topology, 0, ctypes.byref(connector)))
            if hr < 0 or not connector:
                raise EndpointNotReady(f"读取蓝牙声音端点连接器失败：{_hresult_text(hr)}")
            objects.append(connector)
            raw = ctypes.c_void_p()
            hr = _signed_hresult(_method(connector, 10, ctypes.c_long, ctypes.POINTER(ctypes.c_void_p))(
                connector, ctypes.byref(raw)))
            if hr < 0 or not raw:
                raise EndpointNotReady(f"查找蓝牙声音驱动失败：{_hresult_text(hr)}")
            try:
                filter_id = ctypes.cast(raw, ctypes.c_wchar_p).value or ""
            finally:
                com.ole32.CoTaskMemFree(raw)
            filter_device = _get_device(enumerator, filter_id, "打开蓝牙声音驱动")
            objects.append(filter_device)
            control = _activate(filter_device, IID_IKS_CONTROL, "连接蓝牙声音驱动")
            objects.append(control)
            prop = KSPROPERTY(KSPROPSETID_BT_AUDIO, KSPROPERTY_ONESHOT_RECONNECT, KSPROPERTY_TYPE_GET)
            returned = wintypes.ULONG()
            _check(_method(control, 3, ctypes.c_long, ctypes.POINTER(KSPROPERTY), wintypes.ULONG, ctypes.c_void_p,
                           wintypes.ULONG, ctypes.POINTER(wintypes.ULONG))(
                control, ctypes.byref(prop), ctypes.sizeof(prop), None, 0, ctypes.byref(returned)),
                "请求蓝牙设备重新连接")
        finally:
            for item in reversed(objects):
                _release(item)
            _release(enumerator)
