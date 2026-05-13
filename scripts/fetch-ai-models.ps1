<#
.SYNOPSIS
  Stage local Transformers.js ONNX models into resources/ai-models for
  pre-bundled, fully offline Electron builds.

.DESCRIPTION
  Downloads required tokenizer/config/onnx assets from Hugging Face model repos
  into:
    resources/ai-models/<repo-id>/<files...>

  Default model set:
    - Xenova/Phi-3-mini-4k-instruct
    - Xenova/TinyLlama-1.1B-Chat-v1.0

  Re-running is safe and incremental; existing files are skipped unless -Force
  is provided.
#>
param(
    [string[]]$Models = @(
        "Xenova/Phi-3-mini-4k-instruct",
        "Xenova/TinyLlama-1.1B-Chat-v1.0"
    ),
    [switch]$Force
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$root = Split-Path -Parent $PSScriptRoot
$destRoot = Join-Path $root "resources/ai-models"
New-Item -ItemType Directory -Force -Path $destRoot | Out-Null

function Should-IncludeFile {
    param([string]$RelPath)
    if (-not $RelPath) { return $false }
    $p = $RelPath.ToLowerInvariant()

    # Keep ONNX graph + metadata files.
    if ($p.StartsWith("onnx/") -and (
        $p.EndsWith(".onnx") -or
        $p.EndsWith(".onnx_data") -or
        $p.EndsWith(".json")
    )) {
        return $true
    }

    # Keep top-level tokenizer/model config/chat template files.
    switch ($p) {
        "config.json" { return $true }
        "generation_config.json" { return $true }
        "tokenizer.json" { return $true }
        "tokenizer_config.json" { return $true }
        "special_tokens_map.json" { return $true }
        "tokenizer.model" { return $true }
        "added_tokens.json" { return $true }
        "chat_template.jinja" { return $true }
        default { return $false }
    }
}

function Download-ModelFile {
    param(
        [string]$RepoId,
        [string]$RelPath,
        [string]$OutPath
    )

    $escaped = [System.Uri]::EscapeDataString($RelPath).Replace("%2F", "/")
    $url = "https://huggingface.co/$RepoId/resolve/main/$escaped?download=1"
    Write-Host "  -> $RelPath"
    Invoke-WebRequest -Uri $url -OutFile $OutPath -UseBasicParsing
}

function Sync-ModelRepo {
    param([string]$RepoId)

    $repoDir = Join-Path $destRoot $RepoId
    New-Item -ItemType Directory -Force -Path $repoDir | Out-Null

    Write-Host ""
    Write-Host "Syncing $RepoId"
    $apiUrl = "https://huggingface.co/api/models/$RepoId"
    $meta = Invoke-RestMethod -Uri $apiUrl -UseBasicParsing
    if (-not $meta -or -not $meta.siblings) {
        throw "No file list found for $RepoId"
    }

    $selected = @()
    foreach ($s in $meta.siblings) {
        $rf = $s.rfilename
        if (Should-IncludeFile -RelPath $rf) {
            $selected += $rf
        }
    }
    if ($selected.Count -eq 0) {
        throw "No matching ONNX/tokenizer files selected for $RepoId"
    }

    Write-Host "  files selected: $($selected.Count)"
    $i = 0
    foreach ($rel in $selected) {
        $i++
        $out = Join-Path $repoDir ($rel -replace "/", "\")
        $outDir = Split-Path -Parent $out
        New-Item -ItemType Directory -Force -Path $outDir | Out-Null

        if ((-not $Force) -and (Test-Path $out)) {
            Write-Host "  [$i/$($selected.Count)] skip $rel"
            continue
        }

        Write-Host "  [$i/$($selected.Count)] download $rel"
        Download-ModelFile -RepoId $RepoId -RelPath $rel -OutPath $out
    }
}

foreach ($m in $Models) {
    Sync-ModelRepo -RepoId $m
}

Write-Host ""
Write-Host "Done."
Write-Host "AI models staged at: $destRoot"
