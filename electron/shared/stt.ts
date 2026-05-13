/**
 * Shared IPC channel names and event payload types for the bundled STT bridge.
 * Imported by main process (electron/services/stt.ts), preload, and renderer.
 */

export const STT_CHANNEL_START = 'stt:start'
export const STT_CHANNEL_CHUNK = 'stt:chunk'
export const STT_CHANNEL_STOP = 'stt:stop'
export const STT_CHANNEL_GET_DEVICE = 'stt:get-device'
export const STT_CHANNEL_SET_DEVICE = 'stt:set-device'

export const STT_EVENT_PARTIAL = 'stt:event:partial'
export const STT_EVENT_FINAL = 'stt:event:final'
export const STT_EVENT_STATUS = 'stt:event:status'

export type STTStatus = 'idle' | 'loading' | 'ready' | 'listening' | 'transcribing' | 'error'

/** User's compute preference. `auto` tries GPU then falls back to CPU. */
export type STTDevicePreference = 'auto' | 'cpu' | 'gpu'

/** What the engine actually ended up running on after init. */
export type STTActiveDevice = 'cpu' | 'gpu'

export interface STTDeviceState {
  preference: STTDevicePreference
  active: STTActiveDevice | null
  gpuAvailable: boolean
  fallbackReason?: string
}

export interface STTStartResult {
  sessionId: number
  sampleRate: number
}

export interface STTPartialEvent {
  sessionId: number
  text: string
}

export interface STTFinalEvent {
  sessionId: number
  text: string
}

export interface STTStatusEvent {
  status: STTStatus
  detail?: string
}
