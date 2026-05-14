/**
 * Shared types/constants for the Gemini-backed intent parsing bridge.
 * Imported by main, preload, and renderer.
 */

export const AI_CHANNEL_PARSE_INTENT = 'parse-intent'
export const AI_CHANNEL_GET_STATE = 'ai:get-state'
export const AI_CHANNEL_GET_CONFIG = 'ai:get-config'
export const AI_CHANNEL_SET_API_KEY = 'ai:set-api-key'
export const AI_CHANNEL_CHECK_CONNECTION = 'ai:check-connection'

/** Outputs the model + validator are allowed to produce. */
export type Intent =
  | { intent: 'open_app'; target: string }
  | { intent: 'open_website'; target: string }
  | { intent: 'search_web'; query: string }
  | { intent: 'unknown' }

export interface AIState {
  provider: 'gemini'
  configured: boolean
  model: string
  lastError?: string
}

export interface AIParseResult {
  intent: Intent
  source: 'api' | 'fallback'
  /** Raw API text (only present when source==="api"); useful for debugging in the UI. */
  rawModelText?: string
  /** Human-readable error from the AI service, if any. */
  error?: string
}

export interface AIConfigState {
  configured: boolean
}

export interface AICheckConnectionResult {
  connected: boolean
  error?: string
}
