// Offline sanity check for the rule-based intent pre-pass.
// We re-implement just the rule path here (mirrors electron/services/ai.ts)
// so the test does not require compiling the Electron main bundle nor
// downloading the LLM. If you change the rules, mirror the change here.

const APP_ALIASES = {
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
const KNOWN_SITES = {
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

const normalizeApp = (raw) => {
  const lower = raw.toLowerCase().trim()
  return APP_ALIASES[lower] ?? lower
}
const normalizeSite = (raw) =>
  raw.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '')

function ruleBasedIntent(input) {
  const text = (input ?? '').trim()
  if (!text) return { intent: 'unknown' }
  const lower = text.toLowerCase().replace(/[.!?]+$/g, '').trim()

  let m =
    lower.match(/^(?:search|google|bing|find)\s+(?:the\s+web\s+)?(?:for\s+)?(.+)$/) ||
    lower.match(/^(?:search\s+for|look\s+up)\s+(.+)$/)
  if (m && m[1]) {
    const q = m[1].trim()
    if (!/^[a-z0-9-]+\.[a-z]{2,}$/.test(q)) return { intent: 'search_web', query: q }
  }

  m =
    lower.match(/^(?:go\s+to|visit|navigate\s+to|open\s+(?:the\s+)?(?:website|site|page|url)\s+(?:of\s+)?)(.+)$/) ||
    lower.match(/^open\s+([a-z0-9-]+\.[a-z.]{2,}(?:\/\S*)?)$/)
  if (m && m[1]) return { intent: 'open_website', target: normalizeSite(m[1]) }

  m = lower.match(/^open\s+(.+)$/)
  if (m && m[1]) {
    const target = m[1].trim()
    const site = normalizeSite(target)
    if (KNOWN_SITES[site] || /\.[a-z]{2,}$/.test(site)) return { intent: 'open_website', target: site }
    const app = normalizeApp(target)
    if (APP_ALIASES[target] || APP_ALIASES[app] || /^[a-z0-9 ]+$/.test(target))
      return { intent: 'open_app', target: app }
  }
  m = lower.match(/^(?:launch|start|run|open\s+up)\s+(.+)$/)
  if (m && m[1]) return { intent: 'open_app', target: normalizeApp(m[1].trim()) }

  return { intent: 'unknown' }
}

const cases = [
  { input: 'open discord', expect: { intent: 'open_app', target: 'discord' } },
  { input: 'launch visual studio code', expect: { intent: 'open_app', target: 'vscode' } },
  { input: 'open youtube', expect: { intent: 'open_website', target: 'youtube' } },
  { input: 'go to github.com', expect: { intent: 'open_website', target: 'github.com' } },
  { input: 'search the web for best horror games', expect: { intent: 'search_web', query: 'best horror games' } },
  { input: 'google cute cat pictures', expect: { intent: 'search_web', query: 'cute cat pictures' } },
  { input: 'open vs code', expect: { intent: 'open_app', target: 'vscode' } },
  { input: 'visit https://reddit.com', expect: { intent: 'open_website', target: 'reddit.com' } },
  { input: '', expect: { intent: 'unknown' } }
]

let failed = 0
for (const c of cases) {
  const got = ruleBasedIntent(c.input)
  const ok = JSON.stringify(got) === JSON.stringify(c.expect)
  console.log(`${ok ? 'PASS' : 'FAIL'} "${c.input}" -> ${JSON.stringify(got)}`)
  if (!ok) {
    failed++
    console.log(`     expected ${JSON.stringify(c.expect)}`)
  }
}
process.exit(failed === 0 ? 0 : 1)
