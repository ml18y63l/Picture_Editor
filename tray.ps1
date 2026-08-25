# Image Studio - System Tray Launcher
# Runs node server.js with NO console window, shows a tray icon (tooltip "Image Studio").
# Tray menu: Open Browser / Exit. Double-click tray icon to open browser.

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$here = Split-Path -Parent $MyInvocation.MyCommand.Definition
Set-Location $here

# --- Locate node.exe ---
$nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeExe) {
    [System.Windows.Forms.MessageBox]::Show(
        "Node.js not found. Please install it from https://nodejs.org/",
        "Image Studio") | Out-Null
    exit 1
}

# --- First-run: install dependencies (hidden) ---
if (-not (Test-Path (Join-Path $here 'node_modules\express'))) {
    try {
        Start-Process -FilePath "npm.cmd" -ArgumentList "install","--production" -WindowStyle Hidden -Wait -ErrorAction SilentlyContinue
    } catch {}
}

# --- Clean stale port marker ---
$portFile = Join-Path $env:TEMP 'imagestudio_port.txt'
Remove-Item $portFile -ErrorAction SilentlyContinue

# --- Start node server.js fully hidden ---
$serverJs = Join-Path $here 'server.js'
$script:proc = Start-Process -FilePath $nodeExe -ArgumentList "`"$serverJs`"" `
    -WindowStyle Hidden -PassThru -WorkingDirectory $here

# --- Tray icon ---
$icoPath = Join-Path $here 'icons\icon2.ico'
$icon = if (Test-Path $icoPath) { New-Object System.Drawing.Icon($icoPath) } else { [System.Drawing.SystemIcons]::Application }

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon    = $icon
$notify.Text    = "Image Studio"
$notify.Visible = $true

# --- Context menu ---
$menu   = New-Object System.Windows.Forms.ContextMenu
$notify.ContextMenu = $menu
$miOpen = $menu.MenuItems.Add("Open Browser")
[void]$menu.MenuItems.Add("-")
$miExit = $menu.MenuItems.Add("Exit")

# --- Actions ---
$openBrowser = {
    $pf = Join-Path $env:TEMP 'imagestudio_port.txt'
    $port = if (Test-Path $pf) { (Get-Content $pf -Raw).Trim() } else { '3000' }
    Start-Process "http://localhost:$port"
}
$miOpen.add_Click($openBrowser)
$notify.Add_DoubleClick($openBrowser)

$miExit.add_Click({
    if ($script:proc -and -not $script:proc.HasExited) {
        Stop-Process -Id $script:proc.Id -Force -ErrorAction SilentlyContinue
    }
    $notify.Visible = $false
    $notify.Dispose()
    [System.Windows.Forms.Application]::Exit()
})

# --- Background: wait for server ready, then open browser once ---
$waiter = {
    $pf = Join-Path $env:TEMP 'imagestudio_port.txt'
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Seconds 1
        if (Test-Path $pf) {
            Start-Sleep -Milliseconds 800
            $p = (Get-Content $pf -Raw).Trim()
            if ($p) { Start-Process "http://localhost:$p"; break }
        }
    }
}
$bg = [PowerShell]::Create()
[void]$bg.AddScript($waiter)
$bgHandle = $bg.BeginInvoke()

# --- Watcher: node server exited (e.g. browser closed -> heartbeat shutdown)
#     -> hide tray icon and exit this tray process too ---
$watch = New-Object System.Windows.Forms.Timer
$watch.Interval = 2000
$watch.Add_Tick({
    if ($script:proc -and $script:proc.HasExited) {
        $watch.Stop()
        $notify.Visible = $false
        $notify.Dispose()
        [System.Windows.Forms.Application]::Exit()
    }
})
$watch.Start()

# --- Message loop (blocks until Exit) ---
try {
    $ctx = New-Object System.Windows.Forms.ApplicationContext
    [System.Windows.Forms.Application]::Run($ctx)
} finally {
    $watch.Stop()
    if ($script:proc -and -not $script:proc.HasExited) {
        Stop-Process -Id $script:proc.Id -Force -ErrorAction SilentlyContinue
    }
    try { $bg.Stop() } catch {}
    $notify.Visible = $false
    $notify.Dispose()
}
