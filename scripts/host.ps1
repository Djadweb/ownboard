param(
  [int]$Port = 3000,
  [int]$ServePort = 7443,
  [string]$AccessCode = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Test-Path (Join-Path $root "dist\index.html"))) {
  Write-Host "Frontend not built yet; building..."
  npm run build
}

New-Item -ItemType Directory -Force (Join-Path $root "data") | Out-Null
New-Item -ItemType Directory -Force (Join-Path $root "data\rooms") | Out-Null

if (-not $AccessCode) {
  $codeFile = Join-Path $root "data\access-code.txt"
  if (Test-Path $codeFile) {
    $AccessCode = (Get-Content $codeFile -Raw).Trim()
  }
}

$env:PORT = "$Port"
if ($AccessCode) {
  $env:ACCESS_CODE = $AccessCode
}

$pidFile = Join-Path $root "data\server.pid"
$running = $false
if (Test-Path $pidFile) {
  $existing = 0
  [void][int]::TryParse((Get-Content $pidFile -Raw).Trim(), [ref]$existing)
  if ($existing -and (Get-Process -Id $existing -ErrorAction SilentlyContinue)) {
    $running = $true
    Write-Host "Server already running (pid $existing) on port $Port."
  }
}

if (-not $running) {
  $node = (Get-Command node).Source
  $process = Start-Process `
    -FilePath $node `
    -ArgumentList "server/index.mjs" `
    -WorkingDirectory $root `
    -RedirectStandardOutput (Join-Path $root "data\server.log") `
    -RedirectStandardError (Join-Path $root "data\server.err.log") `
    -WindowStyle Hidden `
    -PassThru
  $process.Id | Out-File $pidFile -Encoding ascii
  Start-Sleep -Seconds 2
  if (Get-Process -Id $process.Id -ErrorAction SilentlyContinue) {
    Write-Host "Server started (pid $($process.Id)) on port $Port."
  }
}

try {
  Invoke-RestMethod "http://127.0.0.1:$Port/api/health" | Out-Null
} catch {
  Write-Error "Server failed to start. Check data\server.err.log and data\server.log."
}

Write-Host "Configuring Tailscale Serve on https port $ServePort..."
tailscale serve --bg --https=$ServePort $Port
Write-Host "Done. Share the tailnet URL printed above."
