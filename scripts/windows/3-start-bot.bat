@echo off
cd /d "%~dp0..\..\bot"
if not exist node_modules call npm install --silent
echo Olympus bot (keeper + agent). Close this window to stop it.
node bot.mjs both
pause
