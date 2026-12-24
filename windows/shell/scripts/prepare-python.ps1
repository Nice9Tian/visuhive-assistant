# 把一份完整的 CPython 3.12（带 venv 和 pip）复制到 shell\python312，供打包进安装包。
# 去掉文档、tcl/tkinter、IDLE 等用不到的部分。
#
# -Source 不给、或者给的路径不存在时，自动从 NuGet 下载官方的 CPython 包
# （本体就是个 zip，带 pip/venv/ensurepip，免安装、免管理员权限）。
# 这样任何机器 clone 下来都能打包，不再依赖某台机器上的本地目录。
param(
    [string]$Source,
    [string]$PythonVersion = "3.12.10"
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$dest = Join-Path $PSScriptRoot "..\python312"

function Get-PythonFromNuGet([string]$version) {
    $cache = Join-Path $env:LOCALAPPDATA "WinAuto\build\python-$version"
    if (Test-Path (Join-Path $cache "python.exe")) { return $cache }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) "winauto-python-$version"
    if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null

    $zip = Join-Path $tmp "python.zip"
    $url = "https://www.nuget.org/api/v2/package/python/$version"
    Write-Host "正在下载 CPython $version（NuGet）..."
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 900 -Uri $url -OutFile $zip

    Expand-Archive -Path $zip -DestinationPath (Join-Path $tmp "x") -Force
    New-Item -ItemType Directory -Force -Path (Split-Path $cache) | Out-Null
    if (Test-Path $cache) { Remove-Item $cache -Recurse -Force }
    # NuGet 包里的 tools\ 就是完整的 CPython
    Move-Item (Join-Path $tmp "x\tools") $cache
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    return $cache
}

if (-not $Source -or -not (Test-Path (Join-Path $Source "python.exe"))) {
    if ($Source) { Write-Host "指定的 -Source 不可用：$Source，改从 NuGet 获取" }
    $Source = Get-PythonFromNuGet $PythonVersion
}

if (-not (Test-Path (Join-Path $Source "python.exe"))) { throw "找不到 $Source\python.exe" }
Write-Host "源: $Source"

robocopy $Source $dest /MIR /NFL /NDL /NJH /NJS /NP `
    /XD "$Source\Doc" "$Source\tcl" "$Source\Lib\test" "$Source\Lib\idlelib" "$Source\Lib\tkinter" "$Source\Lib\turtledemo" __pycache__ | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy 失败，退出码 $LASTEXITCODE" }

& "$dest\python.exe" -c "import sys, venv, ensurepip; print('python ok', sys.version.split()[0])"
