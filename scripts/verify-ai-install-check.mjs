#!/usr/bin/env node
/**
 * Validates electron/services/ai.ts install-marker handling without booting
 * Electron. Stubs the @xenova/transformers import so we never download
 * anything, then exercises:
 *   - no marker  -> parseIntent for unknown text returns source='fallback'
 *                   with a clear "AI models are not installed" error.
 *   - valid marker -> parseIntent attempts the model path (which our stub
 *                     intercepts and returns valid JSON).
 *   - rule-path commands always succeed regardless of marker state.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

// --- ESM loader hook to stub @xenova/transformers ---------------------------
// We register a tiny loader that resolves '@xenova/transformers' to a stub
// module URL so importing it never actually loads onnxruntime-node.
const stubUrl = pathToFileURL(path.resolve('scripts/_transformers-stub.mjs')).href
writeFileSync(
  'scripts/_transformers-stub.mjs',
  `// Auto-generated stub used by verify-ai-install-check.mjs only.
let lastConfig = null
export const env = {
  allowLocalModels: true,
  allowRemoteModels: false,
  useBrowserCache: false,
  localModelPath: ''
}
export async function pipeline(_task, modelId, options) {
  lastConfig = { modelId, options, env: { ...env } }
  // Return a fake "generator" that yields a valid intent JSON.
  const fn = async (_prompt, _opts) => [{ generated_text: '{"intent":"open_app","target":"chrome"}' }]
  fn.tokenizer = undefined
  return fn
}
export function _getLastConfig() { return lastConfig }
`
)

writeFileSync(
  'scripts/_loader.mjs',
  `import { pathToFileURL } from 'node:url'
const STUB = ${JSON.stringify(stubUrl)}
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@xenova/transformers') {
    return { url: STUB, shortCircuit: true, format: 'module' }
  }
  // Add .js to relative imports without an extension (compiled TS leaves them bare).
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[a-z]+$/i.test(specifier)) {
    return nextResolve(specifier + '.js', context)
  }
  return nextResolve(specifier, context)
}
`
)
register('./_loader.mjs', pathToFileURL('./scripts/'))

// --- Build the Electron main bundle's ai.ts via tsx-less inline transpile ---
// We compile only the two files we need.
const { execSync } = await import('node:child_process')
const outDir = path.resolve('scripts/_ai-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })
execSync(
  [
    'npx tsc',
    'electron/services/ai.ts',
    'electron/shared/ai.ts',
    'electron/shared/ai-install.ts',
    '--module esnext',
    '--target es2022',
    '--moduleResolution bundler',
    `--outDir "${outDir}"`,
    '--skipLibCheck',
    '--esModuleInterop',
    '--rootDir electron'
  ].join(' '),
  { stdio: 'inherit' }
)

// Set LOCALAPPDATA to a fresh temp dir BEFORE importing ai.js because the
// service samples the install marker at module load.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'alice-ai-'))
process.env.LOCALAPPDATA = path.join(tmp, 'LocalAppData')
mkdirSync(process.env.LOCALAPPDATA, { recursive: true })

let failed = 0
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -- ${detail}`}`)
  if (!ok) failed++
}

try {
  const aiUrl = pathToFileURL(path.join(outDir, 'services/ai.js')).href
  const { aiService } = await import(aiUrl)

  // 1) No marker: rule path still works.
  let r = await aiService.parseIntent('open chrome')
  check(
    '[no-marker] rule-based command succeeds',
    r.source === 'rule' && r.intent.intent === 'open_app' && r.intent.target === 'chrome',
    JSON.stringify(r)
  )

  // 2) No marker: ambiguous text returns fallback with install error.
  r = await aiService.parseIntent('I would love some pizza right now')
  check(
    '[no-marker] ambiguous text returns fallback with install error',
    r.source === 'fallback' && /not installed|installer/i.test(r.error ?? ''),
    JSON.stringify(r)
  )

  // 3) Write a valid marker, refresh, then re-run ambiguous text.
  const modelsDir = path.join(process.env.LOCALAPPDATA, 'Alice', 'models')
  mkdirSync(modelsDir, { recursive: true })
  writeFileSync(
    path.join(modelsDir, 'manifest.version.json'),
    JSON.stringify({
      manifestVersion: '1.0.0',
      installedAt: new Date().toISOString(),
      files: [{ relativePath: 'fake/model.bin', sha256: 'a'.repeat(64), size: 1 }]
    })
  )
  aiService.refreshInstallStatus()
  r = await aiService.parseIntent('I would love some pizza right now')
  check(
    '[with-marker] ambiguous text reaches model path (stubbed)',
    r.source === 'model' && r.intent.intent === 'open_app' && r.intent.target === 'chrome',
    JSON.stringify(r)
  )

  // 4) State reflects the install status.
  const state = aiService.getState()
  check(
    '[with-marker] getState reports no install error',
    state.loadError == null || !/not installed/i.test(state.loadError),
    JSON.stringify(state)
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(outDir, { recursive: true, force: true })
  rmSync('scripts/_loader.mjs', { force: true })
  rmSync('scripts/_transformers-stub.mjs', { force: true })
}

if (failed > 0) {
  console.log(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nAll AI install-marker checks passed')
