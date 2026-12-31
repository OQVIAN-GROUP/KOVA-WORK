# PowerShell installer for the KOVA headless CLI (`kova.exe`).
# Usage:
#   irm https://raw.githubusercontent.com/OQVIAN-GROUP/KOVA-WORK/main/scripts/install.ps1 | iex
$ErrorActionPreference = "Stop"

$Repo = "OQVIAN-GROUP/KOVA-WORK"
$InstallDir = if ($env:KOVA_INSTALL_DIR) { $env:KOVA_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Kova\bin" }
$Archive = "kova-windows-x86_64.zip"

if ($env:KOVA_VERSION) {
  $BaseUrl = "https://github.com/$Repo/releases/download/$($env:KOVA_VERSION)"
} else {
  $BaseUrl = "https://github.com/$Repo/releases/latest/download"
}

$TempDir = Join-Path ([IO.Path]::GetTempPath()) ("kova-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

try {
  $ZipPath = Join-Path $TempDir $Archive
  Write-Host "Downloading $Archive..."
  Invoke-WebRequest -Uri "$BaseUrl/$Archive" -OutFile $ZipPath -UseBasicParsing

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Expand-Archive -Path $ZipPath -DestinationPath $TempDir -Force
  Copy-Item -Path (Join-Path $TempDir "kova.exe") -Destination (Join-Path $InstallDir "kova.exe") -Force

  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($UserPath -notlike "*$InstallDir*") {
    $NewPath = if ([string]::IsNullOrWhiteSpace($UserPath)) { $InstallDir } else { "$UserPath;$InstallDir" }
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    Write-Host "Added $InstallDir to your User PATH. Restart your terminal to use 'kova'."
  }
  Write-Host "Installed kova.exe to $(Join-Path $InstallDir 'kova.exe')"
} finally {
  Remove-Item -Recurse -Force -Path $TempDir -ErrorAction SilentlyContinue
}
