@echo off
chcp 65001 >nul
title ULTIMATE PACK OPENER 12.3 - CARD FLIP & PACK SHOP WIFI SERVER
where node >nul 2>nul
if errorlevel 1 (
  echo Chua tim thay Node.js. Hay cai Node.js 18 tro len tu https://nodejs.org/ roi chay lai.
  pause
  exit /b 1
)
echo ==================================================
echo   ULTIMATE PACK OPENER 12.3 - CARD FLIP & PACK SHOP WIFI SERVER
echo ==================================================
echo.
echo Neu server UPO 10.0 cu dang mo, hay nhan Ctrl+C o cua so cu truoc.
echo PC va dien thoai phai cung mang Wi-Fi gia dinh.
echo Khi Windows Firewall hoi, chi cho phep mang Private.
echo Khong bat port forwarding tren router.
echo UPO 12.3: 6 pack / 384 the; 11 bac hiem; Card Flip 2.0; Legendary+ confetti; Pack Shop; save vault; Evolution 10 sao; ky nang; PvP, Co-op, Trading va Tournament Solo/Duo 16 nguoi; POWER 400.
echo Lich giai luu tai tournaments.v10.json trong thu muc nay.
echo.
start "UPO Server" /D "%~dp0" cmd /k node server.js
timeout /t 3 /nobreak >nul
start "" http://localhost:3000
echo.
echo UPO 12.3 da mo tren PC. Xem cua so UPO Server de lay dia chi LAN.
echo Nhap dia chi LAN do vao Chrome tren dien thoai, vi du http://192.168.1.5:3000
 echo.
pause
