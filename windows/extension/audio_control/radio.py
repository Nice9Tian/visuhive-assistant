"""Windows Bluetooth radio state through the WinRT Radio API.

Windows PowerShell 5.1 provides the desktop WinRT projection that PowerShell 7
does not.  It is launched hidden, with a fixed encoded script and no shell or
user-controlled source text.
"""
from __future__ import annotations

import base64
import json
import os
import subprocess


def _hidden_process_kwargs():
    kwargs = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    if os.name == "nt":
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = subprocess.SW_HIDE
        kwargs["startupinfo"] = startup
    return kwargs


def _script(target=None):
    set_block = ""
    if target in ("On", "Off"):
        set_block = f"""
$access = Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])
if ($access.ToString() -ne 'Allowed') {{ throw "蓝牙控制权限被系统拒绝：$access" }}
foreach ($radio in $bluetooth) {{
  $accepted = Await ($radio.SetStateAsync([Windows.Devices.Radios.RadioState]::{target})) ([Windows.Devices.Radios.RadioAccessStatus])
  if ($accepted.ToString() -ne 'Allowed') {{ throw "蓝牙状态请求被系统拒绝：$accepted" }}
}}
$deadline = [DateTime]::UtcNow.AddSeconds(5)
while ([DateTime]::UtcNow -lt $deadline -and @($bluetooth | Where-Object {{ $_.State.ToString() -ne '{target}' }}).Count) {{ Start-Sleep -Milliseconds 100 }}
if (@($bluetooth | Where-Object {{ $_.State.ToString() -ne '{target}' }}).Count) {{ throw '蓝牙状态未在限定时间内生效' }}
"""
    return f"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$null = [Windows.Devices.Radios.Radio,Windows.System.Devices,ContentType=WindowsRuntime]
Add-Type -AssemblyName System.Runtime.WindowsRuntime
function Await($operation, [Type]$resultType) {{
  $method = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object {{ $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 }} |
    Select-Object -First 1
  $task = $method.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $task.Wait()
  return $task.Result
}}
$listType = [System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]]
$radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) $listType
$bluetooth = @($radios | Where-Object {{ $_.Kind.ToString() -eq 'Bluetooth' }})
if (-not $bluetooth.Count) {{ throw '系统没有提供可控制的蓝牙 Radio' }}
{set_block}
@($bluetooth | ForEach-Object {{ [pscustomobject]@{{ name=$_.Name; state=$_.State.ToString() }} }}) | ConvertTo-Json -Compress
"""


def _run(target=None):
    if os.name != "nt":
        raise OSError("蓝牙控制仅支持 Windows")
    encoded = base64.b64encode(_script(target).encode("utf-16le")).decode("ascii")
    result = subprocess.run(
        ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        capture_output=True, encoding="utf-8", errors="replace", timeout=15, check=False,
        **_hidden_process_kwargs(),
    )
    if result.returncode:
        detail = (result.stderr or result.stdout).strip().splitlines()
        raise OSError(detail[-1] if detail else "蓝牙状态读取失败")
    try:
        raw = json.loads(result.stdout.strip())
    except (ValueError, TypeError):
        raise OSError("蓝牙服务返回了无法识别的数据") from None
    radios = raw if isinstance(raw, list) else [raw]
    if not radios or any(not isinstance(item, dict) or item.get("state") not in ("On", "Off", "Disabled", "Unknown")
                         for item in radios):
        raise OSError("蓝牙服务返回了无效状态")
    states = {item["state"] for item in radios}
    return {"available": True, "state": states.pop() if len(states) == 1 else "Mixed", "radios": radios}


def status():
    return _run()


def set_enabled(enabled):
    return _run("On" if bool(enabled) else "Off")


def toggle():
    current = status()
    return set_enabled(current["state"] != "On")
