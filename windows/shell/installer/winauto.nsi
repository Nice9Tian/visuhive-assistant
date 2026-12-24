; WinAuto 安装脚本（当前用户安装，无需管理员权限）
;
; 这是 tauri 自带 NSIS 打包器之外的一条独立打包路径。用它的理由：
;   * tauri 的打包器会把 NSIS 下载并解压到 %LOCALAPPDATA%\tauri，在受限或离线
;     环境里会失败（跨卷重命名、无网络），构建不可复现；
;   * 这里的 NSIS 由构建脚本显式提供，产物只依赖已编译的 exe 和 python312。
; 正常机器上两条路径都能出包，A-build.ps1 会优先用 tauri 的，失败时回退到这里。
;
; 交互安装： WinAuto-Setup-<版本>.exe
; 无头安装： WinAuto-Setup-<版本>.exe /S
;            可选 /D=C:\自定义目录   （/D 必须是最后一个参数且不能加引号）
;            可选 /NODESKTOP        （不创建桌面快捷方式）
; 无头卸载： "%LOCALAPPDATA%\Programs\WinAuto\Uninstall.exe" /S

Unicode true

!ifndef VERSION
  !define VERSION "0.1.0"
!endif
!ifndef SRCDIR
  !define SRCDIR "..\..\build\staging"
!endif

!define APPNAME    "自动化工具"
!define APPKEY     "WinAuto"
!define PUBLISHER  "Nice9Tian"
!define EXENAME    "winauto.exe"
!define REGKEY     "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APPKEY}"

Name "${APPNAME}"
OutFile "..\..\build\WinAuto-Setup-${VERSION}.exe"
; 装到 Programs 子目录，与运行数据目录 %LOCALAPPDATA%\WinAuto 分开：
; 卸载时删安装目录不会连带删掉 venv、拉取的代码和日志。
InstallDir "$LOCALAPPDATA\Programs\WinAuto"
InstallDirRegKey HKCU "Software\${APPKEY}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show
BrandingText "${APPNAME} ${VERSION}"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName"     "${APPNAME}"
VIAddVersionKey /LANG=2052 "CompanyName"     "${PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APPNAME} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion"     "${VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion"  "${VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright"  "${PUBLISHER}"

!include "MUI2.nsh"
!include "FileFunc.nsh"

!define MUI_ICON   "..\src-tauri\icons\icon.ico"
!define MUI_UNICON "..\src-tauri\icons\icon.ico"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXENAME}"
!define MUI_FINISHPAGE_RUN_TEXT "立即运行 ${APPNAME}"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Var NoDesktop

Function .onInit
  StrCpy $NoDesktop "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/NODESKTOP" $R1
  ${IfNot} ${Errors}
    StrCpy $NoDesktop "1"
  ${EndIf}
FunctionEnd

Section "主程序" SecMain
  SectionIn RO

  ; 升级安装时先停掉正在运行的旧版本，否则文件被占用
  nsExec::Exec 'taskkill /IM "${EXENAME}" /F'
  Pop $0
  Sleep 300

  SetOutPath "$INSTDIR"
  SetOverwrite on
  File "${SRCDIR}\${EXENAME}"
  ; GNU 工具链链接不了 MSVC 格式的 WebView2LoaderStatic.lib，运行时动态加载这个 DLL。
  ; MSVC 构建产物里没有它，所以用 /nonfatal。
  File /nonfatal "${SRCDIR}\WebView2Loader.dll"

  ; 内置 Python：壳用它创建 venv（resource_dir 解析到 exe 同级）
  RMDir /r "$INSTDIR\python312"
  SetOutPath "$INSTDIR\python312"
  File /r "${SRCDIR}\python312\*.*"
  SetOutPath "$INSTDIR"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "Software\${APPKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\${APPKEY}" "Version"    "${VERSION}"

  WriteRegStr   HKCU "${REGKEY}" "DisplayName"     "${APPNAME}"
  WriteRegStr   HKCU "${REGKEY}" "DisplayVersion"  "${VERSION}"
  WriteRegStr   HKCU "${REGKEY}" "Publisher"       "${PUBLISHER}"
  WriteRegStr   HKCU "${REGKEY}" "DisplayIcon"     "$INSTDIR\${EXENAME}"
  WriteRegStr   HKCU "${REGKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr   HKCU "${REGKEY}" "UninstallString"      '"$INSTDIR\Uninstall.exe"'
  WriteRegStr   HKCU "${REGKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${REGKEY}" "NoRepair" 1

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${REGKEY}" "EstimatedSize" "$0"

  CreateDirectory "$SMPROGRAMS\${APPNAME}"
  CreateShortCut "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\${EXENAME}" 0
  CreateShortCut "$SMPROGRAMS\${APPNAME}\卸载 ${APPNAME}.lnk" "$INSTDIR\Uninstall.exe"
SectionEnd

Section "桌面快捷方式" SecDesktop
  ${If} $NoDesktop == "0"
    CreateShortCut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\${EXENAME}" "" "$INSTDIR\${EXENAME}" 0
  ${EndIf}
SectionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /IM "${EXENAME}" /F'
  Pop $0
  Sleep 300

  Delete "$DESKTOP\${APPNAME}.lnk"
  Delete "$SMPROGRAMS\${APPNAME}\${APPNAME}.lnk"
  Delete "$SMPROGRAMS\${APPNAME}\卸载 ${APPNAME}.lnk"
  RMDir  "$SMPROGRAMS\${APPNAME}"

  RMDir /r "$INSTDIR\python312"
  Delete "$INSTDIR\${EXENAME}"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  ; 运行时缓存（拉取的代码、venv、日志）清理；
  ; 用户数据在 %APPDATA%\WinAuto，保留。
  RMDir /r "$LOCALAPPDATA\${APPKEY}"

  DeleteRegKey HKCU "${REGKEY}"
  DeleteRegKey HKCU "Software\${APPKEY}"
SectionEnd
