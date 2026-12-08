@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PATH=d:\tools\node-v24;%USERPROFILE%\.local\bin;%PATH%"

if exist "%USERPROFILE%\.local\bin\openviking-server.exe" (
  curl -s --fail --max-time 1 -o nul "http://127.0.0.1:1933/health" >nul 2>&1
  if errorlevel 1 (
    echo Khoi dong OpenViking Server tai http://127.0.0.1:1933 ...
    start "OpenViking Server" /min cmd /c "openviking-server.exe --host 127.0.0.1 --port 1933 > "%USERPROFILE%\.openviking\server.stdout.log" 2> "%USERPROFILE%\.openviking\server.stderr.log""
  )
)

echo ==================================================
echo   NAM UYEN NOVEL STUDIO (Node v24 Portable)
echo ==================================================

d:\tools\node-v24\node.exe -v
if /i "%~1"=="sync" (
  echo [1/2] Dang dong bo 2 chieu voi d:\tieuthuyet ...
  d:\tools\node-v24\node.exe namuyen-bridge.mjs sync --root d:\tieuthuyet
  d:\tools\node-v24\node.exe namuyen-bridge.mjs lint
)

echo Khoi dong may chu tai http://localhost:3737 ...
start "" "http://localhost:3737"
d:\tools\node-v24\node.exe server.js
