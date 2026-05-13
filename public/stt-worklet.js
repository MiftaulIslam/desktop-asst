/* eslint-disable */
/**
 * AudioWorklet: downsample mic to 16 kHz mono Int16 PCM, stream chunks to the
 * renderer, and detect sustained silence on the **actual microphone samples**
 * (same buffer we encode). No separate "mic silence API" exists in browsers —
 * this is the direct signal path from the capture graph.
 *
 * processorOptions (from AudioWorkletNode constructor):
 *   - silenceRmsMax   (default 220)  int16 RMS below this counts as silence
 *   - silenceMsToStop (default 5000) stop after this many ms of continuous silence
 *   - flushEvery      (default 16000) samples per posted chunk (~1s at 16 kHz)
 *
 * Messages to renderer port:
 *   { type: 'pcm', buffer: ArrayBuffer }  — transfer buffer
 *   { type: 'end_silence' }               — fire once when silence threshold hit
 */
class PcmDownsamplerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const po = options?.processorOptions ?? {}

    this.targetRate = 16000
    this.ratio = sampleRate / this.targetRate
    this.acc = 0
    this.buffer = []
    this.bufferLen = 0
    this.flushEvery = typeof po.flushEvery === 'number' ? po.flushEvery : this.targetRate

    this.silenceRmsMax = typeof po.silenceRmsMax === 'number' ? po.silenceRmsMax : 220
    this.silenceMsToStop = typeof po.silenceMsToStop === 'number' ? po.silenceMsToStop : 5000

    this.silenceMs = 0
    this.autoStopSent = false
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const channel = input[0]
    if (!channel || channel.length === 0) return true

    for (let i = 0; i < channel.length; i++) {
      this.acc += 1
      if (this.acc >= this.ratio) {
        this.acc -= this.ratio
        let s = channel[i]
        if (s > 1) s = 1
        else if (s < -1) s = -1
        this.buffer.push(s < 0 ? s * 0x8000 : s * 0x7fff)
        this.bufferLen++
      }
    }

    if (this.bufferLen >= this.flushEvery) {
      const out = new Int16Array(this.bufferLen)
      for (let i = 0; i < this.bufferLen; i++) out[i] = this.buffer[i]

      let sumSq = 0
      for (let i = 0; i < this.bufferLen; i++) {
        const v = this.buffer[i]
        sumSq += v * v
      }
      const rms = Math.sqrt(sumSq / this.bufferLen)
      const chunkMs = (this.bufferLen / this.targetRate) * 1000

      if (rms < this.silenceRmsMax) {
        this.silenceMs += chunkMs
      } else {
        this.silenceMs = 0
      }

      const pcmBuf = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength)
      this.port.postMessage({ type: 'pcm', buffer: pcmBuf }, [pcmBuf])

      if (!this.autoStopSent && this.silenceMs >= this.silenceMsToStop) {
        this.autoStopSent = true
        this.port.postMessage({ type: 'end_silence' })
      }

      this.buffer = []
      this.bufferLen = 0
    }

    return true
  }
}

registerProcessor('pcm-downsampler', PcmDownsamplerProcessor)
