@echo off
rem Double-click to start ShipGate (needs Node.js 18+).
node "%~dp0bin\shipgate.js" %*
if errorlevel 1 pause
