@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting X-DM Discord Bot...
node src/index.js
pause
