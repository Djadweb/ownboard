$ErrorActionPreference = "SilentlyContinue"

$startup = [Environment]::GetFolderPath("Startup")
$shortcutPath = Join-Path $startup "Ownboard.lnk"

if (Test-Path $shortcutPath) {
  Remove-Item $shortcutPath -Force
  Write-Host "Removed startup shortcut: $shortcutPath"
} else {
  Write-Host "No startup shortcut found."
}
