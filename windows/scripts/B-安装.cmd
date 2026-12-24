@echo off
chcp 65001 >nul
title B 无头安装 - 自动化工具
echo ============================================
echo   B 无头安装：静默安装 + 创建桌面快捷方式
echo ============================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0B-install.ps1" %*
set RC=%ERRORLEVEL%
echo.
if %RC% NEQ 0 (
  echo [失败] 安装未完成，错误码 %RC%
) else (
  echo [完成] 已安装并创建桌面快捷方式
)
pause
exit /b %RC%
