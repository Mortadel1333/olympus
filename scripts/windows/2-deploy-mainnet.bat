@echo off
cd /d "%~dp0..\..\bot"
if not exist node_modules call npm install --silent
echo Deploying an Olympus vault on Elysium mainnet...
node deploy.mjs
pause
