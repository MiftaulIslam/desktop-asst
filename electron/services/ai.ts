/**
 * Local intent-parsing service.
 *
 * Strategy (production-grade, low-latency):
 *   1. Try a deterministic regex/keyword pre-pass. Most assistant commands
 *      ("open chrome", "search youtube for cats", "go to twitter.com") are
 *      perfectly unambiguous; running an LLM for them is wasteful.
 *   2. Fall back to a local Transformers.js text-generation pipeline that we
 *      lazily load once. The model is selected by runtime mode (GPU vs CPU).
 *   3. Whatever the model returns is parsed/validated against the strict
 *      Intent schema; anything off-spec collapses to {intent:"unknown"}.
 *
 * The service is a singleton — the model is loaded once, on demand, and
 * subsequent calls reuse it. All execution stays inside the Electron main
 * process; no Python, no Ollama, no cloud calls.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

import {
  AI_CHANNEL_PARSE_INTENT,
  type AIParseResult,
  type AIRuntime,
  type AIState,
  type Intent
} from '../shared/ai'

// `@xenova/transformers` is ESM and does heavy work at import time (registering
// onnxruntime backends), so we import lazily inside ensureModel().
type TransformersModule = typeof import('@xenova/transformers')
type TextGenerationPipeline = Awaited<ReturnType<TransformersModule['pipeline']>>

const MODEL_ID_GPU = 'Xenova/Phi-3-mini-4k-instruct'
const MODEL_ID_CPU = 'Xenova/TinyLlama-1.1B-Chat-v1.0'
const MODEL_INFERENCE_TIMEOUT_MS = 12000
const MAX_MODEL_INPUT_CHARS = 280

const SYSTEM_PROMPT = [
  'You are an intent parser for a desktop voice assistant.',
  'Read the user transcript and reply with ONE JSON object describing the intent.',
  'You MUST output JSON only — no prose, no markdown fences, no explanation.',
  '',
  'Allowed schemas (pick exactly one):',
  '  {"intent":"open_app","target":"<app name, lower case, e.g. chrome | vscode | discord | spotify | notepad>"}',
  '  {"intent":"open_website","target":"<site name or domain, lower case, no protocol>"}',
  '  {"intent":"search_web","query":"<search query, plain text>"}',
  '  {"intent":"unknown"}',
  '',
  'If the request does not clearly match the first three, return {"intent":"unknown"}.'
].join('\n')

const FEW_SHOTS: { user: string; assistant: string }[] = [
  { user: 'open discord', assistant: '{"intent":"open_app","target":"discord"}' },
  { user: 'launch visual studio code please', assistant: '{"intent":"open_app","target":"vscode"}' },
  { user: 'open youtube', assistant: '{"intent":"open_website","target":"youtube"}' },
  { user: 'go to github.com', assistant: '{"intent":"open_website","target":"github.com"}' },
  { user: 'search the web for best horror games', assistant: '{"intent":"search_web","query":"best horror games"}' },
  { user: 'what is the weather like', assistant: '{"intent":"unknown"}' }
]

const APP_ALIASES: Record<string, string> = {
  chrome: 'chrome',
  'google chrome': 'chrome',
  firefox: 'firefox',
  edge: 'edge',
  vscode: 'vscode',
  'vs code': 'vscode',
  'visual studio code': 'vscode',
  code: 'vscode',
  discord: 'discord',
  spotify: 'spotify',
  notepad: 'notepad',
  steam: 'steam',
  slack: 'slack',
  terminal: 'terminal',
  cmd: 'cmd',
  powershell: 'powershell'
}

const KNOWN_SITES: Record<string, string> = {
  youtube: 'youtube',
  google: 'google',
  github: 'github',
  twitter: 'twitter',
  x: 'x',
  reddit: 'reddit',
  facebook: 'facebook',
  instagram: 'instagram',
  netflix: 'netflix',
  twitch: 'twitch',
  amazon: 'amazon',
  wikipedia: 'wikipedia',
  gmail: 'gmail',
  linkedin: 'linkedin'
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function normalizeApp(raw: string): string {
  const lower = raw.toLowerCase().trim()
  return APP_ALIASES[lower] ?? lower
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

// ---------------------------------------------------------------------------
// Deterministic rule-based pre-pass
// ---------------------------------------------------------------------------

function ruleBasedIntent(input: string): Intent | null {
  const text = input.trim()
  if (!text) return null
  const lower = text.toLowerCase().replace(/[.!?]+$/g, '').trim()

  // search_web: "search (the web|google) for X", "google X", "search for X"
  let m =
    lower.match(/^(?:search|google|bing|find)\s+(?:the\s+web\s+)?(?:for\s+)?(.+)$/) ||
    lower.match(/^(?:search\s+for|look\s+up)\s+(.+)$/)
  if (m && m[1]) {
    const q = m[1].trim()
    // If it looks like a site lookup, prefer open_website handled below.
    if (!/^[a-z0-9-]+\.[a-z]{2,}$/.test(q)) {
      return { intent: 'search_web', query: q }
    }
  }

  // open_website: "go to X" / "open <domain>" / "open website X" / "visit X"
  m =
    lower.match(/^(?:go\s+to|visit|navigate\s+to|open\s+(?:the\s+)?(?:website|site|page|url)\s+(?:of\s+)?)(.+)$/) ||
    lower.match(/^open\s+([a-z0-9-]+\.[a-z.]{2,}(?:\/\S*)?)$/)
  if (m && m[1]) {
    return { intent: 'open_website', target: normalizeSite(m[1]) }
  }
  // "open youtube" -> if the word after "open" is a known website, prefer website.
  m = lower.match(/^open\s+(.+)$/)
  if (m && m[1]) {
    const target = m[1].trim()
    const site = normalizeSite(target)
    if (KNOWN_SITES[site] || /\.[a-z]{2,}$/.test(site)) {
      return { intent: 'open_website', target: site }
    }
    const app = normalizeApp(target)
    if (APP_ALIASES[target] || APP_ALIASES[app] || /^[a-z0-9 ]+$/.test(target)) {
      return { intent: 'open_app', target: app }
    }
  }
  // "launch X" / "start X" / "run X" -> open_app
  m = lower.match(/^(?:launch|start|run|open\s+up)\s+(.+)$/)
  if (m && m[1]) {
    return { intent: 'open_app', target: normalizeApp(m[1].trim()) }
  }

  return null
}

/**
 * Attempt rule-based intent extraction from comma/connector-separated clauses.
 * This avoids sending long multi-request transcripts to the local LLM when one
 * short actionable command is already present.
 */
function ruleBasedIntentFromClauses(input: string): Intent | null {
  const compact = input.replace(/\s+/g, ' ').trim()
  if (!compact) return null
  const chunks = compact
    .split(/\s*(?:,|;|\.|\band then\b|\bthen\b|\balso\b|\bafter that\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean)

  for (const chunk of chunks) {
    const hit = ruleBasedIntent(chunk)
    if (hit) return hit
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

// ---------------------------------------------------------------------------
// AI service singleton
// ---------------------------------------------------------------------------

interface ModelSource {
  mode: 'bundled' | 'remote-dev'
  localDir: string
}

function resolveBundledModelsRoot(): string {
  // Production .exe/.app: extraResources land under process.resourcesPath.
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'ai-models')
  }
  // Dev: load from workspace resources folder.
  const appRoot = process.env.APP_ROOT || process.cwd()
  return path.join(appRoot, 'resources', 'ai-models')
}

function resolveModelSource(): ModelSource {
  const localDir = resolveBundledModelsRoot()
  if (existsSync(localDir)) {
    return { mode: 'bundled', localDir }
  }
  // Dev-only convenience: if models are not staged locally, allow remote
  // download so `npm run dev` remains usable.
  return { mode: 'remote-dev', localDir }
}

class AIService {
  private runtime: AIRuntime = 'cpu'
  private modelId: string = MODEL_ID_CPU
  private generator: TextGenerationPipeline | null = null
  private loadPromise: Promise<TextGenerationPipeline> | null = null
  private modelReady = false
  private loadError: string | undefined
  private transformers: TransformersModule | null = null
  private modelSource: ModelSource = resolveModelSource()

  setRuntime(runtime: AIRuntime): void {
    if (runtime === this.runtime) return
    this.runtime = runtime
    const desiredModel = runtime === 'gpu' ? MODEL_ID_GPU : MODEL_ID_CPU
    if (desiredModel !== this.modelId) {
      // Drop the loaded pipeline so the next parse re-loads against the new model.
      this.generator = null
      this.loadPromise = null
      this.modelReady = false
      this.modelId = desiredModel
    }
  }

  private refreshModelSource(): ModelSource {
    this.modelSource = resolveModelSource()
    return this.modelSource
  }

  getState(): AIState {
    return {
      runtime: this.runtime,
      modelReady: this.modelReady,
      loading: this.loadPromise != null && !this.modelReady,
      loadError: this.loadError,
      modelId: this.modelId
    }
  }

  /**
   * Public entry point. Always returns a valid Intent — never throws.
   */
  async parseIntent(text: string): Promise<AIParseResult> {
    const trimmed = text?.trim?.() ?? ''
    if (!trimmed) return { intent: { intent: 'unknown' }, source: 'rule' }

    const ruled = ruleBasedIntent(trimmed)
    if (ruled) {
      return { intent: ruled, source: 'rule' }
    }
    const ruledFromClauses = ruleBasedIntentFromClauses(trimmed)
    if (ruledFromClauses) {
      return { intent: ruledFromClauses, source: 'rule' }
    }

    // Keep local inference responsive on CPU by capping prompt size.
    const modelInput =
      trimmed.length > MAX_MODEL_INPUT_CHARS
        ? trimmed.slice(0, MAX_MODEL_INPUT_CHARS)
        : trimmed

    // In packaged builds we require bundled local models. In dev, if local
    // models are absent we gracefully allow remote download as convenience.
    const source = this.refreshModelSource()
    if (app.isPackaged && source.mode !== 'bundled') {
      return {
        intent: { intent: 'unknown' },
        source: 'fallback',
        error:
          `Bundled AI models are missing at ${source.localDir}. ` +
          'Rebuild the installer with pre-bundled models.'
      }
    }

    // Model path. If load fails, fall back to "unknown" but report the reason.
    try {
      const generator = await withTimeout(
        this.ensureModel(),
        MODEL_INFERENCE_TIMEOUT_MS,
        'Model load timeout. Try a shorter command or switch to GPU mode.'
      )
      const raw = await withTimeout(
        this.runModel(generator, modelInput),
        MODEL_INFERENCE_TIMEOUT_MS,
        'Intent inference timeout. Try a shorter command.'
      )
      const parsed = extractFirstJsonObject(raw)
      const validated = validateIntent(parsed)
      if (validated) {
        return { intent: validated, source: 'model', rawModelText: raw }
      }
      return { intent: { intent: 'unknown' }, source: 'model', rawModelText: raw }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.loadError = message
      return { intent: { intent: 'unknown' }, source: 'fallback', error: message }
    }
  }

  private async ensureModel(): Promise<TextGenerationPipeline> {
    if (this.generator) return this.generator
    if (this.loadPromise) return this.loadPromise

    this.loadPromise = (async () => {
      const transformers = (this.transformers ??= await import('@xenova/transformers'))
      const source = this.refreshModelSource()
      const strictLocal = app.isPackaged || source.mode === 'bundled'

      transformers.env.allowLocalModels = true
      transformers.env.allowRemoteModels = !strictLocal
      transformers.env.useBrowserCache = false
      transformers.env.localModelPath = source.localDir

      const generator = (await transformers.pipeline('text-generation', this.modelId, {
        quantized: true,
        local_files_only: strictLocal
      } as unknown as Record<string, unknown>)) as TextGenerationPipeline
      this.generator = generator
      this.modelReady = true
      this.loadError = undefined
      return generator
    })().catch((err) => {
      this.loadPromise = null
      this.modelReady = false
      this.loadError = err instanceof Error ? err.message : String(err)
      throw err
    })

    return this.loadPromise
  }

  private async runModel(generator: TextGenerationPipeline, userText: string): Promise<string> {
    // Build a plain chat-style prompt. Both Phi-3 and TinyLlama tokenizers ship
    // chat templates inside the ONNX repos, so we let the pipeline apply them
    // when available; otherwise we hand-format with role tags.
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...FEW_SHOTS.flatMap((shot) => [
        { role: 'user', content: shot.user },
        { role: 'assistant', content: shot.assistant }
      ]),
      { role: 'user', content: userText }
    ]

    type ChatMessage = { role: string; content: string }
    type ChatTemplateOpts = { tokenize: boolean; add_generation_prompt: boolean }
    type ChatCapableTokenizer = {
      apply_chat_template?: (msgs: ChatMessage[], opts: ChatTemplateOpts) => string
    }

    let prompt: string
    const tokenizer = (generator as unknown as { tokenizer?: ChatCapableTokenizer }).tokenizer
    if (tokenizer?.apply_chat_template) {
      prompt = tokenizer.apply_chat_template(messages, {
        tokenize: false,
        add_generation_prompt: true
      })
    } else {
      prompt =
        messages
          .map((m) => `<|${m.role}|>\n${m.content}`)
          .join('\n') + '\n<|assistant|>\n'
    }

    type GenOpts = {
      max_new_tokens?: number
      temperature?: number
      do_sample?: boolean
      return_full_text?: boolean
    }
    type GenFn = (
      input: string,
      opts: GenOpts
    ) => Promise<{ generated_text?: string } | { generated_text?: string }[]>
    const generate = generator as unknown as GenFn
    const result = await generate(prompt, {
      max_new_tokens: 64,
      temperature: 0,
      do_sample: false,
      return_full_text: false
    })

    // Pipeline returns Array<{ generated_text: string }> | { generated_text: string }
    const arr = Array.isArray(result) ? result : [result]
    const first = arr[0] as { generated_text?: string } | undefined
    const text = first?.generated_text ?? ''
    // Some pipelines still return the prompt + completion even with
    // return_full_text:false on certain versions; strip prompt prefix if present.
    return text.startsWith(prompt) ? text.slice(prompt.length) : text
  }
}

export const aiService = new AIService()

export { AI_CHANNEL_PARSE_INTENT }
