@echo off
cd /d "%~dp0"
if not exist "node_modules" (
  echo Dang cai dat thu vien...
  call npm install
)
if not exist "dist\server.mjs" (
  echo Dang dong goi ban web production...
  call npm run build
)
set NODE_ENV=production
echo Dang khoi chay Ran Cute Auto tai http://localhost:3000
node dist\server.mjs
pause
