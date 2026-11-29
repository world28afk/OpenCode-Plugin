@echo off
rem oc-exit 一键彻底退出（双击运行；带参数时透传，例如 quit-opencode.cmd -DryRun）
setlocal
set "PS1=%~dp0quit-opencode.ps1"
if not exist "%PS1%" (
  echo [oc-exit] 找不到 %PS1%
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
set "RC=%ERRORLEVEL%"
if not "%~1"=="-DryRun" (
  echo.
  echo [oc-exit] 完成。日志: %TEMP%\oc-exit-quit.log
  timeout /t 3 >nul
)
exit /b %RC%
