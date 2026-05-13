import { BrowserWindow, app } from 'electron'
import { ChildProcessByStdio, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { cpus } from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'

import {
  STT_EVENT_FINAL,
  STT_EVENT_PARTIAL,
  STT_EVENT_STATUS,
  type STTActiveDevice,
  type STTDevicePreference,
  type STTDeviceState,
  type STTFinalEvent,
  type STTPartialEvent,
  type STTStatusEvent
} from '../shared/stt'

/**
 * Manages a bundled `whisper-server.exe` sidecar (whisper.cpp v1.8.4) that exposes
 * an OpenAI-compatible /inference HTTP endpoint on localhost. Two variants ship in
 * the app resources:
 *   - `resources/whisper`        BLAS x64 build, runs on every Windows machine
 *   - `resources/whisper-cuda`   cuBLAS 12.x x64 build, uses NVIDIA GPU
 *
 * The user's preference (auto|cpu|gpu) is stored in main's electron-store. Auto
 * tries GPU when NVIDIA libraries are present and gracefully falls back to CPU
 * if the GPU build fails to start.
 */

// --- runtime path resolution -------------------------------------------------

function isProductionPackaged(): boolean {
  return app.isPackaged
}

function resolveResourceRoot(): string {
  if (isProductionPackaged()) return process.resourcesPath
  return path.join(process.env.APP_ROOT || process.cwd(), 'resources')
}

function blasDir(): string {
  return path.join(resolveResourceRoot(), 'whisper')
}
function cudaDir(): string {
  return path.join(resolveResourceRoot(), 'whisper-cuda')
}
function modelPath(): string {
  return path.join(resolveResourceRoot(), 'models', 'ggml-base.en.bin')
}

function variantHasBinary(dir: string): boolean {
  return existsSync(path.join(dir, 'whisper-server.exe'))
}

function isGpuVariantAvailable(): boolean {
  return variantHasBinary(cudaDir()) && existsSync(path.join(cudaDir(), 'cublas64_12.dll'))
}

// --- helpers -----------------------------------------------------------------

async function pickFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr && typeof addr === 'object') {
        const port = addr.port
        srv.close(() => resolve(port))
      } else {
        srv.close()
        reject(new Error('Could not allocate free port'))
      }
    })
  })
}

async function waitForServerReady(port: number, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown = null
  while (Date.now() < deadline) {
    try {
      const ctrl = new AbortController()
      const t = setTimeout(() => ctrl.abort(), 1000)
      const res = await fetch(`http://127.0.0.1:${port}/inference`, {
        method: 'GET',
        signal: ctrl.signal
      })
      clearTimeout(t)
      if (res.status > 0) return
    } catch (err) {
      lastErr = err
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  throw new Error(
    `whisper-server did not become ready within ${timeoutMs}ms` +
      (lastErr instanceof Error ? `: ${lastErr.message}` : '')
  )
}

function pcm16ToWav(pcm: Buffer, sampleRate = 16000): Buffer {
  const numChannels = 1
  const bitsPerSample = 16
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8)
  const blockAlign = numChannels * (bitsPerSample / 8)
  const dataSize = pcm.length
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(numChannels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, pcm])
}

// --- service -----------------------------------------------------------------

const SAMPLE_RATE = 16000
const PARTIAL_WINDOW_SECONDS = 12
const PARTIAL_INTERVAL_MS = 1500

interface ActiveSession {
  id: number
  pcmChunks: Buffer[]
  totalSamples: number
  partialTimer: NodeJS.Timeout | null
  partialInFlight: boolean
  closed: boolean
}

export class STTService {
  private proc: ChildProcessByStdio<null, Readable, Readable> | null = null
  private port: number | null = null
  private startPromise: Promise<void> | null = null
  private session: ActiveSession | null = null
  private sessionCounter = 0
  private win: BrowserWindow | null = null

  /** When true, the next whisper-server `exit` (e.g. SIGTERM from our kill) is expected — not an error. */
  private shuttingDownServer = false

  private preference: STTDevicePreference = 'auto'
  private active: STTActiveDevice | null = null
  private fallbackReason: string | undefined

  attachWindow(win: BrowserWindow): void {
    this.win = win
  }

  setInitialPreference(pref: STTDevicePreference): void {
    if (pref === 'auto' || pref === 'cpu' || pref === 'gpu') this.preference = pref
  }

  getDeviceState(): STTDeviceState {
    return {
      preference: this.preference,
      active: this.active,
      gpuAvailable: isGpuVariantAvailable(),
      fallbackReason: this.fallbackReason
    }
  }

  /** Change the preference. If a server is already running, restart it. */
  async setDevicePreference(pref: STTDevicePreference): Promise<STTDeviceState> {
    if (pref !== 'auto' && pref !== 'cpu' && pref !== 'gpu') {
      throw new Error(`Invalid device preference: ${pref}`)
    }
    if (pref === this.preference && this.proc) return this.getDeviceState()
    this.preference = pref
    this.fallbackReason = undefined

    // Stop any running server so the next session uses the new variant.
    if (this.proc) {
      this.disposeServer()
    }

    return this.getDeviceState()
  }

  private emitStatus(status: STTStatusEvent['status'], detail?: string): void {
    const payload: STTStatusEvent = { status, detail }
    this.win?.webContents.send(STT_EVENT_STATUS, payload)
  }

  private emitPartial(sessionId: number, text: string): void {
    const payload: STTPartialEvent = { sessionId, text }
    this.win?.webContents.send(STT_EVENT_PARTIAL, payload)
  }

  private emitFinal(sessionId: number, text: string): void {
    const payload: STTFinalEvent = { sessionId, text }
    this.win?.webContents.send(STT_EVENT_FINAL, payload)
  }

  /** Decide which variant directory + flags to use given the preference. */
  private resolveVariant(): { dir: string; useGpu: boolean; deviceLabel: STTActiveDevice } {
    const gpuOk = isGpuVariantAvailable()
    if (this.preference === 'gpu') {
      if (!gpuOk) throw new Error('GPU build not bundled in this app — use Auto or CPU')
      return { dir: cudaDir(), useGpu: true, deviceLabel: 'gpu' }
    }
    if (this.preference === 'cpu' || !gpuOk) {
      return { dir: blasDir(), useGpu: false, deviceLabel: 'cpu' }
    }
    // auto + gpu available
    return { dir: cudaDir(), useGpu: true, deviceLabel: 'gpu' }
  }

  private spawnServer(dir: string, useGpu: boolean, port: number) {
    const exe = path.join(dir, 'whisper-server.exe')
    const args = [
      '--model', modelPath(),
      '--host', '127.0.0.1',
      '--port', String(port),
      '--language', 'en',
      '--threads', String(Math.max(2, Math.min(8, Math.floor((cpus()?.length || 4) / 2)))),
      '--no-timestamps'
    ]
    if (!useGpu) args.push('--no-gpu')

    const child = spawn(exe, args, {
      cwd: dir, // dependent DLLs (libopenblas / cublas) live alongside the exe
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    child.stdout.on('data', (d: Buffer) => {
      process.stdout.write(`[whisper-server] ${d.toString()}`)
    })
    child.stderr.on('data', (d: Buffer) => {
      process.stderr.write(`[whisper-server] ${d.toString()}`)
    })

    return child
  }

  /** Start (or reuse) the whisper-server child process. */
  private async ensureRunning(): Promise<void> {
    if (this.proc && this.port) return
    if (this.startPromise) return this.startPromise

    this.startPromise = (async () => {
      if (!existsSync(modelPath())) {
        throw new Error(`Model not found at ${modelPath()} — run scripts/fetch-whisper.ps1`)
      }

      const variant = this.resolveVariant()
      if (!variantHasBinary(variant.dir)) {
        throw new Error(
          `whisper-server.exe not found at ${variant.dir} — run scripts/fetch-whisper.ps1`
        )
      }

      await this.startVariantWithFallback(variant)
    })()

    try {
      await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  private async startVariantWithFallback(variant: {
    dir: string
    useGpu: boolean
    deviceLabel: STTActiveDevice
  }): Promise<void> {
    const port = await pickFreePort()
    this.emitStatus(
      'loading',
      `Starting whisper-server (${variant.deviceLabel.toUpperCase()}) on 127.0.0.1:${port}`
    )

    const child = this.spawnServer(variant.dir, variant.useGpu, port)
    this.proc = child
    this.port = port

    let exitedEarly = false
    let exitDetail = ''
    const earlyExit = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => {
        exitedEarly = true
        exitDetail = `code=${code} signal=${signal ?? ''}`
        this.proc = null
        this.port = null
        this.startPromise = null
        resolve()
      })
    })

    try {
      await Promise.race([waitForServerReady(port), earlyExit])
      if (exitedEarly) throw new Error(`whisper-server exited before ready: ${exitDetail}`)

      this.active = variant.deviceLabel
      this.fallbackReason = undefined
      this.emitStatus('ready', `using ${variant.deviceLabel.toUpperCase()}`)

      // Re-bind exit handler for the post-ready lifetime.
      child.removeAllListeners('exit')
      child.on('exit', (code, signal) => {
        this.proc = null
        this.port = null
        this.startPromise = null
        this.active = null

        if (this.shuttingDownServer) {
          this.shuttingDownServer = false
          this.emitStatus(
            'idle',
            'STT engine stopped (normal). It will restart with your compute setting on the next recording.'
          )
          return
        }

        this.emitStatus('error', `whisper-server exited code=${code} signal=${signal ?? ''}`)
      })
    } catch (err) {
      // Clean the failed process if still alive.
      try {
        child.kill()
      } catch {
        /* noop */
      }

      const msg = err instanceof Error ? err.message : String(err)

      // Auto fallback: GPU failed → try CPU silently.
      if (this.preference === 'auto' && variant.useGpu) {
        this.fallbackReason = `GPU init failed: ${msg}`
        this.emitStatus('loading', `GPU failed (${msg}); falling back to CPU`)
        await this.startVariantWithFallback({
          dir: blasDir(),
          useGpu: false,
          deviceLabel: 'cpu'
        })
        return
      }

      this.active = null
      throw err
    }
  }

  /** Begin a new capture session. */
  async startSession(): Promise<{ sessionId: number; sampleRate: number }> {
    if (this.session && !this.session.closed) {
      this.session.closed = true
      if (this.session.partialTimer) clearInterval(this.session.partialTimer)
    }

    await this.ensureRunning()

    const id = ++this.sessionCounter
    const session: ActiveSession = {
      id,
      pcmChunks: [],
      totalSamples: 0,
      partialTimer: null,
      partialInFlight: false,
      closed: false
    }
    this.session = session

    session.partialTimer = setInterval(() => {
      void this.maybeRequestPartial(session)
    }, PARTIAL_INTERVAL_MS)

    this.emitStatus('listening', `session ${id}`)
    return { sessionId: id, sampleRate: SAMPLE_RATE }
  }

  appendChunk(sessionId: number, pcm: Buffer): void {
    if (!this.session || this.session.id !== sessionId || this.session.closed) return
    this.session.pcmChunks.push(pcm)
    this.session.totalSamples += pcm.length / 2
  }

  async stopSession(sessionId: number): Promise<{ text: string }> {
    const session = this.session
    if (!session || session.id !== sessionId) return { text: '' }
    session.closed = true
    if (session.partialTimer) {
      clearInterval(session.partialTimer)
      session.partialTimer = null
    }
    this.emitStatus('transcribing', `session ${sessionId} final`)

    const pcm = Buffer.concat(session.pcmChunks)
    if (pcm.length === 0) {
      this.emitStatus('idle')
      return { text: '' }
    }

    try {
      const text = await this.transcribe(pcm)
      this.emitFinal(sessionId, text)
      this.emitStatus('idle')
      return { text }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.emitStatus('error', msg)
      throw err
    } finally {
      if (this.session?.id === sessionId) this.session = null
    }
  }

  private async maybeRequestPartial(session: ActiveSession): Promise<void> {
    if (session.closed || session.partialInFlight) return
    if (session.totalSamples < SAMPLE_RATE) return

    session.partialInFlight = true
    try {
      const windowSamples = PARTIAL_WINDOW_SECONDS * SAMPLE_RATE
      const all = Buffer.concat(session.pcmChunks)
      const startByte = Math.max(0, all.length - windowSamples * 2)
      const slice = all.subarray(startByte)
      const text = await this.transcribe(slice)
      if (!session.closed) this.emitPartial(session.id, text)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.emitStatus('error', `partial failed: ${msg}`)
    } finally {
      session.partialInFlight = false
    }
  }

  private async transcribe(pcm: Buffer): Promise<string> {
    if (!this.port) throw new Error('whisper-server not running')
    const wav = pcm16ToWav(pcm, SAMPLE_RATE)

    const form = new FormData()
    const blob = new Blob([wav as unknown as ArrayBuffer], { type: 'audio/wav' })
    form.append('file', blob, 'audio.wav')
    form.append('temperature', '0.0')
    form.append('response_format', 'json')

    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 60_000)
    let res: Response
    try {
      res = await fetch(`http://127.0.0.1:${this.port}/inference`, {
        method: 'POST',
        body: form,
        signal: ctrl.signal
      })
    } finally {
      clearTimeout(t)
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`whisper-server HTTP ${res.status}: ${body.slice(0, 200)}`)
    }
    const data = (await res.json()) as { text?: string }
    return (data.text ?? '').trim()
  }

  private disposeServer(): void {
    if (!this.proc) {
      this.port = null
      this.active = null
      return
    }
    this.shuttingDownServer = true
    try {
      this.proc.kill()
    } catch {
      this.shuttingDownServer = false
    }
    this.proc = null
    this.port = null
    this.active = null
  }

  dispose(): void {
    if (this.session?.partialTimer) clearInterval(this.session.partialTimer)
    this.session = null
    this.disposeServer()
  }
}

export const sttService = new STTService()
