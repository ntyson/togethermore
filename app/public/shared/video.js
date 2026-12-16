// Helpers for the training video: pick a recording format, grab a still frame, and pull the audio
// out of an uploaded file (for the voice clone).
import { encodeWav } from "./recorder.js";

// Tavus accepts .mp4 (H.264/HEVC + AAC) and .webm. Prefer MP4 where the browser can record it.
export function pickVideoType() {
  const types = [
    "video/mp4;codecs=avc1.640028,mp4a.40.2",
    "video/mp4;codecs=avc1,mp4a",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  return types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || "";
}

// A square crop around the face, at least 1152x1152 (what Anam recommends), as a JPEG blob.
// Landscape: centred. Portrait (phone): taken from the upper part of the frame, where the head is.
export function stillFrame(video, size = 1152) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  const side = Math.min(w, h);
  const sx = (w - side) / 2;
  const sy = h > w ? Math.max(0, (h - side) * 0.25) : 0;
  const out = Math.max(size, side);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = out;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(video, sx, sy, side, side, 0, 0, out, out);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not capture a frame."))), "image/jpeg", 0.92));
}

// Load a video file into a hidden <video> to read its size/duration and grab a still near the end
// (the "sit still" part of the recording).
export async function inspectVideoFile(file) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = URL.createObjectURL(file);
  await once(video, "loadedmetadata");
  const duration = video.duration;
  const at = Number.isFinite(duration) ? Math.max(duration * 0.7, duration - 10) : 1;
  video.currentTime = at;
  await once(video, "seeked");
  const still = await stillFrame(video);
  const info = { width: video.videoWidth, height: video.videoHeight, duration, still };
  URL.revokeObjectURL(video.src);
  return info;
}

// Decode the file's audio track and return a mono WAV of the first `maxSeconds`.
export async function audioFromFile(file, maxSeconds = 180) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  try {
    const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
    const length = Math.min(decoded.length, Math.floor(maxSeconds * decoded.sampleRate));
    const mono = new Float32Array(length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const ch = decoded.getChannelData(c);
      for (let i = 0; i < length; i++) mono[i] += ch[i] / decoded.numberOfChannels;
    }
    return { wav: encodeWav(mono, decoded.sampleRate, Math.min(decoded.sampleRate, 44100)), seconds: length / decoded.sampleRate };
  } finally {
    ctx.close();
  }
}

function once(target, event) {
  return new Promise((resolve, reject) => {
    target.addEventListener(event, resolve, { once: true });
    target.addEventListener("error", () => reject(new Error("This video file couldn't be read. Try an MP4.")), { once: true });
  });
}
