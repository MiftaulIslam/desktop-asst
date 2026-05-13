#!/usr/bin/env node
/**
 * Generate a model manifest JSON consumed by the NSIS installer at install
 * time. Reads a config file (default scripts/model-sources.json) describing
 * the files to publish, hashes any local copies for SHA-256, and emits
 * build/installer/model-manifest.json.
 *
 * Usage:
 *   node scripts/generate-model-manifest.mjs [--config path] [--out path]
 *
 * Config schema (scripts/model-sources.json):
 *   {
 *     "version": "2026.05.13",
 *     "label": "Alice Models 2026.05.13",
 *     "files": [
 *       {
 *         "relativePath": "Xenova/TinyLlama-1.1B-Chat-v1.0/onnx/decoder_model_merged_quantized.onnx",
 *         "url":          "https://example.com/models/.../decoder_model_merged_quantized.onnx",
 *         "localPath":    "resources/ai-staging/.../decoder_model_merged_quantized.onnx"
 *       }
 *     ]
 *   }
 *
 * `localPath` is optional; if omitted you must provide `size` and `sha256`
 * in the config entry directly.
 */

import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

function parseArgs(argv) {
  const args = { config: 'scripts/model-sources.json', out: 'build/installer/model-manifest.json' }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config') args.config = argv[++i]
    else if (a === '--out') args.out = argv[++i]
    else if (a === '-h' || a === '--help') {
      console.log('Usage: generate-model-manifest.mjs [--config <path>] [--out <path>]')
      process.exit(0)
    } else {
      console.error(`Unknown arg: ${a}`)
      process.exit(2)
    }
  }
  return args
}

async function sha256OfFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function assertSafeRelativePath(relativePath, idx) {
  if (typeof relativePath !== 'string' || !relativePath.length) {
    throw new Error(`files[${idx}].relativePath must be a non-empty string`)
  }
  if (relativePath.includes('\\')) {
    throw new Error(`files[${idx}].relativePath must use forward slashes`)
  }
  if (relativePath.startsWith('/') || relativePath.startsWith('./') || relativePath.includes('..')) {
    throw new Error(`files[${idx}].relativePath must be a clean relative path (no .. or leading /)`)
  }
  if (!/^[A-Za-z0-9._\-/]+$/.test(relativePath)) {
    throw new Error(
      `files[${idx}].relativePath has unsupported characters (only A-Z a-z 0-9 . _ - / allowed)`
    )
  }
}

function assertHttpsUrl(url, idx) {
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    throw new Error(`files[${idx}].url must be an https:// URL`)
  }
}

async function buildManifest(config) {
  if (!config.version || typeof config.version !== 'string') {
    throw new Error('config.version is required')
  }
  if (!Array.isArray(config.files) || config.files.length === 0) {
    throw new Error('config.files must be a non-empty array')
  }

  const files = []
  for (let i = 0; i < config.files.length; i++) {
    const entry = config.files[i]
    assertSafeRelativePath(entry.relativePath, i)
    assertHttpsUrl(entry.url, i)

    let size = entry.size
    let sha256 = entry.sha256
    if (entry.localPath) {
      const abs = path.resolve(entry.localPath)
      const stat = statSync(abs)
      size = stat.size
      sha256 = await sha256OfFile(abs)
    }
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 1) {
      throw new Error(`files[${i}].size missing (and no localPath provided to compute it)`)
    }
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`files[${i}].sha256 must be a 64-char lower-case hex digest`)
    }

    files.push({
      relativePath: entry.relativePath,
      url: entry.url,
      size,
      sha256
    })
  }

  return {
    version: config.version,
    ...(config.label ? { label: config.label } : {}),
    files
  }
}

async function main() {
  const args = parseArgs(process.argv)
  const configRaw = await readFile(args.config, 'utf8')
  const config = JSON.parse(configRaw)
  const manifest = await buildManifest(config)
  await mkdir(path.dirname(args.out), { recursive: true })
  await writeFile(args.out, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log(`Wrote ${args.out}`)
  console.log(`  version: ${manifest.version}`)
  console.log(`  files:   ${manifest.files.length}`)
  const total = manifest.files.reduce((s, f) => s + f.size, 0)
  console.log(`  total:   ${(total / (1024 * 1024)).toFixed(1)} MiB`)
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
