@echo off
setlocal
title Disable OuranaMail Auto-Start
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [OuranaMail] Node.js was not found on your PC.
  pause
  exit /b 1
)

node scripts\launch.mjs service uninstall
echo.
pause
