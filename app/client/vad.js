// Voice detection with Silero VAD: a small neural network that scores every 32 ms of audio for
// "is this a person speaking?" (0 to 1). Unlike a loudness threshold it isn't fooled by quiet
// voices, loud rooms, TV hum, clicks or breathing, and it hears where speech really ends.
//
// It runs in the browser (onnxruntime-web, WebAssembly) on the frames our Mic already captures.
// Same interface as the energy-based VoiceDetector in public/shared/recorder.js, which the call
// page falls back to if this can't load.
import * as ort from "onnxruntime-web/wasm";
import { encodeWav } from "../public/shared/recorder.js";

const ASSETS = "/build/vad/";
const RATE = 16000;
const FRAME = 512; // samples per model step at 16 kHz = 32 ms
const FRAME_MS = (FRAME / RATE) * 1000;
const CONTEXT = 64; // Silero v5 sees the last 64 samples of the previous frame too

let modelPromise = null;

// Starts downloading the model and runtime (about 6 MB, cached after the first call). Safe to call early.
export function preloadVoiceModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      ort.env.wasm.wasmPaths = ASSETS;
      ort.env.wasm.numThreads = 1; // no cross-origin isolation, so no threads; one is plenty for this model
      ort.env.logLevel = "error";
      const res = await fetch(`${ASSETS}silero_vad_v5.onnx`);
      if (!res.ok) throw new Error(`model download failed (${res.status})`);
      return ort.InferenceSession.create(await res.arrayBuffer(), { executionProviders: ["wasm"] });
    })();
    modelPromise.catch(() => (modelPromise = null));
  }
  return modelPromise;
}

export class SileroDetector {
  static async create(mic, options) {
    const session = await preloadVoiceModel();
    const d = new SileroDetector(mic, session, options);
    await d.score(new Float32Array(FRAME)); // warm up, so the first real frame isn't slow
    d.resetModel();
    return d;
  }

  constructor(
    mic,
    session,
    {
      onStart,
      onUtterance,
      onDiscard,
      // Speech when the score is at least `positive`; silence when it's under `negative` (in between
      // counts as neither, so a soft syllable doesn't end the turn).
      positive = 0.5,
      negative = 0.35,
      confirmMs = 96, // this much speech before we say "Listening…"
      minSpeechMs = 160, // shorter than this (a cough, a click) is ignored; "yes" is about 250 ms
      endSilenceMs = 700, // the pause that ends a turn
      preRollMs = 400, // audio kept from just before speech started, so the first word isn't clipped
      tailMs = 250, // silence kept after the last word
      maxMs = 25000,
    } = {},
  ) {
    Object.assign(this, { mic, session, onStart, onUtterance, onDiscard, positive, negative, confirmMs, minSpeechMs, endSilenceMs, preRollMs, tailMs, maxMs });
    this.engine = "silero";
    this.enabled = false;
    this.ratio = mic.sampleRate / RATE;
    this.pending = new Float32Array(0); // mic samples not yet turned into a 16 kHz frame
    this.queue = Promise.resolve();
    this.stats = this.freshStats();
    this.resetModel();
    this.reset();
    this.off = mic.onFrame((f) => this.feed(f));
  }

  // For the call log's mic.levels: what the model has been hearing.
  get threshold() {
    return this.positive;
  }
  get minVoicedMs() {
    return this.minSpeechMs;
  }
  freshStats() {
    return { frames: 0, maxProb: 0, speechMs: 0, slowestMs: 0 };
  }
  takeStats() {
    const s = this.stats;
    this.stats = this.freshStats();
    return { engine: "silero", maxSpeechProb: Math.round(s.maxProb * 100) / 100, speechMs: Math.round(s.speechMs), framesScored: s.frames, slowestFrameMs: Math.round(s.slowestMs) };
  }

  resetModel() {
    this.state = new ort.Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
    this.context = new Float32Array(CONTEXT);
  }
  reset() {
    this.speaking = false;
    this.confirmed = false;
    this.frames = []; // 16 kHz frames of the current utterance (with pre-roll)
    this.preRoll = [];
    this.speechMs = 0;
    this.silentMs = 0;
    this.peak = 0;
  }
  setEnabled(on) {
    if (this.enabled === on) return;
    this.enabled = on;
    this.reset();
    if (on) this.resetModel();
  }
  destroy() {
    this.enabled = false;
    this.off?.();
  }

  // Mic frames (any rate, 128 samples each) → 16 kHz, 512-sample frames → the model.
  feed(input) {
    if (!this.enabled) return;
    const merged = new Float32Array(this.pending.length + input.length);
    merged.set(this.pending);
    merged.set(input, this.pending.length);
    const need = Math.round(FRAME * this.ratio);
    let at = 0;
    while (merged.length - at >= need) {
      const frame = downsample(merged.subarray(at, at + need), FRAME);
      at += need;
      this.queue = this.queue.then(() => this.step(frame)).catch((err) => console.warn("voice detection frame failed", err));
    }
    this.pending = merged.slice(at);
  }

  async score(frame) {
    const input = new Float32Array(CONTEXT + FRAME);
    input.set(this.context);
    input.set(frame, CONTEXT);
    this.context = frame.slice(-CONTEXT);
    const out = await this.session.run({
      input: new ort.Tensor("float32", input, [1, input.length]),
      state: this.state,
      sr: new ort.Tensor("int64", BigInt64Array.from([BigInt(RATE)])),
    });
    this.state = out.stateN;
    return out.output.data[0];
  }

  async step(frame) {
    if (!this.enabled) return;
    const t = performance.now();
    const p = await this.score(frame);
    const took = performance.now() - t;
    if (!this.enabled) return; // turned off while scoring
    this.stats.frames++;
    this.stats.maxProb = Math.max(this.stats.maxProb, p);
    this.stats.slowestMs = Math.max(this.stats.slowestMs, took);
    if (p >= this.positive) this.stats.speechMs += FRAME_MS;

    if (!this.speaking) {
      this.preRoll.push(frame);
      if (this.preRoll.length > Math.ceil(this.preRollMs / FRAME_MS)) this.preRoll.shift();
      if (p < this.positive) return;
      this.speaking = true;
      this.frames = [...this.preRoll];
      this.preRoll = [];
      this.speechMs = FRAME_MS;
      this.silentMs = 0;
      this.peak = p;
      return;
    }

    this.frames.push(frame);
    this.peak = Math.max(this.peak, p);
    if (p >= this.positive) {
      this.speechMs += FRAME_MS;
      this.silentMs = 0;
    } else if (p < this.negative) {
      this.silentMs += FRAME_MS;
    }
    if (!this.confirmed && this.speechMs >= this.confirmMs) {
      this.confirmed = true;
      this.onStart?.();
    }
    // Not confirmed yet and it's gone quiet: it was a blip, drop it without fuss.
    if (!this.confirmed && this.silentMs >= 300) return this.reset();
    const lengthMs = this.frames.length * FRAME_MS;
    if (this.silentMs >= this.endSilenceMs || lengthMs >= this.maxMs) this.finish(lengthMs);
  }

  finish(lengthMs) {
    const stats = {
      engine: "silero",
      durationMs: Math.round(lengthMs),
      speechMs: Math.round(this.speechMs),
      peakProb: Math.round(this.peak * 100) / 100,
      endSilenceMs: Math.round(this.silentMs),
      threshold: this.positive,
    };
    // Drop most of the trailing silence: less to upload and transcribe.
    const dropFrames = Math.max(0, Math.floor((this.silentMs - this.tailMs) / FRAME_MS));
    const frames = this.frames.slice(0, this.frames.length - dropFrames);
    const enough = this.speechMs >= this.minSpeechMs;
    this.reset();
    if (!enough) return this.onDiscard?.(stats);
    const audio = new Float32Array(frames.length * FRAME);
    frames.forEach((f, i) => audio.set(f, i * FRAME));
    stats.sentMs = Math.round((audio.length / RATE) * 1000);
    this.onUtterance?.(encodeWav(audio, RATE, RATE), stats);
  }
}

// Averages groups of samples down to `size` samples (a cheap low-pass, fine for voice detection).
function downsample(data, size) {
  if (data.length === size) return Float32Array.from(data);
  const out = new Float32Array(size);
  const ratio = data.length / size;
  for (let i = 0; i < size; i++) {
    const s = Math.floor(i * ratio);
    const e = Math.max(s + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = s; j < e; j++) sum += data[j];
    out[i] = sum / (e - s);
  }
  return out;
}
