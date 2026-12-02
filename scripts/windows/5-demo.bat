@echo off
cd /d "%~dp0..\..\contracts"
call forge build
cd /d "%~dp0..\..\bot"
if not exist node_modules call npm install --silent
node demo.mjs
pause
