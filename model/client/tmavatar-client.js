// Browser client for the TogetherMore Avatar server.
//
// Mirrors the parts of simli-client that app/client/talk.js uses, so the app can switch providers with few changes:
//   const avatar = new TMAvatarClient({ serverUrl, sessionId, token, videoElement });
//   avatar.on("speaking", fn); avatar.on("silent", fn); avatar.on("stop", fn); avatar.on("error", fn);
//   await avatar.start();
//   avatar.sendAudioData(pcm16Bytes);   // Uint8Array, 16 kHz mono little-endian PCM16 (what ElevenLabs pcm_16000 gives)
//   avatar.ClearBuffer();               // barge-in: stop talking now
//   await avatar.stop();
//
// Transports: "webrtc" (production: adaptive video, Opus audio) or "ws" (WebSocket JPEG+PCM, simple and firewall
// friendly). "auto" tries WebRTC and falls back to WebSocket.

const MSG_SPEECH = 0x01;
const MSG_PARTNER = 0x02;
const MSG_FRAME = 0x10;
const DC_CHUNK = 16000; // bytes per data-channel message (keeps under every browser's SCTP limit)

export class TMAvatarClient {
  constructor({ serverUrl = "", sessionId, token, videoElement = null, canvas = null, transport = "auto", jitterMs = 120, iceServers } = {}) {
    if (!sessionId || !token) throw new Error("sessionId and token are required");
    this.serverUrl = serverUrl.replace(/\/$/, "");
    this.sessionId = sessionId;
    this.token = token;
    this.videoElement = videoElement;
    this.canvas = canvas;
    this.transport = transport;
    this.jitter = jitterMs / 1000;
    this.iceServers = iceServers || [{ urls: "stun:stun.l.google.com:19302" }];
    this.handlers = {};
    this.mode = null;
    this.stopped = false;
  }

  on(event, fn) {
    (this.handlers[event] ||= new Set()).add(fn);
    return () => this.handlers[event].delete(fn);
  }

  _emit(event, data) {
    for (const fn of this.handlers[event] || []) {
      try {
        fn(data);
      } catch (err) {
        console.error(err);
      }
    }
  }

  async start() {
    if (this.transport !== "ws" && typeof RTCPeerConnection !== "undefined") {
      try {
        await this._startWebRTC();
        this.mode = "webrtc";
        this._emit("connected", { transport: "webrtc" });
        return;
      } catch (err) {
        if (this.transport === "webrtc") throw err;
        console.warn("WebRTC failed, falling back to WebSocket", err);
        this._closeWebRTC();
      }
    }
    await this._startWS();
    this.mode = "ws";
    this._emit("connected", { transport: "ws" });
  }

  sendAudioData(bytes) {
    this._send(MSG_SPEECH, bytes);
  }

  sendPartnerAudio(bytes) {
    this._send(MSG_PARTNER, bytes);
  }

  ClearBuffer() {
    this._sendJSON({ type: "clear" });
  }

  clearBuffer() {
    this.ClearBuffer();
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this._sendJSON({ type: "close" });
    this._closeWebRTC();
    if (this.ws) this.ws.close();
    cancelAnimationFrame(this.raf);
    if (this.ctx) await this.ctx.close().catch(() => {});
    this._emit("stop", {});
  }

  // ---------- shared ----------
  _send(kind, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer || bytes);
    for (let i = 0; i < u8.length; i += DC_CHUNK) {
      const part = u8.subarray(i, Math.min(u8.length, i + DC_CHUNK));
      const msg = new Uint8Array(part.length + 1);
      msg[0] = kind;
      msg.set(part, 1);
      if (this.mode === "webrtc" && this.dc?.readyState === "open") this.dc.send(msg);
      else if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(msg);
    }
  }

  _sendJSON(obj) {
    const s = JSON.stringify(obj);
    if (this.mode === "webrtc" && this.dc?.readyState === "open") this.dc.send(s);
    else if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(s);
  }

  _onEvent(msg) {
    if (msg.type === "speaking" || msg.type === "silent" || msg.type === "stats") this._emit(msg.type, msg);
    else if (msg.type === "stop") this.stop();
    else if (msg.type === "error") this._emit("error", msg);
  }

  // ---------- WebRTC ----------
  async _startWebRTC() {
    const pc = (this.pc = new RTCPeerConnection({ iceServers: this.iceServers }));
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
    const dc = (this.dc = pc.createDataChannel("tm", { ordered: true }));
    dc.binaryType = "arraybuffer";
    dc.onmessage = (e) => typeof e.data === "string" && this._onEvent(JSON.parse(e.data));
    const stream = new MediaStream();
    pc.ontrack = (e) => {
      stream.addTrack(e.track);
      if (this.videoElement) {
        this.videoElement.srcObject = stream;
        this.videoElement.play?.().catch(() => {});
      }
    };
    pc.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(pc.connectionState) && !this.stopped) this._emit("stop", { reason: pc.connectionState });
    };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((resolve) => {
      if (pc.iceGatheringState === "complete") return resolve();
      const t = setTimeout(resolve, 2500);
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState === "complete") {
          clearTimeout(t);
          resolve();
        }
      });
    });
    const res = await fetch(`${this.serverUrl}/v1/sessions/${this.sessionId}/webrtc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sdp: pc.localDescription.sdp, type: pc.localDescription.type, token: this.token }),
    });
    if (!res.ok) throw new Error(`WebRTC offer rejected (${res.status})`);
    await pc.setRemoteDescription(await res.json());
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("data channel did not open")), 8000);
      dc.onopen = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  _closeWebRTC() {
    try {
      this.dc?.close();
      this.pc?.close();
    } catch {}
    this.pc = this.dc = null;
  }

  // ---------- WebSocket ----------
  async _startWS() {
    const base = this.serverUrl || location.origin;
    const url = base.replace(/^http/, "ws") + `/v1/sessions/${this.sessionId}/ws?token=${encodeURIComponent(this.token)}`;
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.ctx.state === "suspended") await this.ctx.resume();
    this.audioOut = this.ctx.destination;
    this.canvas ||= document.createElement("canvas");
    this.g = this.canvas.getContext("2d");
    if (this.videoElement) {
      // Route both into the existing <video> element so the page needs no changes.
      const dest = this.ctx.createMediaStreamDestination();
      this.audioOut = dest;
      const stream = this.canvas.captureStream(25);
      stream.addTrack(dest.stream.getAudioTracks()[0]);
      this.videoElement.srcObject = stream;
      this.videoElement.muted = false;
      this.videoElement.play?.().catch(() => {});
    }
    this.frames = new Map();
    this.t0 = null;
    const ws = (this.ws = new WebSocket(url));
    ws.binaryType = "arraybuffer";
    ws.onmessage = (e) => (typeof e.data === "string" ? this._onEvent(JSON.parse(e.data)) : this._onFrame(e.data));
    ws.onclose = () => !this.stopped && this._emit("stop", { reason: "socket closed" });
    ws.onerror = () => this._emit("error", { message: "WebSocket error" });
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("close", () => reject(new Error("could not connect to the avatar server")), { once: true });
    });
    const draw = () => {
      this.raf = requestAnimationFrame(draw);
      if (this.t0 === null) return;
      const now = this.ctx.currentTime;
      let best = null;
      for (const [idx, f] of this.frames) {
        if (f.when <= now && (best === null || idx > best)) best = idx;
      }
      if (best === null) return;
      const f = this.frames.get(best);
      if (f.bmp) {
        if (this.canvas.width !== f.bmp.width) {
          this.canvas.width = f.bmp.width;
          this.canvas.height = f.bmp.height;
        }
        this.g.drawImage(f.bmp, 0, 0);
      }
      for (const [idx, g] of this.frames) {
        if (idx < best) {
          g.bmp?.close?.();
          this.frames.delete(idx);
        }
      }
    };
    draw();
  }

  _onFrame(buf) {
    const view = new DataView(buf);
    if (view.getUint8(0) !== MSG_FRAME) return;
    const idx = view.getUint32(1, true);
    const n = view.getUint16(6, true);
    const pcm = new Int16Array(buf, 8, n);
    const jpeg = new Uint8Array(buf, 8 + 2 * n);
    const ctx = this.ctx;
    const period = n / 16000;
    if (this.t0 === null || this.t0 + idx * period < ctx.currentTime + 0.01) this.t0 = ctx.currentTime + this.jitter - idx * period;
    const when = this.t0 + idx * period;
    const ab = ctx.createBuffer(1, n, 16000);
    const ch = ab.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = ab;
    src.connect(this.audioOut);
    src.start(when);
    const entry = { when, bmp: null };
    this.frames.set(idx, entry);
    createImageBitmap(new Blob([jpeg], { type: "image/jpeg" })).then((bmp) => {
      if (this.frames.get(idx) === entry) entry.bmp = bmp;
      else bmp.close?.();
    });
  }
}

// Helpers for pages that have audio as an AudioBuffer / Float32Array rather than PCM16 bytes.
export async function audioBufferToPcm16(buffer, rate = 16000) {
  const off = new OfflineAudioContext(1, Math.ceil(buffer.duration * rate), rate);
  const src = off.createBufferSource();
  src.buffer = buffer;
  src.connect(off.destination);
  src.start();
  return floatToPcm16((await off.startRendering()).getChannelData(0));
}

export function floatToPcm16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(f32[i] * 32767)));
  return new Uint8Array(out.buffer);
}
