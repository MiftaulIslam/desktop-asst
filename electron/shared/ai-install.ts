/**
 * Shared constants describing where the installer writes AI model assets and
 * the marker file the runtime uses to verify a successful install.
 *
 * These values are referenced from:
 *   - electron/services/ai.ts          (runtime resolution)
 *   - build/installer/install-models.nsh (installer download target)
 *   - scripts/generate-model-manifest.mjs (manifest generation)
 *
 * Keep these in sync with the NSIS macro literals in install-models.nsh — NSIS
 * cannot import this TypeScript file at compile time.
 */

import path from 'node:path'

/** Folder name under %LocalAppData% used as the install root. */
export const AI_INSTALL_ROOT_DIR = 'Alice'

/** Subfolder of the install root that holds extracted model files. */
export const AI_MODELS_SUBDIR = 'models'

/** Marker file written by installer once all SHA-256 checks pass. */
export const AI_INSTALL_MARKER_FILENAME = 'manifest.version.json'

/**
 * Resolve the absolute models directory under LocalAppData on Windows or its
 * platform equivalent elsewhere (used in dev/tests). Pass `process.env` so the
 * resolver stays pure and easy to unit test.
 */
export function resolveLocalAppDataModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  // Windows production path: %LocalAppData%\Alice\models
  const localAppData = env.LOCALAPPDATA
  if (localAppData && localAppData.trim()) {
    return path.join(localAppData, AI_INSTALL_ROOT_DIR, AI_MODELS_SUBDIR)
  }
  // POSIX dev fallback so the same code works on macOS/Linux while iterating.
  const home = env.HOME || env.USERPROFILE || ''
  return path.join(home, '.alice', AI_MODELS_SUBDIR)
}

/** Absolute path of the marker file inside the models directory. */
export function resolveInstallMarkerPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveLocalAppDataModelsDir(env), AI_INSTALL_MARKER_FILENAME)
}

/** Shape of the marker JSON written by the installer. */
export interface InstallMarker {
  manifestVersion: string
  installedAt: string
  files: { relativePath: string; sha256: string; size: number }[]
}

/** Shape of the manifest the installer downloads from the configurable URL. */
export interface ModelManifest {
  /** Semantic version of the manifest itself, bumped when files change. */
  version: string
  /** Optional human label shown in installer (e.g. "Alice Models 2026.05.13"). */
  label?: string
  files: ModelManifestFile[]
}

export interface ModelManifestFile {
  /** Path relative to the models directory (forward slashes). */
  relativePath: string
  /** Absolute HTTPS URL the installer downloads from. */
  url: string
  /** Expected file size in bytes (used for early sanity check + progress). */
  size: number
  /** Lower-case hex SHA-256 of the downloaded bytes. */
  sha256: string
}
