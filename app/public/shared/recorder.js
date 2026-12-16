// Microphone capture with an AudioWorklet: level metering, simple voice-activity detection,
// and WAV encoding (resampled) — no MediaRecorder codecs to worry about.

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor("tm-tap", Tap);
`;

export class Mic {
  constructor() {
    this.listeners = new Set();
    this.level = 0;
  }

  // Pass an existing stream (e.g. the camera's) to tap its audio instead of opening the mic again.
  async open(stream = null) {
    this.ownsStream = !stream;
    this.stream =
      stream ||
      (await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      }));
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, "tm-tap");
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    this.source.connect(this.node).connect(sink).connect(this.ctx.destination);
    this.node.port.onmessage = (e) => {
      const frame = e.data;
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      const rms = Math.sqrt(sum / frame.length);
      this.level = this.level * 0.8 + rms * 0.2;
      for (const fn of this.listeners) fn(frame, rms);
    };
    if (this.ctx.state === "suspended") await this.ctx.resume();
    return this;
  }

  get sampleRate() {
    return this.ctx.sampleRate;
  }

  onFrame(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    if (this.ownsStream) this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
  }
}

// Records everything until stop(). Returns a WAV Blob at targetRate.
export function startRecording(mic, { targetRate = mic.sampleRate } = {}) {
  const frames = [];
  const off = mic.onFrame((f) => frames.push(f));
  const startedAt = performance.now();
  return {
    get seconds() {
      return (performance.now() - startedAt) / 1000;
    },
    stop() {
      off();
      return encodeWav(concat(frames), mic.sampleRate, targetRate);
    },
    cancel() {
      off();
    },
  };
}

// Voice-activity detection: calls onUtterance(wavBlob, stats) after the speaker pauses.
//
// Two things make it work on any microphone and any voice:
//  - It follows a smoothed level (RMS over ~40 ms) and counts speech with a leaky counter, so the
//    brief dips between syllables and soft consonants don't reset the start of speech, and only a
//    real pause (silenceMs) ends it.
//  - The speech level is relative to the room: it tracks the background noise floor while nobody is
//    talking and counts as speech anything clearly above it (between minThreshold and maxThreshold),
//    so a quiet laptop mic or a soft voice is heard as well as a loud one.
export class VoiceDetector {
  constructor(
    mic,
    { onStart, onUtterance, onDiscard, minThreshold = 0.004, maxThreshold = 0.1, aboveFloor = 3, startMs = 90, minVoicedMs = 120, silenceMs = 900, maxMs = 20000, preRollMs = 500, smoothMs = 40 } = {},
  ) {
    Object.assign(this, { mic, onStart, onUtterance, onDiscard, minThreshold, maxThreshold, aboveFloor, startMs, minVoicedMs, silenceMs, maxMs, preRollMs, smoothMs });
    this.floor = minThreshold / aboveFloor; // background noise level; learned as frames come in
    this.level = 0; // smoothed level
    this.energy = 0;
    this.heardMs = 0; // how much room sound the noise floor has learned from
    this.enabled = false;
    this.reset();
    this.off = mic.onFrame((f, rms) => this.frame(f, rms));
  }
  // The level that counts as speech right now.
  get threshold() {
    return Math.min(this.maxThreshold, Math.max(this.minThreshold, this.floor * this.aboveFloor));
  }
  reset() {
    this.speaking = false;
    this.frames = [];
    this.preRoll = [];
    this.loudMs = 0;
    this.quietMs = 0;
    this.spokenMs = 0;
    this.voicedMs = 0;
  }
  setEnabled(on) {
    if (this.enabled === on) return;
    this.enabled = on;
    this.reset();
  }
  frame(f, rms) {
    const ms = (f.length / this.mic.sampleRate) * 1000;
    // Smoothed level: the RMS over roughly the last smoothMs (a running average of energy), so a
    // click fades in a fraction of a second while a word stays loud from start to end.
    this.energy += (rms * rms - this.energy) * (1 - Math.exp(-ms / this.smoothMs));
    this.level = Math.sqrt(this.energy);
    // Noise floor (the room's background level). It follows quiet moments down at any time, but only
    // rises while we're listening and nobody is speaking: while the AI version talks (detector off),
    // the mic also hears its voice from the speakers, and that mustn't be mistaken for the room.
    // For the first half second of listening it learns fast both ways, and speech can't start yet.
    if (!this.speaking) {
      const x = Math.min(rms, this.maxThreshold);
      const warming = this.enabled && this.heardMs < 500;
      const k = warming ? 1 - Math.exp(-ms / 60) : x < this.floor ? 1 - Math.exp(-ms / 300) : this.enabled ? 1 - Math.exp(-ms / 4000) : 0;
      this.floor += (x - this.floor) * k;
      if (this.enabled) this.heardMs += ms;
    }
    if (!this.enabled) return;
    const threshold = this.threshold;
    const loud = this.level > threshold;
    if (!this.speaking) {
      this.preRoll.push(f);
      let keep = 0;
      for (let i = this.preRoll.length - 1, t = 0; i >= 0 && t < this.preRollMs; i--, keep++) t += (this.preRoll[i].length / this.mic.sampleRate) * 1000;
      this.preRoll = this.preRoll.slice(-keep);
      // Leaky count, so a short dip doesn't start the count over.
      this.loudMs = loud ? this.loudMs + ms : Math.max(0, this.loudMs - ms / 2);
      if (this.loudMs >= this.startMs && this.heardMs >= 500) {
        this.speaking = true;
        this.frames = [...this.preRoll];
        this.quietMs = 0;
        this.spokenMs = this.loudMs;
        this.voicedMs = this.loudMs;
        this.startThreshold = threshold;
        this.onStart?.();
      }
      return;
    }
    this.frames.push(f);
    this.spokenMs += ms;
    // A little hysteresis: once speaking, only clearly quieter counts as a pause.
    const stillLoud = this.level > this.startThreshold * 0.7;
    this.quietMs = stillLoud ? 0 : this.quietMs + ms;
    if (rms > threshold) this.voicedMs += ms; // raw level, so a click counts for milliseconds, not the smoothing time
    if (this.quietMs >= this.silenceMs || this.spokenMs >= this.maxMs) {
      const stats = { voicedMs: Math.round(this.voicedMs), spokenMs: Math.round(this.spokenMs), cut: this.spokenMs >= this.maxMs, threshold: +this.startThreshold.toFixed(4), noiseFloor: +this.floor.toFixed(4) };
      // A click or a cough isn't speech: drop it.
      if (this.voicedMs < this.minVoicedMs) {
        this.reset();
        this.onDiscard?.(stats);
        return;
      }
      const wav = encodeWav(concat(this.frames), this.mic.sampleRate, 16000);
      this.reset();
      this.onUtterance?.(wav, stats);
    }
  }
  destroy() {
    this.off?.();
  }
}

function concat(frames) {
  let n = 0;
  for (const f of frames) n += f.length;
  const out = new Float32Array(n);
  let o = 0;
  for (const f of frames) {
    out.set(f, o);
    o += f.length;
  }
  return out;
}

function resample(data, from, to) {
  if (from === to) return data;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(data.length / ratio));
  for (let i = 0; i < out.length; i++) {
    // Average the source samples that map to this output sample (cheap low-pass).
    const start = Math.floor(i * ratio);
    const end = Math.min(data.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += data[j];
    out[i] = end > start ? sum / (end - start) : data[start] || 0;
  }
  return out;
}

export function encodeWav(float32, fromRate, toRate) {
  const data = resample(float32, fromRate, toRate);
  const buf = new ArrayBuffer(44 + data.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + data.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, toRate, true);
  v.setUint32(28, toRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, data.length * 2, true);
  for (let i = 0; i < data.length; i++) {
    const s = Math.max(-1, Math.min(1, data[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}
