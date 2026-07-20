@echo off
REM Double-click launcher: compiles the desktop app, then opens it.
title Twitch Instance Manager

cd /d "%~dp0apps\desktop"

echo Building...
call npm run build
if errorlevel 1 (
  echo.
  echo Build failed. Leaving this window open so you can read the error.
  pause
  exit /b 1
)

echo Starting...
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0apps\desktop"
exit /b 0
