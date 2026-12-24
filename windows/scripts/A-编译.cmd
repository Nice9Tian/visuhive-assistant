@echo off
chcp 65001 >nul
title A 编译 - 自动化工具
echo ============================================
echo   A 编译：构建壳并生成安装包
echo ============================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0A-build.ps1" %*
set RC=%ERRORLEVEL%
echo.
if %RC% NEQ 0 (
  echo [失败] 构建未完成，错误码 %RC%
) else (
  echo [完成] 安装包已生成在 build 目录
)
pause
exit /b %RC%
