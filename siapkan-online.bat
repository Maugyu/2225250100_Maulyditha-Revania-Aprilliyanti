@echo off
rem Menyiapkan versi online: tabel dan akun di Neon, lalu menyalin variabel untuk Netlify.
title JelajahGaris - penyiapan online
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js belum terpasang. Pasang dari https://nodejs.org lalu ulangi.
  pause
  exit /b 1
)
if not exist "node_modules\pg" call npm install --no-audit --no-fund
node server\setup-online.mjs
pause
