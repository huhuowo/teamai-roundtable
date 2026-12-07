@echo off
if /i "%~1"=="auto" (
  node "%~dp0roundtable-auto.mjs" %*
  exit /b %errorlevel%
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0roundtable.ps1" %*
exit /b %errorlevel%
