<#
.SYNOPSIS
  Installer-time AI model downloader for Alice.

.DESCRIPTION
  Invoked by build/installer/install-models.nsh during NSIS setup. Reads the
  bundled JSON manifest (or fetches one from -ManifestUrl /
  $env:ALICE_MODEL_MANIFEST_URL when provided), downloads each file over
  HTTPS, verifies SHA-256, and atomically moves the file into
  %LOCALAPPDATA%\Alice\models\<relativePath>. On success writes
  manifest.version.json so the runtime can confirm the install.

.PARAMETER ManifestFile
  Path to the manifest JSON bundled in the installer. Used as a fallback when
  no remote URL is provided.

.PARAMETER ManifestUrl
  Optional HTTPS URL to fetch the manifest from. Overrides -ManifestFile.

.OUTPUTS
  Exit codes:
    0  success
    2  network/download error (NSIS will offer retry)
    3  SHA-256 mismatch       (NSIS will offer retry)
    4  manifest invalid/missing (fatal)
    1  unexpected error
#>
[CmdletBinding()]
param(
    [string]$ManifestFile,
    [string]$ManifestUrl,
    [int]$MaxAttempts = 3
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $ManifestUrl -and $env:ALICE_MODEL_MANIFEST_URL) {
    $ManifestUrl = $env:ALICE_MODEL_MANIFEST_URL
}

function Write-Stage([string]$msg) {
    # NSIS streams stdout into the install details pane via nsExec::ExecToLog.
    Write-Host "[alice-models] $msg"
}

function Get-ModelsDir() {
    $base = $env:LOCALAPPDATA
    if (-not $base) { throw "LOCALAPPDATA is not set" }
    $dir = Join-Path $base 'Alice\models'
    if (-not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    return $dir
}

function Get-FileSha256([string]$path) {
    $hash = Get-FileHash -Algorithm SHA256 -Path $path
    return $hash.Hash.ToLowerInvariant()
}

function Read-Manifest() {
    if ($ManifestUrl) {
        if (-not $ManifestUrl.StartsWith('https://')) {
            Write-Stage "Manifest URL must be https:// (got '$ManifestUrl')"
            exit 4
        }
        Write-Stage "Fetching manifest from $ManifestUrl"
        try {
            $raw = Invoke-WebRequest -Uri $ManifestUrl -UseBasicParsing -TimeoutSec 30
        } catch {
            Write-Stage "Manifest download failed: $($_.Exception.Message)"
            exit 2
        }
        try { return $raw.Content | ConvertFrom-Json } catch {
            Write-Stage "Manifest JSON parse failed: $($_.Exception.Message)"
            exit 4
        }
    }
    if (-not $ManifestFile -or -not (Test-Path $ManifestFile)) {
        Write-Stage "No manifest URL provided and bundled manifest missing: $ManifestFile"
        exit 4
    }
    Write-Stage "Reading bundled manifest $ManifestFile"
    try {
        return Get-Content -Raw -LiteralPath $ManifestFile | ConvertFrom-Json
    } catch {
        Write-Stage "Bundled manifest invalid: $($_.Exception.Message)"
        exit 4
    }
}

function Test-ManifestShape($m) {
    if (-not $m) { return $false }
    if (-not $m.version) { return $false }
    if (-not $m.files -or $m.files.Count -lt 1) { return $false }
    foreach ($f in $m.files) {
        if (-not $f.relativePath) { return $false }
        if (-not $f.url -or -not $f.url.StartsWith('https://')) { return $false }
        if (-not $f.size -or $f.size -lt 1) { return $false }
        if (-not $f.sha256 -or $f.sha256 -notmatch '^[0-9a-f]{64}$') { return $false }
        if ($f.relativePath -match '\\') { return $false }
        if ($f.relativePath.StartsWith('/') -or $f.relativePath -match '\.\.') { return $false }
    }
    return $true
}

function Invoke-FileDownload([string]$url, [string]$dest) {
    # Use a fresh temp file per attempt so a partial download can never be
    # mistaken for the real thing.
    try {
        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -TimeoutSec 600
    } catch {
        throw "download failed: $($_.Exception.Message)"
    }
}

function Install-File($file, [string]$modelsDir) {
    $finalPath = Join-Path $modelsDir ($file.relativePath -replace '/', '\')
    $finalDir = Split-Path -Parent $finalPath
    if (-not (Test-Path $finalDir)) {
        New-Item -ItemType Directory -Path $finalDir -Force | Out-Null
    }

    # Reuse cached file if SHA matches (repair / reinstall fast-path).
    if (Test-Path $finalPath) {
        try {
            $existing = Get-FileSha256 $finalPath
            if ($existing -eq $file.sha256.ToLowerInvariant()) {
                Write-Stage "  cached: $($file.relativePath)"
                return
            }
        } catch {}
        Remove-Item -Force $finalPath
    }

    $tmp = "$finalPath.part"
    if (Test-Path $tmp) { Remove-Item -Force $tmp }

    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            Write-Stage "  downloading: $($file.relativePath) (attempt $attempt/$MaxAttempts)"
            Invoke-FileDownload -url $file.url -dest $tmp
        } catch {
            Write-Stage "    $_"
            if ($attempt -eq $MaxAttempts) { exit 2 }
            Start-Sleep -Seconds ([Math]::Min(8, [Math]::Pow(2, $attempt)))
            continue
        }

        $actualSize = (Get-Item $tmp).Length
        if ($actualSize -ne $file.size) {
            Write-Stage "    size mismatch: expected $($file.size), got $actualSize"
            Remove-Item -Force $tmp -ErrorAction SilentlyContinue
            if ($attempt -eq $MaxAttempts) { exit 3 }
            continue
        }

        $actual = Get-FileSha256 $tmp
        if ($actual -ne $file.sha256.ToLowerInvariant()) {
            Write-Stage "    sha256 mismatch: expected $($file.sha256), got $actual"
            Remove-Item -Force $tmp -ErrorAction SilentlyContinue
            if ($attempt -eq $MaxAttempts) { exit 3 }
            continue
        }

        # Atomic-ish move. On Windows, renaming over the destination requires
        # the destination not to exist; we removed any stale copy above.
        Move-Item -Force -LiteralPath $tmp -Destination $finalPath
        Write-Stage "    verified: $($file.relativePath)"
        return
    }
}

function Write-Marker($manifest, [string]$modelsDir) {
    $marker = [ordered]@{
        manifestVersion = $manifest.version
        installedAt     = (Get-Date).ToUniversalTime().ToString('o')
        files           = @()
    }
    foreach ($f in $manifest.files) {
        $marker.files += [ordered]@{
            relativePath = $f.relativePath
            sha256       = $f.sha256.ToLowerInvariant()
            size         = [int64]$f.size
        }
    }
    $markerPath = Join-Path $modelsDir 'manifest.version.json'
    ($marker | ConvertTo-Json -Depth 5) | Set-Content -LiteralPath $markerPath -Encoding UTF8
    Write-Stage "Wrote install marker: $markerPath"
}

try {
    $manifest = Read-Manifest
    if (-not (Test-ManifestShape $manifest)) {
        Write-Stage "Manifest failed shape validation"
        exit 4
    }

    $modelsDir = Get-ModelsDir
    Write-Stage "Installing $($manifest.files.Count) model file(s) to $modelsDir"

    $idx = 0
    foreach ($f in $manifest.files) {
        $idx++
        Write-Stage "[$idx/$($manifest.files.Count)] $($f.relativePath)"
        Install-File -file $f -modelsDir $modelsDir
    }

    Write-Marker -manifest $manifest -modelsDir $modelsDir
    Write-Stage "All models installed and verified."
    exit 0
} catch {
    Write-Stage "Unexpected error: $($_.Exception.Message)"
    exit 1
}
