param(
  [int]$ServePort = 7443
)

$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root "data\server.pid"
$stopFile = Join-Path $root "data\stop"

if (Test-Path $pidFile) {
  $serverPid = 0
  [void][int]::TryParse((Get-Content $pidFile -Raw).Trim(), [ref]$serverPid)
  if ($serverPid -and (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
    # Graceful: ask the server to flush + exit (SIGTERM handlers don't run
    # reliably on Windows when a process is terminated from outside).
    New-Item -ItemType Directory -Force (Join-Path $root "data") | Out-Null
    New-Item -ItemType File -Force $stopFile | Out-Null
    $deadline = (Get-Date).AddSeconds(6)
    while ((Get-Date) -lt $deadline -and (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
      Start-Sleep -Milliseconds 200
    }
    if (Get-Process -Id $serverPid -ErrorAction SilentlyContinue) {
      Stop-Process -Id $serverPid -Force
    }
  }
  Remove-Item $stopFile -Force -ErrorAction SilentlyContinue
  Remove-Item $pidFile -Force
  Write-Host "Server stopped."
} else {
  Write-Host "No data\server.pid found; the server may already be stopped."
}

tailscale serve --https=$ServePort off
Write-Host "Tailscale serve on port $ServePort disabled."
