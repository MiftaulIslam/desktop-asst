"use strict";
const electron = require("electron");
const STT_CHANNEL_START = "stt:start";
const STT_CHANNEL_CHUNK = "stt:chunk";
const STT_CHANNEL_STOP = "stt:stop";
const STT_CHANNEL_GET_DEVICE = "stt:get-device";
const STT_CHANNEL_SET_DEVICE = "stt:set-device";
const STT_EVENT_PARTIAL = "stt:event:partial";
const STT_EVENT_FINAL = "stt:event:final";
const STT_EVENT_STATUS = "stt:event:status";
const AI_CHANNEL_PARSE_INTENT = "parse-intent";
const AI_CHANNEL_GET_STATE = "ai:get-state";
const AI_CHANNEL_GET_CONFIG = "ai:get-config";
const AI_CHANNEL_SET_API_KEY = "ai:set-api-key";
const AI_CHANNEL_CHECK_CONNECTION = "ai:check-connection";
function subscribe(channel, handler) {
  const wrapped = (_event, payload) => handler(payload);
  electron.ipcRenderer.on(channel, wrapped);
  return () => electron.ipcRenderer.off(channel, wrapped);
}
electron.contextBridge.exposeInMainWorld("electronAPI", {
  ping: () => electron.ipcRenderer.invoke("ping"),
  runCommand: (command) => electron.ipcRenderer.invoke("assistant-command", command),
  stt: {
    start: () => electron.ipcRenderer.invoke(STT_CHANNEL_START),
    /**
     * Send a chunk of 16 kHz mono Int16 PCM audio. We deliberately accept an
     * ArrayBuffer (not a typed array) so the structured clone over IPC stays cheap.
     */
    sendChunk: (sessionId, chunk) => electron.ipcRenderer.invoke(STT_CHANNEL_CHUNK, sessionId, chunk),
    stop: (sessionId) => electron.ipcRenderer.invoke(STT_CHANNEL_STOP, sessionId),
    getDevice: () => electron.ipcRenderer.invoke(STT_CHANNEL_GET_DEVICE),
    setDevice: (pref) => electron.ipcRenderer.invoke(STT_CHANNEL_SET_DEVICE, pref),
    onPartial: (handler) => subscribe(STT_EVENT_PARTIAL, handler),
    onFinal: (handler) => subscribe(STT_EVENT_FINAL, handler),
    onStatus: (handler) => subscribe(STT_EVENT_STATUS, handler)
  },
  ai: {
    parseIntent: (text) => electron.ipcRenderer.invoke(AI_CHANNEL_PARSE_INTENT, text),
    getState: () => electron.ipcRenderer.invoke(AI_CHANNEL_GET_STATE),
    getConfig: () => electron.ipcRenderer.invoke(AI_CHANNEL_GET_CONFIG),
    setApiKey: (apiKey) => electron.ipcRenderer.invoke(AI_CHANNEL_SET_API_KEY, apiKey),
    checkConnection: () => electron.ipcRenderer.invoke(AI_CHANNEL_CHECK_CONNECTION)
  }
});
