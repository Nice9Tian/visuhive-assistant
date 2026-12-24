<#
  A 编译 —— 一键构建安装包

  1. 准备工具链（Rust / Node / mingw-w64 / NSIS，全部免管理员、装到当前用户目录）
  2. 准备内置 Python（shell\python312）
  3. 编译 Tauri 壳并打包
        优先走 tauri 自带的 NSIS 打包器；
        它失败时回退到 shell\installer\winauto.nsi 自己打包（不依赖 tauri 的网络缓存）
  4. 产物：build\WinAuto-Setup-<版本>.exe

  用法:
      powershell -ExecutionPolicy Bypass -File scripts\A-build.ps1
      powershell -ExecutionPolicy Bypass -File scripts\A-build.ps1 -SkipToolchain
      powershell -ExecutionPolicy Bypass -File scripts\A-build.ps1 -ForceNsisFallback
#>
[CmdletBinding()]
param(
    [switch]$SkipToolchain,
    [switch]$ForceNsisFallback,
    [string]$PythonSource,
    [string]$Version
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root    = Split-Path -Parent $PSScriptRoot
$Shell   = Join-Path $Root 'shell'
$Build   = Join-Path $Root 'build'
$Staging = Join-Path $Build 'staging'

$ToolsDir  = Join-Path $env:USERPROFILE 'tools'
$DevKitDir = Join-Path $ToolsDir 'w64devkit'
$CargoBin  = Join-Path $env:USERPROFILE '.cargo\bin'

$RustupUrl = 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-gnu/rustup-init.exe'
$DevKitUrl = 'https://github.com/skeeto/w64devkit/releases/download/v2.10.0/w64devkit-x64-2.10.0.7z.exe'
$NsisUrl   = 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3/nsis-3.zip'
$NodeIndex = 'https://nodejs.org/dist/index.json'

function Write-Step([string]$text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Write-Info([string]$text) { Write-Host "    $text" -ForegroundColor DarkGray }

# ---------------------------------------------------------------- 工具查找

function Get-NodeDir {
    $local = Get-ChildItem $ToolsDir -Directory -Filter 'node-v*-win-x64' -ErrorAction SilentlyContinue |
             Sort-Object Name -Descending | Select-Object -First 1
    if ($local) { return $local.FullName }
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) { return (Split-Path -Parent $cmd.Source) }
    return $null
}

function Get-MakeNsis {
    $hit = Get-ChildItem -Path $ToolsDir -Filter 'makensis.exe' -Recurse -ErrorAction SilentlyContinue |
           Where-Object { $_.DirectoryName -like '*\Bin' } | Select-Object -First 1
    if ($hit) { return $hit.FullName }
    $cmd = Get-Command makensis.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Test-Msvc {
    # 有 MSVC 就用官方推荐的工具链；没有就用 GNU（免管理员）
    if (Get-Command cl.exe -ErrorAction SilentlyContinue) { return $true }
    return (Test-Path 'C:\Program Files*\Microsoft Visual Studio\*\*\VC\Tools\MSVC')
}

# ---------------------------------------------------------------- 工具链

function Install-Toolchain {
    New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
    $tmp = Join-Path $env:TEMP 'winauto-build'
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null

    if (-not (Test-Path (Join-Path $CargoBin 'cargo.exe'))) {
        Write-Step ' 安装 Rust'
        $init = Join-Path $tmp 'rustup-init.exe'
        Invoke-WebRequest -UseBasicParsing -Uri $RustupUrl -OutFile $init -TimeoutSec 600
        $hostArg = if (Test-Msvc) { 'x86_64-pc-windows-msvc' } else { 'x86_64-pc-windows-gnu' }
        Write-Info "宿主目标: $hostArg"
        & $init -y --default-host $hostArg --default-toolchain stable --profile minimal | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'rustup 安装失败' }
    } else { Write-Info 'Rust 已就绪' }

    # GNU 工具链需要 gcc / ld / windres；MSVC 下不需要
    if (-not (Test-Msvc) -and -not (Test-Path (Join-Path $DevKitDir 'bin\gcc.exe'))) {
        Write-Step ' 安装 w64devkit (mingw-w64)'
        $sfx = Join-Path $tmp 'w64devkit.exe'
        Invoke-WebRequest -UseBasicParsing -Uri $DevKitUrl -OutFile $sfx -TimeoutSec 1800
        & $sfx -y "-o$ToolsDir" | Out-Null
        if (-not (Test-Path (Join-Path $DevKitDir 'bin\gcc.exe'))) { throw 'w64devkit 解压失败' }
    }

    if (-not (Get-NodeDir)) {
        Write-Step ' 安装 Node (便携版)'
        $lts = (Invoke-RestMethod -UseBasicParsing $NodeIndex -TimeoutSec 120 |
                Where-Object { $_.lts } | Select-Object -First 1).version
        Write-Info "版本 $lts"
        $zip = Join-Path $tmp 'node.zip'
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$lts/node-$lts-win-x64.zip" -OutFile $zip -TimeoutSec 1800
        Expand-Archive -Path $zip -DestinationPath $ToolsDir -Force
        if (-not (Get-NodeDir)) { throw 'Node 安装失败' }
    } else { Write-Info 'Node 已就绪' }

    if (-not (Get-MakeNsis)) {
        Write-Step ' 安装 NSIS'
        $zip = Join-Path $tmp 'nsis.zip'
        Invoke-WebRequest -UseBasicParsing -Uri $NsisUrl -OutFile $zip -TimeoutSec 900
        Expand-Archive -Path $zip -DestinationPath $ToolsDir -Force
        if (-not (Get-MakeNsis)) { throw 'NSIS 安装失败' }
    } else { Write-Info 'NSIS 已就绪' }
}

function Repair-LibGccEh {
    # w64devkit 的 gcc 把异常处理编进了 libgcc.a，没有单独的 libgcc_eh.a，
    # 而 rustc 链接时固定会传 -lgcc_eh。放一个空归档进去即可满足链接器。
    $gccLib = Get-ChildItem -Path (Join-Path $DevKitDir 'lib\gcc\x86_64-w64-mingw32') -Directory -ErrorAction SilentlyContinue |
              Select-Object -First 1
    if (-not $gccLib) { return }
    $stub = Join-Path $gccLib.FullName 'libgcc_eh.a'
    if (Test-Path $stub) { return }
    Write-Info "创建链接器占位库 $stub"
    & (Join-Path $DevKitDir 'bin\ar.exe') rcs $stub
}

# ---------------------------------------------------------------- 主流程

if (-not $SkipToolchain) { Install-Toolchain }

$nodeDir = Get-NodeDir
if (-not $nodeDir) { throw '找不到 Node，请去掉 -SkipToolchain 重跑' }
$env:PATH = "$nodeDir;$CargoBin;$(Join-Path $DevKitDir 'bin');$env:PATH"
if (-not (Test-Msvc)) { Repair-LibGccEh }

if (-not $Version) {
    # 不用 ConvertFrom-Json：PowerShell 5.1 的实现对这份配置会抛 ArgumentException
    $confText = Get-Content (Join-Path $Shell 'src-tauri\tauri.conf.json') -Raw
    $m = [regex]::Match($confText, '"version"\s*:\s*"([^"]+)"')
    if (-not $m.Success) { throw '无法从 tauri.conf.json 读取版本号' }
    $Version = $m.Groups[1].Value
}
Write-Info "版本: $Version"

Write-Step ' 准备内置 Python'
$prep = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Shell 'scripts\prepare-python.ps1'))
if ($PythonSource) { $prep += @('-Source', $PythonSource) }
& powershell @prep
if ($LASTEXITCODE -ne 0) { throw 'prepare-python.ps1 失败' }

Write-Step ' 安装前端依赖'
Push-Location $Shell
try {
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm install 失败' }
} finally { Pop-Location }

New-Item -ItemType Directory -Force -Path $Build | Out-Null
$setup = Join-Path $Build "WinAuto-Setup-$Version.exe"
if (Test-Path $setup) { Remove-Item $setup -Force }

$bundled = $null
if (-not $ForceNsisFallback) {
    Write-Step ' 编译并打包（tauri 打包器）'
    Push-Location $Shell
    try {
        & npm run build
        $rc = $LASTEXITCODE
    } finally { Pop-Location }
    if ($rc -eq 0) {
        $bundled = Get-ChildItem (Join-Path $Shell 'src-tauri\target\release\bundle') -Recurse -Filter '*-setup.exe' -ErrorAction SilentlyContinue |
                   Sort-Object LastWriteTime -Descending | Select-Object -First 1
    }
    if (-not $bundled) {
        Write-Info 'tauri 打包器未产出安装包，回退到 shell\installer\winauto.nsi'
    }
}

if ($bundled) {
    Copy-Item $bundled.FullName $setup -Force
} else {
    Write-Step ' 编译（不打包）'
    Push-Location $Shell
    try {
        & npx tauri build --no-bundle
        if ($LASTEXITCODE -ne 0) { throw 'tauri build --no-bundle 失败' }
    } finally { Pop-Location }

    $rel = Join-Path $Shell 'src-tauri\target\release'
    $exe = Join-Path $rel 'winauto.exe'
    if (-not (Test-Path $exe)) { throw "未找到编译产物: $exe" }
    Write-Info ("winauto.exe  {0:N1} MB" -f ((Get-Item $exe).Length / 1MB))

    Write-Step ' 收集安装包内容'
    if (Test-Path $Staging) { Remove-Item $Staging -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $Staging | Out-Null
    Copy-Item $exe (Join-Path $Staging 'winauto.exe')
    # GNU 构建需要随包分发；MSVC 构建没有这个文件
    $loader = Join-Path $rel 'WebView2Loader.dll'
    if (Test-Path $loader) { Copy-Item $loader (Join-Path $Staging 'WebView2Loader.dll') }
    Copy-Item (Join-Path $Shell 'python312') (Join-Path $Staging 'python312') -Recurse -Force

    Write-Step ' 生成安装包（NSIS）'
    $makensis = Get-MakeNsis
    if (-not $makensis) { throw '找不到 makensis.exe' }
    & $makensis "/DVERSION=$Version" "/DSRCDIR=$Staging" (Join-Path $Shell 'installer\winauto.nsi')
    if ($LASTEXITCODE -ne 0) { throw 'makensis 失败' }
}

if (-not (Test-Path $setup)) { throw "未找到安装包: $setup" }

Write-Host ''
Write-Host '构建完成' -ForegroundColor Green
Write-Host ("  安装包: {0}  ({1:N1} MB)" -f $setup, ((Get-Item $setup).Length / 1MB))
Write-Host '  下一步: scripts\B-安装.cmd  （无头安装并创建桌面快捷方式）'
