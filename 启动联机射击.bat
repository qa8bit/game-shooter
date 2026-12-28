@echo off
setlocal
cd /d "%~dp0"
title 联机射击 v3

set "NODE_EXE="
where node >nul 2>nul && set "NODE_EXE=node"
if not defined NODE_EXE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE_EXE (
  echo 找不到 Node.js，请先安装 Node.js。
  pause
  exit /b 1
)

netstat -ano | findstr /C:":8081" | findstr /C:"LISTENING" >nul
if not errorlevel 1 (
  echo 服务器已经在运行，直接打开浏览器。
  start "" "http://127.0.0.1:8081"
  exit /b 0
)

echo 正在启动联机射击服务器...
echo 地址：http://127.0.0.1:8081
echo 关闭本窗口即可停止服务器。
echo.

if not "%SHOOTER_NO_BROWSER%"=="1" start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 60;$i++){try{$c=New-Object Net.Sockets.TcpClient;$c.Connect('127.0.0.1',8081);$c.Close();Start-Process 'http://127.0.0.1:8081';break}catch{Start-Sleep -Milliseconds 250}}"

"%NODE_EXE%" server.js

echo.
echo 服务器已停止。
pause