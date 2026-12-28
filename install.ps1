$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$RepoUrl = "https://github.com/rhighs/tabsmith"
$Version = if ($env:TABSMITH_VERSION) { $env:TABSMITH_VERSION } else { "latest" }
$InstallDir = if ($env:TABSMITH_INSTALL_DIR) { $env:TABSMITH_INSTALL_DIR } else { Join-Path $HOME ".local\bin" }
$DataDir = if ($env:TABSMITH_DATA_DIR) { $env:TABSMITH_DATA_DIR } else { Join-Path $HOME ".local\share\tabsmith" }
$ReleaseBaseUrl = if ($env:TABSMITH_RELEASE_BASE_URL) { $env:TABSMITH_RELEASE_BASE_URL.TrimEnd("/") } else { "" }

if ($ReleaseBaseUrl) {
  $BaseUrl = $ReleaseBaseUrl
} elseif ($Version -eq "latest") {
  $BaseUrl = "$RepoUrl/releases/latest/download"
} else {
  $BaseUrl = "$RepoUrl/releases/download/$Version"
}

$arch = try {
  [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
} catch {
  $raw = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  $raw.ToLowerInvariant()
}

switch ($arch) {
  "arm64" { $target = "windows-arm64" }
  "x64" { $target = "windows-x64" }
  "amd64" { $target = "windows-x64" }
  default {
    Write-Error "Tabsmith's Windows installer supports windows-x64 and windows-arm64. Detected: $arch. Build from a checkout instead: $RepoUrl#install"
    exit 1
  }
}

$archive = "tabsmith-$target.zip"
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("tabsmith-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

try {
  $archivePath = Join-Path $tmp $archive
  $checksumsPath = Join-Path $tmp "checksums.txt"
  Invoke-WebRequest -Uri "$BaseUrl/$archive" -OutFile $archivePath -UseBasicParsing
  Invoke-WebRequest -Uri "$BaseUrl/checksums.txt" -OutFile $checksumsPath -UseBasicParsing

  $expected = $null
  foreach ($line in Get-Content -Path $checksumsPath) {
    if ($line -match "^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$") {
      if ($Matches[2] -eq $archive) {
        $expected = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expected) {
    Write-Error "checksums.txt has no entry for $archive; refusing to install."
    exit 1
  }

  $actual = (Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    Write-Error "checksum mismatch for ${archive}: expected $expected, got $actual; refusing to install."
    exit 1
  }

  $extractDir = Join-Path $tmp "extracted"
  Expand-Archive -LiteralPath $archivePath -DestinationPath $extractDir -Force

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

  $binDest = Join-Path $InstallDir "tabsmith.exe"
  $binSrc = Join-Path $extractDir "tabsmith.exe"
  $backup = $null
  if (Test-Path -LiteralPath $binDest) {
    $backup = "$binDest." + [System.Guid]::NewGuid().ToString("N").Substring(0, 8) + ".old"
    Move-Item -LiteralPath $binDest -Destination $backup -Force
  }
  try {
    Copy-Item -LiteralPath $binSrc -Destination $binDest -Force
  } catch {
    if ($backup -and (Test-Path -LiteralPath $backup)) {
      Move-Item -LiteralPath $backup -Destination $binDest -Force -ErrorAction SilentlyContinue
    }
    throw
  }
  if ($backup) {
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
  }

  $extDest = Join-Path $DataDir "extension"
  $extStage = Join-Path $DataDir (".extension-install-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
  $extOld = Join-Path $DataDir (".extension-old-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
  Copy-Item -LiteralPath (Join-Path $extractDir "extension") -Destination $extStage -Recurse -Force
  $hadExt = Test-Path -LiteralPath $extDest
  if ($hadExt) {
    Move-Item -LiteralPath $extDest -Destination $extOld -Force
  }
  try {
    Move-Item -LiteralPath $extStage -Destination $extDest -Force
  } catch {
    if ($hadExt -and (Test-Path -LiteralPath $extOld)) {
      Move-Item -LiteralPath $extOld -Destination $extDest -Force -ErrorAction SilentlyContinue
    }
    throw
  } finally {
    Remove-Item -LiteralPath $extStage -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $extOld -Recurse -Force -ErrorAction SilentlyContinue
  }
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output "installed $(Join-Path $InstallDir 'tabsmith.exe')"
Write-Output "installed $(Join-Path $DataDir 'extension')"

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$entries = @()
if ($userPath) {
  $entries = $userPath.Split(";") | Where-Object { $_ -ne "" }
}
$normInstall = $InstallDir.TrimEnd("\").ToLowerInvariant()
$inUserPath = $false
foreach ($entry in $entries) {
  if ($entry.TrimEnd("\").ToLowerInvariant() -eq $normInstall) {
    $inUserPath = $true
    break
  }
}
if (-not $inUserPath) {
  $newPath = if ($userPath) { "$InstallDir;$userPath" } else { $InstallDir }
  [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  $env:Path = "$InstallDir;$env:Path"
  Write-Output "added $InstallDir to your user PATH"
}

Write-Output ""
Write-Output "Next:"
Write-Output "  tabsmith service install"
Write-Output "  Load unpacked extension in chrome://extensions from: $(Join-Path $DataDir 'extension')"
Write-Output "  Open the Tabsmith popup and click Connect"
Write-Output "  Update later with: tabsmith update"
