@echo off
chcp 65001 >nul 2>&1
title Image Workbench

cd /d "%~dp0"

echo.
echo  ====================================================
echo        Wanxiang Image Studio
echo  ====================================================
echo.

:: Check Node.js
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo  [ERROR] Node.js not found. Please install it first.
    echo  Download: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

:: Install dependencies on first run
if not exist "node_modules\express" (
    echo  [INFO] First run - installing dependencies...
    call npm install --production
    if %errorlevel% neq 0 (
        echo  [ERROR] Failed to install dependencies. Check your network.
        pause
        exit /b 1
    )
    echo.
)

echo  [START] Starting server...
echo  [INFO]  Browser will open automatically when ready.
echo  [INFO]  Close this window to stop the server.
echo.

:: Start node server in background
start /b node server.js

:: Poll server until ready, then open Chrome (using full path)
powershell -ExecutionPolicy Bypass -Command ^
    "Set-Variable -Name 'ChromePath' -Value '';" ^
    "try { $ChromePath = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe').'(default)' } catch {};" ^
    "if (-not $ChromePath) { $ChromePath = 'C:\Program Files\Google\Chrome\Application\chrome.exe' };" ^
    "for ($i = 0; $i -lt 30; $i++) {" ^
    "    Start-Sleep -Seconds 1;" ^
    "    try {" ^
    "        $null = Invoke-WebRequest -Uri 'http://localhost:3000/api/status' -TimeoutSec 2 -UseBasicParsing;" ^
    "        Write-Host '[READY] Server is up, opening Chrome...';" ^
    "        Start-Sleep -Milliseconds 500;" ^
    "        Start-Process $ChromePath 'http://localhost:3000';" ^
    "        return;" ^
    "    } catch {" ^
    "        if ($i -eq 0) { Write-Host '[WAIT]  Waiting for server...' };" ^
    "    };" ^
    "};" ^
    "Write-Host '[WARN]  Server did not respond within 30s.'"

echo.
echo  [RUN]   Server is running.
echo  [HINT]  Close this window to stop the server.
echo.
pause
