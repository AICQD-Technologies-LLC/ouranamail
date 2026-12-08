# OuranaMail Windows One-Line Installer
# Usage: irm https://mail.aicqd.com/install.ps1 | iex
# Skip auto-start: & ([scriptblock]::Create((irm https://mail.aicqd.com/install.ps1))) -NoAutostart
param(
  [switch]$NoAutostart
)

$ErrorActionPreference = 'Stop'

if ($env:OURANAMAIL_NO_AUTOSTART -eq '1') {
  $NoAutostart = $true
}

$Version = '0.1.7'
$ZipUrl = "https://mail.aicqd.com/download/ouranamail-v$Version.zip"
$ChecksumsUrl = 'https://mail.aicqd.com/download/checksums.txt'
$InstallDir = Join-Path $HOME 'ouranamail'
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ouranamail-install-" + [Guid]::NewGuid().ToString('N'))

Write-Host "`n=== OuranaMail v$Version Installer (Windows) ===" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Node.js 22.13+ (recommended: Node 24 LTS) is required." -ForegroundColor Yellow
  Write-Host "Install it from https://nodejs.org/ (or run: winget install OpenJS.NodeJS.LTS) and re-run this script."
  exit 1
}

New-Item -ItemType Directory -Force -Path $TempDir | Out-Null
try {
  $ZipPath = Join-Path $TempDir "ouranamail-v$Version.zip"
  $ChecksumsPath = Join-Path $TempDir 'checksums.txt'

  Write-Host "[1/4] Downloading OuranaMail v$Version from mail.aicqd.com..."
  Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing
  Invoke-WebRequest -Uri $ChecksumsUrl -OutFile $ChecksumsPath -UseBasicParsing

  Write-Host "[2/4] Verifying SHA-256 checksum..."
  $ExpectedLine = Get-Content $ChecksumsPath | Where-Object { $_ -match "ouranamail-v$Version\.zip" } | Select-Object -First 1
  if (-not $ExpectedLine) { throw "Checksum entry not found for ouranamail-v$Version.zip" }
  $ExpectedHash = ($ExpectedLine -split '\s+')[0].Trim().ToLower()
  $ActualHash = (Get-FileHash $ZipPath -Algorithm SHA256).Hash.ToLower()
  if ($ActualHash -ne $ExpectedHash) {
    throw "SHA-256 mismatch! Expected $ExpectedHash, got $ActualHash"
  }
  Write-Host "      Checksum verified ($ActualHash)" -ForegroundColor Green

  Write-Host "[3/4] Extracting to $InstallDir (preserving .env and data/)..."
  $ExtractTemp = Join-Path $TempDir 'extracted'
  Expand-Archive -Path $ZipPath -DestinationPath $ExtractTemp -Force
  $InnerDir = Get-ChildItem -Path $ExtractTemp -Directory | Select-Object -First 1
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

  # Remove stale build artifacts before copying new source (never touch .env or data/)
  Remove-Item -Recurse -Force (Join-Path $InstallDir 'apps\server\dist') -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force (Join-Path $InstallDir 'apps\web\dist') -ErrorAction SilentlyContinue
  Remove-Item -Force (Join-Path $InstallDir '.ouranamail-build.json') -ErrorAction SilentlyContinue

  Copy-Item -Path (Join-Path $InnerDir.FullName '*') -Destination $InstallDir -Recurse -Force

  Set-Location $InstallDir
  if ($NoAutostart) {
    Write-Host "[4/4] Starting OuranaMail in background (auto-start skipped via -NoAutostart)..." -ForegroundColor Green
    & node scripts\launch.mjs restart
  } else {
    Write-Host "[4/4] Enabling silent auto-start on login and starting OuranaMail..." -ForegroundColor Green
    & node scripts\launch.mjs service install
    & node scripts\launch.mjs --no-autostart
  }
  Write-Host "      Next time, simply double-click: $InstallDir\start-windows.bat" -ForegroundColor Cyan
} finally {
  Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue
}
