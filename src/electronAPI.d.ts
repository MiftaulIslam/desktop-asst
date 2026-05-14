import type {
  STTDevicePreference,
  STTDeviceState,
  STTFinalEvent,
  STTPartialEvent,
  STTStartResult,
  STTStatusEvent
} from '../electron/shared/stt'
import type {
  AICheckConnectionResult,
  AIConfigState,
  AIParseResult,
  AIState
} from '../electron/shared/ai'

type Unsubscribe = () => void

export interface ElectronAPI {
  ping(): Promise<string>
  runCommand(command: string): Promise<string>
  stt: {
    start(): Promise<STTStartResult>
    sendChunk(sessionId: number, chunk: ArrayBuffer): Promise<void>
    stop(sessionId: number): Promise<{ text: string }>
    getDevice(): Promise<STTDeviceState>
    setDevice(pref: STTDevicePreference): Promise<STTDeviceState>
    onPartial(handler: (payload: STTPartialEvent) => void): Unsubscribe
    onFinal(handler: (payload: STTFinalEvent) => void): Unsubscribe
    onStatus(handler: (payload: STTStatusEvent) => void): Unsubscribe
  }
  ai: {
    parseIntent(text: string): Promise<AIParseResult>
    getState(): Promise<AIState>
    getConfig(): Promise<AIConfigState>
    setApiKey(apiKey: string): Promise<AIConfigState>
    checkConnection(): Promise<AICheckConnectionResult>
  }
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
