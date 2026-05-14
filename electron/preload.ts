import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

import {
  STT_CHANNEL_CHUNK,
  STT_CHANNEL_GET_DEVICE,
  STT_CHANNEL_SET_DEVICE,
  STT_CHANNEL_START,
  STT_CHANNEL_STOP,
  STT_EVENT_FINAL,
  STT_EVENT_PARTIAL,
  STT_EVENT_STATUS,
  type STTDevicePreference,
  type STTDeviceState,
  type STTFinalEvent,
  type STTPartialEvent,
  type STTStartResult,
  type STTStatusEvent
} from './shared/stt'
import {
  AI_CHANNEL_CHECK_CONNECTION,
  AI_CHANNEL_GET_CONFIG,
  AI_CHANNEL_GET_STATE,
  AI_CHANNEL_PARSE_INTENT,
  AI_CHANNEL_SET_API_KEY,
  type AICheckConnectionResult,
  type AIConfigState,
  type AIParseResult,
  type AIState
} from './shared/ai'

type Unsubscribe = () => void

function subscribe<T>(channel: string, handler: (payload: T) => void): Unsubscribe {
  const wrapped = (_event: IpcRendererEvent, payload: T) => handler(payload)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.off(channel, wrapped)
}

contextBridge.exposeInMainWorld('electronAPI', {
  ping: () => ipcRenderer.invoke('ping'),

  runCommand: (command: string) => ipcRenderer.invoke('assistant-command', command),

  stt: {
    start: (): Promise<STTStartResult> => ipcRenderer.invoke(STT_CHANNEL_START),
    /**
     * Send a chunk of 16 kHz mono Int16 PCM audio. We deliberately accept an
     * ArrayBuffer (not a typed array) so the structured clone over IPC stays cheap.
     */
    sendChunk: (sessionId: number, chunk: ArrayBuffer): Promise<void> =>
      ipcRenderer.invoke(STT_CHANNEL_CHUNK, sessionId, chunk),
    stop: (sessionId: number): Promise<{ text: string }> =>
      ipcRenderer.invoke(STT_CHANNEL_STOP, sessionId),
    getDevice: (): Promise<STTDeviceState> => ipcRenderer.invoke(STT_CHANNEL_GET_DEVICE),
    setDevice: (pref: STTDevicePreference): Promise<STTDeviceState> =>
      ipcRenderer.invoke(STT_CHANNEL_SET_DEVICE, pref),
    onPartial: (handler: (payload: STTPartialEvent) => void): Unsubscribe =>
      subscribe<STTPartialEvent>(STT_EVENT_PARTIAL, handler),
    onFinal: (handler: (payload: STTFinalEvent) => void): Unsubscribe =>
      subscribe<STTFinalEvent>(STT_EVENT_FINAL, handler),
    onStatus: (handler: (payload: STTStatusEvent) => void): Unsubscribe =>
      subscribe<STTStatusEvent>(STT_EVENT_STATUS, handler)
  },

  ai: {
    parseIntent: (text: string): Promise<AIParseResult> =>
      ipcRenderer.invoke(AI_CHANNEL_PARSE_INTENT, text),
    getState: (): Promise<AIState> => ipcRenderer.invoke(AI_CHANNEL_GET_STATE),
    getConfig: (): Promise<AIConfigState> => ipcRenderer.invoke(AI_CHANNEL_GET_CONFIG),
    setApiKey: (apiKey: string): Promise<AIConfigState> => ipcRenderer.invoke(AI_CHANNEL_SET_API_KEY, apiKey),
    checkConnection: (): Promise<AICheckConnectionResult> => ipcRenderer.invoke(AI_CHANNEL_CHECK_CONNECTION)
  }
})
