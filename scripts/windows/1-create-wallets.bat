@echo off
cd /d "%~dp0..\..\bot"
echo Installing (first time only)...
call npm install --silent || goto :fail
node setup.mjs || goto :fail
pause
exit /b 0
:fail
echo Something failed: read the message above. Node.js must be installed (nodejs.org).
pause
exit /b 1
