/**
 * Gemini-backed intent parsing service.
 * All reasoning and intent classification are delegated to the API.
 */

import {
  AI_CHANNEL_CHECK_CONNECTION,
  AI_CHANNEL_PARSE_INTENT,
  type AICheckConnectionResult,
  type AIConfigState,
  type AIParseResult,
  type AIState,
  type Intent
} from '../shared/ai'
 
const GEMINI_MODEL = 'gemini-2.5-flash-lite'
const API_TIMEOUT_MS = 15_000

const SYSTEM_PROMPT = [
  'You are the reasoning and intent engine for a desktop voice assistant.',
  'Read the transcript and output exactly ONE JSON object.',
  'You MUST output JSON only — no prose, no markdown fences, no explanation.',
  '',
  'Allowed schemas (pick exactly one object):',
  '  {"intent":"open_app","target":"<app name, lower case, e.g. chrome | vscode | discord | spotify | notepad>"}',
  '  {"intent":"open_website","target":"<site name or domain, lower case, no protocol>"}',
  '  {"intent":"search_web","query":"<search query, plain text>"}',
  '  {"intent":"unknown"}',
  '',
  'Infer user intent from natural language robustly. If ambiguous or not actionable, return {"intent":"unknown"}.'
].join('\n')

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function normalizeApp(raw: string): string {
  return raw.toLowerCase().trim()
}

function normalizeSite(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '')
}

function validateIntent(value: unknown): Intent | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  switch (v.intent) {
    case 'open_app': {
      if (typeof v.target !== 'string' || !v.target.trim()) return null
      return { intent: 'open_app', target: normalizeApp(v.target) }
    }
    case 'open_website': {
      if (typeof v.target !== 'string' || !v.target.trim()) return null
      return { intent: 'open_website', target: normalizeSite(v.target) }
    }
    case 'search_web': {
      if (typeof v.query !== 'string' || !v.query.trim()) return null
      return { intent: 'search_web', query: v.query.trim() }
    }
    case 'unknown':
      return { intent: 'unknown' }
    default:
      return null
  }
}

/** Find the first balanced JSON object substring in `text` and parse it. */
function extractFirstJsonObject(text: string): unknown | null {
  let depth = 0
  let start = -1
  let inString = false
  let escape = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0 && start !== -1) {
        const slice = text.slice(start, i + 1)
        try {
          return JSON.parse(slice)
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

class AIService {
  private apiKey = ''
  private lastError: string | undefined

  getState(): AIState {
    return {
      provider: 'gemini',
      configured: this.apiKey.trim().length > 0,
      model: GEMINI_MODEL,
      lastError: this.lastError
    }
  }

  getConfigState(): AIConfigState {
    return { configured: this.apiKey.trim().length > 0 }
  }

  setApiKey(apiKey: string): void {
    this.apiKey = apiKey.trim()
    console.info('[ai] Gemini API key updated', {
      configured: this.apiKey.length > 0
    })
  }

  async checkConnection(): Promise<AICheckConnectionResult> {
    if (!this.apiKey.trim()) {
      console.warn('[ai] Connection check skipped: API key missing')
      return { connected: false, error: 'Gemini API key is not set' }
    }
    try {
      console.info('[ai] Checking Gemini connectivity…')
      await withTimeout(this.runModel('Health check: return {"intent":"unknown"} only.'), API_TIMEOUT_MS, 'Gemini connection timed out')
      this.lastError = undefined
      console.info('[ai] Gemini connectivity check succeeded')
      return { connected: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.lastError = message
      console.error('[ai] Gemini connectivity check failed', { error: message })
      return { connected: false, error: message }
    }
  }

  async parseIntent(text: string): Promise<AIParseResult> {
    const trimmed = text?.trim?.() ?? ''
    if (!trimmed) return { intent: { intent: 'unknown' }, source: 'fallback' }
    if (!this.apiKey.trim()) {
      console.warn('[ai] parseIntent skipped: API key missing')
      return { intent: { intent: 'unknown' }, source: 'fallback', error: 'Gemini API key is not set' }
    }

    try {
      console.info('[ai] parseIntent request started', {
        chars: trimmed.length
      })
      const raw = await withTimeout(this.runModel(trimmed), API_TIMEOUT_MS, 'Gemini request timed out')
      const parsed = extractFirstJsonObject(raw)
      const validated = validateIntent(parsed)
      if (validated) {
        this.lastError = undefined
        console.info('[ai] parseIntent succeeded', { intent: validated.intent })
        return { intent: validated, source: 'api', rawModelText: raw }
      }
      console.warn('[ai] parseIntent returned unparsable payload')
      return { intent: { intent: 'unknown' }, source: 'api', rawModelText: raw }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.lastError = message
      console.error('[ai] parseIntent failed', { error: message })
      return { intent: { intent: 'unknown' }, source: 'fallback', error: message }
    }
  }

  private async runModel(userText: string): Promise<string> {
    const endpoint =
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent` +
      `?key=${encodeURIComponent(this.apiKey)}`

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: SYSTEM_PROMPT }]
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: userText }]
          }
        ],
        generationConfig: {
          temperature: 0,
          topP: 0.95,
          maxOutputTokens: 200,
          responseMimeType: 'application/json'
        }
      })
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`Gemini API HTTP ${response.status}: ${body.slice(0, 240)}`)
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string }>
        }
      }>
    }
    const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? ''
    return text.trim()
  }
}

export const aiService = new AIService()

export { AI_CHANNEL_CHECK_CONNECTION, AI_CHANNEL_PARSE_INTENT }
