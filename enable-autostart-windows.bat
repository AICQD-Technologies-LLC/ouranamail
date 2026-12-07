@echo off
setlocal
title Enable OuranaMail Auto-Start
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [OuranaMail] Node.js was not found on your PC.
  echo Install Node.js 24 LTS from https://nodejs.org/ and try again.
  pause
  exit /b 1
)

node scripts\launch.mjs service install
echo.
pause
