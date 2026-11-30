@echo off
setlocal EnableExtensions
chcp 65001 >nul

set "PROJECT_DIR=%~dp0"
cd /d "%PROJECT_DIR%"
if errorlevel 1 (
  echo [ERROR] Failed to switch to project directory: %PROJECT_DIR%
  if not "%WIKI_LAUNCHER_NO_PAUSE%"=="1" pause
  exit /b 1
)

set "NODE_CMD=node"
if defined NODE_EXE set "NODE_CMD=%NODE_EXE%"

if exist "%NODE_CMD%" goto node_ready
where "%NODE_CMD%" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found [%NODE_CMD%]. Please install Node.js 22+ and add it to PATH.
  if not "%WIKI_LAUNCHER_NO_PAUSE%"=="1" pause
  exit /b 1
)

:node_ready
"%NODE_CMD%" "%PROJECT_DIR%scripts\launch-wiki-web.mjs" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [FAILED] Launcher exited with code %EXIT_CODE%. See error details above.
  if not "%WIKI_LAUNCHER_NO_PAUSE%"=="1" pause
  exit /b %EXIT_CODE%
)
exit /b 0
