import { useCallback, useEffect, useRef, useState } from 'react'
import './App.css'

import type { STTDevicePreference, STTDeviceState } from '../electron/shared/stt'
import type { AIParseResult, AIState } from '../electron/shared/ai'

const LS_INPUT = 'alice-audio-input-id'
const LS_OUTPUT = 'alice-audio-output-id'

/** Tuning for silence end-detection (passed into AudioWorklet — runs on the mic audio thread). */
const SILENCE_RMS_MAX = 220
const SILENCE_MS_TO_STOP = 5000

function formatDeviceLabel(device: MediaDeviceInfo, kind: 'input' | 'output') {
  if (device.label?.trim()) {
    return device.label.trim()
  }
  const short = device.deviceId ? `${device.deviceId.slice(0, 8)}…` : 'unknown'
  return kind === 'input' ? `Microphone (${short})` : `Speaker (${short})`
}

function App() {
  const [status, setStatus] = useState('Initializing…')
  const [partial, setPartial] = useState('')
  const [finalText, setFinalText] = useState('')
  const [isRecording, setIsRecording] = useState(false)
  const [isProcessing, setIsProcessing] = useState(false)

  const [inputDevices, setInputDevices] = useState<MediaDeviceInfo[]>([])
  const [outputDevices, setOutputDevices] = useState<MediaDeviceInfo[]>([])
  const [selectedInputId, setSelectedInputId] = useState(() => localStorage.getItem(LS_INPUT) ?? '')
  const [selectedOutputId, setSelectedOutputId] = useState(() => localStorage.getItem(LS_OUTPUT) ?? '')

  const [computeDevice, setComputeDevice] = useState<STTDeviceState | null>(null)
  const [computeBusy, setComputeBusy] = useState(false)

  const [intent, setIntent] = useState<AIParseResult | null>(null)
  const [intentLoading, setIntentLoading] = useState(false)
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null)
  const [aiState, setAiState] = useState<AIState | null>(null)
  const [aiStateLoading, setAiStateLoading] = useState(true)
  const [aiConnectionChecking, setAiConnectionChecking] = useState(false)
  const [aiConnected, setAiConnected] = useState<boolean | null>(null)
  const [aiConnectionError, setAiConnectionError] = useState<string | null>(null)
  /** Dedupe parsing: same final transcript should not re-trigger the model. */
  const lastParsedTextRef = useRef<string>('')

  const sessionRef = useRef<number | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const workletRef = useRef<AudioWorkletNode | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const previewAudioRef = useRef<HTMLAudioElement>(null)

  /** Only for stale-closure: worklet port handler must call latest stopRecording. */
  const stoppingRef = useRef(false)
  const stopRecordingRef = useRef<() => Promise<void>>(async () => {})

  // ---- Device enumeration -------------------------------------------------

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setStatus('Cannot list devices (mediaDevices unavailable)')
      return
    }
    try {
      const list = await navigator.mediaDevices.enumerateDevices()
      setInputDevices(list.filter((d) => d.kind === 'audioinput'))
      setOutputDevices(list.filter((d) => d.kind === 'audiooutput'))
    } catch (error) {
      console.error(error)
      setStatus('Could not enumerate audio devices')
    }
  }, [])

  useEffect(() => {
    void refreshDevices()
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices)
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevices)
    }
  }, [refreshDevices])

  useEffect(() => {
    const api = window.electronAPI
    if (!api?.stt) return
    void api.stt
      .getDevice()
      .then((device) => {
        setComputeDevice(device)
        setStatus('Ready')
      })
      .catch((err) => {
        console.error(err)
      })
  }, [])

  const refreshAiStatus = useCallback(async () => {
    const api = window.electronAPI
    if (!api?.ai?.getState || !api.ai.getConfig || !api.ai.checkConnection) return

    console.info('[ui][ai] Refreshing Gemini status')
    setAiStateLoading(true)
    try {
      const [state, config] = await Promise.all([api.ai.getState(), api.ai.getConfig()])
      setAiState(state)
      setAiConfigured(config.configured)
      console.info('[ui][ai] AI state loaded', {
        configured: config.configured,
        model: state.model,
        provider: state.provider
      })

      if (!config.configured) {
        setAiConnected(false)
        setAiConnectionError('Gemini API key is not set')
        console.warn('[ui][ai] Gemini key missing; connection check skipped')
        return
      }

      setAiConnectionChecking(true)
      setAiConnectionError(null)
      console.info('[ui][ai] Checking Gemini connection…')
      const conn = await api.ai.checkConnection()
      setAiConnected(conn.connected)
      setAiConnectionError(conn.error ?? null)
      if (conn.connected) {
        console.info('[ui][ai] Gemini connected')
      } else {
        console.error('[ui][ai] Gemini not connected', { error: conn.error ?? 'unknown' })
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setAiConnected(false)
      setAiConnectionError(message)
      console.error('[ui][ai] Failed to refresh Gemini status', { error: message })
    } finally {
      setAiConnectionChecking(false)
      setAiStateLoading(false)
    }
  }, [])

  useEffect(() => {
    const api = window.electronAPI
    if (!api?.ai?.getConfig || !api.ai.setApiKey) return

    let cancelled = false
    setAiStateLoading(true)
    void api.ai
      .getConfig()
      .then(async (config) => {
        if (cancelled) return
        if (config.configured) {
          await refreshAiStatus()
          return
        }
        const entered = window.prompt(
          'Enter your Gemini API key. It will be stored locally in app settings.'
        )
        if (!entered?.trim()) {
          setAiConfigured(false)
          setAiConnected(false)
          setAiConnectionError('Gemini API key is required for API calls')
          setAiStateLoading(false)
          setStatus('Gemini API key is required for intent parsing')
          console.warn('[ui][ai] User skipped Gemini API key prompt')
          return
        }
        const next = await api.ai.setApiKey(entered.trim())
        if (cancelled) return
        setAiConfigured(next.configured)
        console.info('[ui][ai] Gemini API key saved; refreshing status')
        await refreshAiStatus()
      })
      .catch((err) => {
        if (cancelled) return
        setAiConfigured(false)
        setAiConnected(false)
        setAiConnectionError(err instanceof Error ? err.message : String(err))
        setAiStateLoading(false)
        setStatus(`AI setup failed: ${err instanceof Error ? err.message : String(err)}`)
        console.error('[ui][ai] Initial AI setup failed', {
          error: err instanceof Error ? err.message : String(err)
        })
      })

    return () => {
      cancelled = true
    }
  }, [refreshAiStatus])

  useEffect(() => {
    // Keep the top status line aligned with real startup phases.
    if (aiStateLoading || aiConnectionChecking) {
      setStatus('Initializing AI…')
      return
    }
    if (aiConfigured === false) {
      setStatus('Gemini API key is required for intent parsing')
      return
    }
    if (aiConnected === false && aiConnectionError) {
      setStatus(`Gemini unavailable: ${aiConnectionError}`)
      return
    }
    if (!isRecording && !isProcessing) {
      setStatus('Ready')
    }
  }, [aiStateLoading, aiConnectionChecking, aiConfigured, aiConnected, aiConnectionError, isRecording, isProcessing])

  const changeComputeDevice = useCallback(async (pref: STTDevicePreference) => {
    const api = window.electronAPI
    if (!api?.stt) return
    setComputeBusy(true)
    try {
      const next = await api.stt.setDevice(pref)
      setComputeDevice(next)
    } catch (error) {
      console.error(error)
      setStatus(
        `Failed to change compute device: ${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      setComputeBusy(false)
    }
  }, [])

  useEffect(() => {
    if (selectedInputId) localStorage.setItem(LS_INPUT, selectedInputId)
    else localStorage.removeItem(LS_INPUT)
  }, [selectedInputId])

  useEffect(() => {
    if (selectedOutputId) localStorage.setItem(LS_OUTPUT, selectedOutputId)
    else localStorage.removeItem(LS_OUTPUT)
  }, [selectedOutputId])

  useEffect(() => {
    const el = previewAudioRef.current
    if (!el || !selectedOutputId) return
    type SinkCapable = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }
    const cap = el as SinkCapable
    if (typeof cap.setSinkId !== 'function') return
    void cap.setSinkId(selectedOutputId).catch(() => {})
  }, [selectedOutputId])

  // ---- STT event subscriptions -------------------------------------------

  useEffect(() => {
    const api = window.electronAPI
    if (!api?.stt) {
      setStatus('STT bridge unavailable (preload not loaded)')
      return
    }

    const offStatus = api.stt.onStatus(({ status: s, detail }) => {
      switch (s) {
        case 'loading':
          setStatus(detail ? `Loading STT engine (${detail})` : 'Loading STT engine…')
          break
        case 'ready':
          setStatus('Ready')
          break
        case 'listening':
          setStatus('Listening — stops automatically after 5s of silence')
          break
        case 'transcribing':
          setStatus('Finalizing transcript…')
          break
        case 'idle':
          setStatus('Ready')
          break
        case 'error':
          setStatus(`Error${detail ? `: ${detail}` : ''}`)
          break
      }
    })
    const offPartial = api.stt.onPartial(({ sessionId, text }) => {
      if (sessionRef.current === sessionId) setPartial(text)
    })
    const offFinal = api.stt.onFinal(({ sessionId, text }) => {
      if (sessionRef.current === sessionId) {
        setFinalText(text)
        setPartial('')
      }
    })

    void api.ai?.getState?.().catch(() => {})

    return () => {
      offStatus()
      offPartial()
      offFinal()
    }
  }, [])

  // ---- Cleanup on unmount -------------------------------------------------

  const teardownCapture = useCallback(() => {
    workletRef.current?.disconnect()
    workletRef.current = null
    sourceRef.current?.disconnect()
    sourceRef.current = null
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {})
      audioCtxRef.current = null
    }
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }, [])

  useEffect(() => {
    return () => {
      teardownCapture()
    }
  }, [teardownCapture])

  // ---- Recording control --------------------------------------------------

  const stopRecording = useCallback(async () => {
    if (stoppingRef.current) return
    const api = window.electronAPI
    const id = sessionRef.current
    if (id == null) return

    stoppingRef.current = true
    setIsProcessing(true)
    setIsRecording(false)
    setStatus('Finalizing transcript…')

    teardownCapture()

    try {
      const { text } = await api.stt.stop(id)
      if (text) setFinalText(text)
    } catch (error) {
      console.error(error)
      setStatus(`Failed to finalize: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      sessionRef.current = null
      setIsProcessing(false)
      stoppingRef.current = false
    }
  }, [teardownCapture])

  useEffect(() => {
    stopRecordingRef.current = stopRecording
  }, [stopRecording])

  // Auto-parse intent whenever a new final transcript arrives.
  useEffect(() => {
    const text = finalText.trim()
    if (!text) return
    if (text === lastParsedTextRef.current) return
    lastParsedTextRef.current = text
    const api = window.electronAPI
    if (!api?.ai?.parseIntent) return

    let cancelled = false
    setIntentLoading(true)
    setIntent(null)
    console.info('[ui][ai] Intent parse started', { chars: text.length })
    void api.ai
      .parseIntent(text)
      .then((result) => {
        if (!cancelled) {
          setIntent(result)
          console.info('[ui][ai] Intent parse completed', {
            source: result.source,
            intent: result.intent.intent
          })
        }
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[ui][ai] Intent parse failed', {
          error: err instanceof Error ? err.message : String(err)
        })
        setIntent({
          intent: { intent: 'unknown' },
          source: 'fallback',
          error: err instanceof Error ? err.message : String(err)
        })
      })
      .finally(() => {
        if (!cancelled) setIntentLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [finalText])

  useEffect(() => {
    console.info('[ui][ai] Status snapshot', {
      aiStateLoading,
      aiConnectionChecking,
      aiConfigured,
      aiConnected,
      aiConnectionError,
      intentLoading
    })
  }, [aiStateLoading, aiConnectionChecking, aiConfigured, aiConnected, aiConnectionError, intentLoading])

  const startRecording = async () => {
    if (isRecording || isProcessing) return
    const api = window.electronAPI
    if (!api?.stt) {
      setStatus('STT bridge unavailable')
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined') {
      setStatus('Audio capture not supported in this environment')
      return
    }

    setPartial('')
    setFinalText('')
    stoppingRef.current = false

    try {
      const audioConstraints: MediaTrackConstraints =
        selectedInputId === '' ? {} : { deviceId: { exact: selectedInputId } }
      audioConstraints.echoCancellation = true
      audioConstraints.noiseSuppression = true
      audioConstraints.channelCount = 1

      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints })
      streamRef.current = stream

      void refreshDevices()

      // Start the main-process session first so the whisper-server is warm
      // before we begin streaming chunks.
      const { sessionId } = await api.stt.start()
      sessionRef.current = sessionId

      const ctx = new AudioContext()
      audioCtxRef.current = ctx
      await ctx.audioWorklet.addModule('/stt-worklet.js')

      const source = ctx.createMediaStreamSource(stream)
      sourceRef.current = source
      const node = new AudioWorkletNode(ctx, 'pcm-downsampler', {
        processorOptions: {
          silenceRmsMax: SILENCE_RMS_MAX,
          silenceMsToStop: SILENCE_MS_TO_STOP
        }
      })
      workletRef.current = node

      type WorkletMsg = { type: 'pcm'; buffer: ArrayBuffer } | { type: 'end_silence' }

      node.port.onmessage = (event: MessageEvent<WorkletMsg>) => {
        const id = sessionRef.current
        if (id == null || stoppingRef.current) return

        const msg = event.data
        if (msg.type === 'end_silence') {
          void stopRecordingRef.current()
          return
        }
        if (msg.type === 'pcm' && msg.buffer?.byteLength) {
          void api.stt.sendChunk(id, msg.buffer).catch((err) => {
            console.error('sendChunk failed', err)
          })
        }
      }

      source.connect(node)
      // Worklet must be connected somewhere for `process()` to fire reliably,
      // but we don't actually want to play mic back — connect to a muted gain.
      const sink = ctx.createGain()
      sink.gain.value = 0
      node.connect(sink).connect(ctx.destination)

      setIsRecording(true)
      setStatus('Listening — stops automatically after 5s of silence')
    } catch (error) {
      console.error(error)
      teardownCapture()
      sessionRef.current = null
      setIsRecording(false)
      setStatus(
        error instanceof Error && error.name === 'NotFoundError'
          ? 'Selected microphone not found — pick another or Refresh devices'
          : `Failed to start: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  const buttonLabel = isProcessing
    ? 'Transcribing…'
    : isRecording
      ? 'Listening…'
      : 'Start Recording'

  const statusTone = isRecording
    ? 'listening'
    : isProcessing
      ? 'processing'
      : status.startsWith('Error') || status.startsWith('Failed')
        ? 'error'
        : 'idle'

  const genericInputLabels = inputDevices.length > 0 && inputDevices.every((d) => !d.label)

  return (
    <div className="alice-shell">
      <audio ref={previewAudioRef} style={{ display: 'none' }} />

      <div className="alice-orb alice-orb--one" />
      <div className="alice-orb alice-orb--two" />
      <div className="alice-card">
        <p className="alice-kicker">Desktop Voice Assistant</p>
        <h1>Alice</h1>
        <p className="alice-subtitle">
          Local STT via bundled whisper.cpp. Silence is detected from the live mic PCM inside an AudioWorklet (browsers
          do not expose a dedicated silence-from-microphone event). Recording ends after 5 seconds of quiet; use Stop
          now to cut short.
        </p>

        <div className="alice-devices">
          <div className="alice-device-row">
            <label htmlFor="alice-compute">Compute device</label>
            <select
              id="alice-compute"
              className="alice-select"
              value={computeDevice?.preference ?? 'auto'}
              onChange={(e) => void changeComputeDevice(e.target.value as STTDevicePreference)}
              disabled={isRecording || isProcessing || computeBusy || !computeDevice}
            >
              <option value="auto">Auto — GPU when available, otherwise CPU</option>
              <option value="cpu">CPU only</option>
              <option value="gpu" disabled={computeDevice ? !computeDevice.gpuAvailable : false}>
                GPU (NVIDIA){computeDevice && !computeDevice.gpuAvailable ? ' — not bundled' : ''}
              </option>
            </select>
            {computeDevice ? (
              <p className="alice-device-hint">
                {computeDevice.active
                  ? `Currently running on ${computeDevice.active.toUpperCase()}.`
                  : 'Engine starts on the first recording.'}
                {computeDevice.fallbackReason ? ` ${computeDevice.fallbackReason}` : ''}
                {!computeDevice.gpuAvailable
                  ? ' GPU build not bundled — reinstall with the CUDA package to enable GPU.'
                  : ''}
              </p>
            ) : null}
          </div>

          <div className="alice-device-row">
            <label htmlFor="alice-input">Microphone (input)</label>
            <select
              id="alice-input"
              className="alice-select"
              value={selectedInputId}
              onChange={(e) => setSelectedInputId(e.target.value)}
              disabled={isRecording || isProcessing}
            >
              <option value="">Default — system picks the mic</option>
              {inputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {formatDeviceLabel(d, 'input')}
                </option>
              ))}
            </select>
          </div>

          <div className="alice-device-row">
            <label htmlFor="alice-output">Speakers / headphones (output)</label>
            <select
              id="alice-output"
              className="alice-select"
              value={selectedOutputId}
              onChange={(e) => setSelectedOutputId(e.target.value)}
              disabled={isRecording || isProcessing}
            >
              <option value="">Default — system picks playback</option>
              {outputDevices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {formatDeviceLabel(d, 'output')}
                </option>
              ))}
            </select>
            <p className="alice-device-hint">
              Recording always uses the microphone selected above. Output is reserved for in-app playback (e.g. future
              voice replies).
            </p>
          </div>

          <div className="alice-refresh-row">
            <button
              type="button"
              className="alice-refresh"
              onClick={() => void refreshDevices()}
              disabled={isRecording || isProcessing}
            >
              Refresh devices
            </button>
            {genericInputLabels ? (
              <p className="alice-device-hint" style={{ margin: 0, flex: 1 }}>
                Names appear after the first mic grant — start once then refresh.
              </p>
            ) : null}
          </div>
        </div>

        <button
          className="alice-button"
          onClick={() => void startRecording()}
          disabled={isProcessing || isRecording}
        >
          {buttonLabel}
        </button>

        {isRecording ? (
          <button type="button" className="alice-refresh" onClick={() => void stopRecording()} disabled={isProcessing}>
            Stop now
          </button>
        ) : null}

        <div className={`alice-status alice-status--${statusTone}`}>{status}</div>

        <div className="alice-transcript">
          <p className="alice-transcript-label">Transcript</p>
          <p className="alice-transcript-text">
            {finalText || partial || 'Your speech text will appear here in real time.'}
          </p>
          {partial && finalText ? <p className="alice-transcript-partial">{partial}</p> : null}
        </div>

        <div className="alice-transcript">
          <p className="alice-transcript-label">
            Intent
            {intent ? (
              <span className="alice-transcript-partial" style={{ marginLeft: 8 }}>
                ({intent.source}
                {intent.source === 'api' ? ' · Gemini API' : ''})
              </span>
            ) : null}
          </p>
          {intentLoading ? (
            <p className="alice-transcript-text">Parsing intent with Gemini…</p>
          ) : intent ? (
            <>
              <pre
                className="alice-transcript-text"
                style={{ whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, monospace', margin: 0 }}
              >
                {JSON.stringify(intent.intent, null, 2)}
              </pre>
              {intent.error ? (
                <p className="alice-transcript-partial">Intent parsing failed: {intent.error}</p>
              ) : null}
            </>
          ) : (
            <p className="alice-transcript-text">
              {aiConfigured === false
                ? 'Set a Gemini API key to enable intent parsing.'
                : 'The parsed intent JSON will appear here after each transcript.'}
            </p>
          )}
        </div>

        <div className="alice-transcript">
          <p className="alice-transcript-label">Gemini Status</p>
          {aiStateLoading ? (
            <p className="alice-transcript-text">Loading AI status…</p>
          ) : (
            <>
              <p className="alice-transcript-text" style={{ marginBottom: 6 }}>
                Provider: {aiState?.provider ?? 'gemini'} {aiState?.model ? `(${aiState.model})` : ''}
              </p>
              <p className="alice-transcript-text" style={{ marginBottom: 6 }}>
                API key: {aiConfigured ? 'Configured' : 'Missing'}
              </p>
              <p className="alice-transcript-text" style={{ marginBottom: 0 }}>
                Connection:{' '}
                {aiConnectionChecking ? 'Checking…' : aiConnected ? 'Connected' : 'Not connected'}
              </p>
              {(aiConnectionError || aiState?.lastError || intentLoading) && (
                <p className="alice-transcript-partial">
                  {intentLoading
                    ? 'Intent request in progress…'
                    : `Details: ${aiConnectionError ?? aiState?.lastError ?? 'Unknown error'}`}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export default App
