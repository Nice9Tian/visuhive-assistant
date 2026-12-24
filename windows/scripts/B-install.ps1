<#
  B 无头安装 —— 静默安装并创建桌面快捷方式

  当前用户安装，不需要管理员权限，全程无窗口、无交互，
  结束后校验主程序和桌面快捷方式是否就位。

  同时兼容两种安装包：
    * tauri 打包器产出的  WinAuto_<版本>_x64-setup.exe
    * 本仓库 shell\installer\winauto.nsi 产出的 WinAuto-Setup-<版本>.exe

  用法:
      powershell -ExecutionPolicy Bypass -File scripts\B-install.ps1
      powershell -ExecutionPolicy Bypass -File scripts\B-install.ps1 -Setup <安装包路径>
      powershell -ExecutionPolicy Bypass -File scripts\B-install.ps1 -InstallDir D:\WinAuto
      powershell -ExecutionPolicy Bypass -File scripts\B-install.ps1 -Launch
      powershell -ExecutionPolicy Bypass -File scripts\B-install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$Setup,
    [string]$InstallDir,
    [switch]$Launch,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$Root    = Split-Path -Parent $PSScriptRoot
$Build   = Join-Path $Root 'build'
$AppName = '自动化工具'
$ShortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) "$AppName.lnk"

# 两种安装包会写不同的卸载注册表项
$UninstallKeys = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WinAuto',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.nice9tian.winauto'
)

function Write-Step([string]$text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Write-Info([string]$text) { Write-Host "    $text" -ForegroundColor DarkGray }

function Get-Installed {
    foreach ($k in $UninstallKeys) {
        $p = Get-ItemProperty $k -ErrorAction SilentlyContinue
        # tauri 打包器写的 InstallLocation 带引号
        $loc = if ($p) { "$($p.InstallLocation)" -replace '^"|"$', '' } else { '' }
        if ($loc -and (Test-Path (Join-Path $loc 'winauto.exe'))) {
            return [pscustomobject]@{ Dir = $loc; Uninstall = $p.UninstallString; Key = $k }
        }
    }
    foreach ($d in @((Join-Path $env:LOCALAPPDATA 'Programs\WinAuto'), (Join-Path $env:LOCALAPPDATA 'WinAuto'))) {
        if (Test-Path (Join-Path $d 'winauto.exe')) {
            return [pscustomobject]@{ Dir = $d; Uninstall = (Join-Path $d 'Uninstall.exe'); Key = $null }
        }
    }
    return $null
}

# ------------------------------------------------------------------ 卸载

if ($Uninstall) {
    $cur = Get-Installed
    if (-not $cur) { Write-Host '未检测到已安装的版本'; exit 0 }
    Write-Step ' 静默卸载'
    $exe = $cur.Uninstall -replace '^"|"$', ''
    Start-Process -FilePath $exe -ArgumentList '/S' -Wait
    Start-Sleep -Milliseconds 1500
    if (Test-Path $ShortcutPath) { Remove-Item $ShortcutPath -Force -ErrorAction SilentlyContinue }
    Write-Host '已卸载' -ForegroundColor Green
    exit 0
}

# ------------------------------------------------------------ 定位安装包

if (-not $Setup) {
    $Setup = Get-ChildItem -Path $Build -Filter '*Setup*.exe' -ErrorAction SilentlyContinue |
             Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $Setup -or -not (Test-Path $Setup)) {
    throw '未找到安装包。请先运行 scripts\A-编译.cmd，或用 -Setup 指定路径。'
}

Write-Step ' 无头安装'
Write-Info "安装包: $Setup"

$arguments = @('/S')
if (-not $InstallDir) {
    # tauri 打包器的默认安装目录是 %LOCALAPPDATA%\WinAuto，正好是运行时目录（app\、venv\、logs\），
    # 卸载时会连带删掉；固定装到 README 约定的 %LOCALAPPDATA%\Programs\WinAuto
    $InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\WinAuto'
}
if ($InstallDir) {
    # NSIS 要求 /D 是最后一个参数，且路径不能加引号
    $arguments += "/D=$InstallDir"
}

$proc = Start-Process -FilePath $Setup -ArgumentList $arguments -Wait -PassThru
if ($proc.ExitCode -ne 0) { throw "安装程序返回错误码 $($proc.ExitCode)" }

# 静默模式下写注册表可能比进程退出稍晚
Start-Sleep -Milliseconds 1000

# -------------------------------------------------------------- 校验结果

$cur = Get-Installed
if (-not $cur) { throw '安装后未找到主程序' }
$exe = Join-Path $cur.Dir 'winauto.exe'
Write-Info "安装目录: $($cur.Dir)"

Write-Step ' 检查桌面快捷方式'
$shell = New-Object -ComObject WScript.Shell
if (-not (Test-Path $ShortcutPath)) {
    Write-Info '安装包未创建，改由脚本补建'
}
$lnk = $shell.CreateShortcut($ShortcutPath)
if ($lnk.TargetPath -ne $exe) {
    $lnk.TargetPath       = $exe
    $lnk.WorkingDirectory = $cur.Dir
    $lnk.IconLocation     = "$exe,0"
    $lnk.Description      = $AppName
    $lnk.Save()
}
Write-Info "桌面快捷方式: $ShortcutPath -> $($shell.CreateShortcut($ShortcutPath).TargetPath)"

Write-Host ''
Write-Host '安装完成' -ForegroundColor Green
Write-Host "  程序: $exe"
Write-Host "  快捷方式: $ShortcutPath"
Write-Host '  卸载: powershell -ExecutionPolicy Bypass -File scripts\B-install.ps1 -Uninstall'

if ($Launch) {
    Write-Step ' 启动程序'
    Start-Process -FilePath $exe
}
