import { app, BrowserWindow, ipcMain } from 'electron'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import Store from 'electron-store'

import { handleCommand } from './services/assistant'
import { sttService } from './services/stt'
import { aiService } from './services/ai'
import {
  STT_CHANNEL_CHUNK,
  STT_CHANNEL_GET_DEVICE,
  STT_CHANNEL_SET_DEVICE,
  STT_CHANNEL_START,
  STT_CHANNEL_STOP,
  type STTDevicePreference
} from './shared/stt'
import {
  AI_CHANNEL_CHECK_CONNECTION,
  AI_CHANNEL_GET_CONFIG,
  AI_CHANNEL_GET_STATE,
  AI_CHANNEL_PARSE_INTENT,
  AI_CHANNEL_SET_API_KEY
} from './shared/ai'

interface AlicePersistedState {
  sttDevicePreference: STTDevicePreference
  geminiApiKey: string
}

const store = new Store<AlicePersistedState>({
  defaults: { sttDevicePreference: 'auto', geminiApiKey: '' }
})

sttService.setInitialPreference(store.get('sttDevicePreference', 'auto'))
aiService.setApiKey(store.get('geminiApiKey', ''))

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// The built directory structure
//
// ├─┬─┬ dist
// │ │ └── index.html
// │ │
// │ ├─┬ dist-electron
// │ │ ├── main.js
// │ │ └── preload.mjs
// │
process.env.APP_ROOT = path.join(__dirname, '..')

// 🚧 Use ['ENV_NAME'] avoid vite:define plugin - Vite@2.x
export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST

let win: BrowserWindow | null

function createWindow() {
  win = new BrowserWindow({
    icon: path.join(process.env.VITE_PUBLIC, 'electron-vite.svg'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
    },
  })

  win.webContents.on('did-finish-load', () => {
    win?.webContents.send('main-process-message', (new Date).toLocaleString())
  })

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }

  win.webContents.openDevTools()

  sttService.attachWindow(win)
}

ipcMain.handle('ping', () => {
  return 'pong from electron main process'
})

ipcMain.handle('assistant-command', async (_, command: string) => {
  return await handleCommand(command)
})

// --- STT bridge --------------------------------------------------------------

ipcMain.handle(STT_CHANNEL_START, async () => {
  return await sttService.startSession()
})

ipcMain.handle(STT_CHANNEL_CHUNK, (_event, sessionId: number, chunk: ArrayBuffer) => {
  // Convert the structured-cloned ArrayBuffer to a Node Buffer without copying.
  sttService.appendChunk(sessionId, Buffer.from(chunk))
})

ipcMain.handle(STT_CHANNEL_STOP, async (_event, sessionId: number) => {
  return await sttService.stopSession(sessionId)
})

ipcMain.handle(STT_CHANNEL_GET_DEVICE, () => {
  return sttService.getDeviceState()
})

ipcMain.handle(STT_CHANNEL_SET_DEVICE, async (_event, pref: STTDevicePreference) => {
  const state = await sttService.setDevicePreference(pref)
  store.set('sttDevicePreference', state.preference)
  return state
})

// --- AI bridge ---------------------------------------------------------------

ipcMain.handle(AI_CHANNEL_PARSE_INTENT, async (_event, text: string) => {
  return await aiService.parseIntent(typeof text === 'string' ? text : '')
})

ipcMain.handle(AI_CHANNEL_GET_STATE, () => {
  return aiService.getState()
})

ipcMain.handle(AI_CHANNEL_GET_CONFIG, () => {
  return aiService.getConfigState()
})

ipcMain.handle(AI_CHANNEL_SET_API_KEY, (_event, apiKey: string) => {
  const normalized = typeof apiKey === 'string' ? apiKey.trim() : ''
  aiService.setApiKey(normalized)
  store.set('geminiApiKey', normalized)
  return aiService.getConfigState()
})

ipcMain.handle(AI_CHANNEL_CHECK_CONNECTION, async () => {
  return await aiService.checkConnection()
})

app.on('window-all-closed', () => {
  sttService.dispose()
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('before-quit', () => {
  sttService.dispose()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

app.whenReady().then(createWindow)
