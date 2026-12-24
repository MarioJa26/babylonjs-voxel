@echo off
rem Launch b102: builds the client on first run, starts the local server,
rem and opens the game in the browser. No CLI commands to type.
cd /d "%~dp0"
node scripts\launch.mjs
echo.
pause
