/**
 * Shared types/constants for the local intent parsing bridge.
 * Imported by main (electron/services/ai.ts), preload, and renderer.
 */

export const AI_CHANNEL_PARSE_INTENT = 'parse-intent'
export const AI_CHANNEL_GET_STATE = 'ai:get-state'

/** Outputs the model + validator are allowed to produce. */
export type Intent =
  | { intent: 'open_app'; target: string }
  | { intent: 'open_website'; target: string }
  | { intent: 'search_web'; query: string }
  | { intent: 'unknown' }

export type AIRuntime = 'gpu' | 'cpu'

export interface AIState {
  /** Compute mode the AI engine is using (mirrors the STT compute preference). */
  runtime: AIRuntime
  /** True after the local model has finished loading at least once. */
  modelReady: boolean
  /** True while the model is currently being loaded. */
  loading: boolean
  /** Last unrecoverable load error, if any. */
  loadError?: string
  /** Hugging Face id of the model the engine is wired to. */
  modelId: string
}

export interface AIParseResult {
  intent: Intent
  /** "rule" for deterministic regex-first match, "model" for Transformers.js, "fallback" if model failed. */
  source: 'rule' | 'model' | 'fallback'
  /** Raw model text (only present when source==="model"); useful for debugging in the UI. */
  rawModelText?: string
  /** Human-readable error from the AI service, if any. */
  error?: string
}
