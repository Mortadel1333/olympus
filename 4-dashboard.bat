@echo off
cd /d "%~dp0bot"
if not exist node_modules call npm install --silent
node dashboard.mjs --open
pause
