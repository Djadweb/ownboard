param(
  [int]$Port = 3000,
  [int]$ServePort = 7443
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$hostScript = Join-Path $root "scripts\host.ps1"

$startup = [Environment]::GetFolderPath("Startup")
$shortcutPath = Join-Path $startup "Ownboard.lnk"

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = "powershell.exe"
$shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$hostScript`" -Port $Port -ServePort $ServePort"
$shortcut.WorkingDirectory = $root
$shortcut.WindowStyle = 7
$shortcut.Description = "Ownboard — a self-hosted, real-time canvas served over Tailscale"
$shortcut.Save()

Write-Host "Installed startup shortcut:"
Write-Host "  $shortcutPath"
Write-Host "The canvas will start automatically at logon. Start it now with:"
Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$hostScript`""
