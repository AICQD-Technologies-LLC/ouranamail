@echo off
setlocal
title OuranaMail
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [OuranaMail] Node.js was not found on your PC.
  echo Please install Node.js 24 LTS from: https://nodejs.org/
  echo Then double-click start-windows.bat again.
  echo.
  pause
  exit /b 1
)

node scripts\launch.mjs %*
if errorlevel 1 (
  echo.
  echo [OuranaMail] Exited with an error. Press any key to close.
  pause
)
