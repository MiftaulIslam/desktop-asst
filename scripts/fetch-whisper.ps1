<#
.SYNOPSIS
  Downloads bundled whisper.cpp Windows binaries (CPU+BLAS and CUDA/cuBLAS) plus
  a Whisper model into resources/. Run on a fresh checkout (and on CI before
  electron-builder) so the installer can ship without external dependencies.

.DESCRIPTION
  - Pulls whisper.cpp BLAS x64 binaries (no CUDA dependency, runs on every Windows machine).
  - Pulls whisper.cpp cuBLAS 12.x x64 binaries (NVIDIA GPU acceleration).
  - Pulls the ggml-base.en model from Hugging Face.
  - Flattens binary directories and prunes unused executables to keep the installer reasonable.

.NOTES
  Re-running is safe: existing files are kept unless -Force is provided. Uses tar.exe
  for fast extraction (avoids slow PowerShell Expand-Archive on the ~450 MB CUDA zip).
#>
param(
    [string]$WhisperVersion = "v1.8.4",
    [string]$ModelName = "ggml-base.en.bin",
    [switch]$Force,
    [switch]$SkipCuda
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$blasDir = Join-Path $root "resources/whisper"
$cudaDir = Join-Path $root "resources/whisper-cuda"
$modelsDir = Join-Path $root "resources/models"
$modelPath = Join-Path $modelsDir $ModelName

New-Item -ItemType Directory -Path $blasDir -Force | Out-Null
New-Item -ItemType Directory -Path $cudaDir -Force | Out-Null
New-Item -ItemType Directory -Path $modelsDir -Force | Out-Null

function Expand-Fast {
    param([string]$ZipPath, [string]$Destination)
    Push-Location $Destination
    try {
        & tar.exe -xf $ZipPath
    }
    finally {
        Pop-Location
    }
}

function Install-WhisperVariant {
    param(
        [string]$AssetName,
        [string]$Destination,
        [string[]]$KeepFiles
    )
    $serverExe = Join-Path $Destination "whisper-server.exe"
    if (-not $Force -and (Test-Path $serverExe)) {
        Write-Host "$AssetName already present in $Destination (use -Force to redownload)"
        return
    }

    $url = "https://github.com/ggml-org/whisper.cpp/releases/download/$WhisperVersion/$AssetName"
    $tmp = Join-Path $env:TEMP $AssetName
    Write-Host "Downloading $url"
    Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
    Write-Host "Extracting to $Destination"
    # Wipe destination first so prune is deterministic.
    Get-ChildItem $Destination -Force | Remove-Item -Recurse -Force
    Expand-Fast -ZipPath $tmp -Destination $Destination

    $release = Join-Path $Destination "Release"
    if (Test-Path $release) {
        Get-ChildItem $release -File | Move-Item -Destination $Destination -Force
        Remove-Item $release -Recurse -Force
    }

    Get-ChildItem $Destination -File | Where-Object { $KeepFiles -notcontains $_.Name } | Remove-Item -Force
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
}

# CPU/BLAS variant — works on every Windows machine, no NVIDIA needed.
$blasKeep = @(
    "whisper-server.exe", "whisper-cli.exe",
    "whisper.dll", "ggml.dll", "ggml-base.dll", "ggml-cpu.dll", "ggml-blas.dll",
    "libopenblas.dll"
)
Install-WhisperVariant -AssetName "whisper-blas-bin-x64.zip" -Destination $blasDir -KeepFiles $blasKeep

# CUDA/cuBLAS variant — only loaded when user picks GPU and an NVIDIA driver is present.
if (-not $SkipCuda) {
    $cudaKeep = @(
        "whisper-server.exe", "whisper-cli.exe",
        "whisper.dll", "ggml.dll", "ggml-base.dll", "ggml-cpu.dll", "ggml-cuda.dll",
        "cublas64_12.dll", "cublasLt64_12.dll", "cudart64_12.dll",
        "nvrtc64_120_0.dll", "nvrtc-builtins64_124.dll"
    )
    Install-WhisperVariant -AssetName "whisper-cublas-12.4.0-bin-x64.zip" -Destination $cudaDir -KeepFiles $cudaKeep
} else {
    Write-Host "Skipping CUDA variant (-SkipCuda)"
}

# Model
if ($Force -or -not (Test-Path $modelPath)) {
    $modelUrl = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$ModelName"
    Write-Host "Downloading $modelUrl"
    Invoke-WebRequest -Uri $modelUrl -OutFile $modelPath -UseBasicParsing
} else {
    Write-Host "$ModelName already present (use -Force to redownload)"
}

Write-Host "Done."
Write-Host "BLAS binaries: $blasDir"
Write-Host "CUDA binaries: $cudaDir"
Write-Host "Model:         $modelPath"
