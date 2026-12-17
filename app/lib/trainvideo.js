// Gets a training video into the shape Tavus trains best from, before Tavus downloads it.
//
// Tavus (Phoenix-4.5 video requirements) wants one continuous shot: 30 seconds of talking, then 30
// seconds of sitting still, at 1080p or more, 25 fps or more, as .mp4 (H.264/HEVC + AAC) or .webm.
// What we get is messier: a browser recording (variable frame rate, fragmented MP4 or WebM with no
// duration) with up to 75 s of talking, or a phone video (.mov, often 4K HDR, rotated).
//
// So, with ffmpeg:
// - trim to the last 30 s of talking + the 30 s still part. The split is known for recordings made on
//   the create page; for uploads it's the long silence at the end (silencedetect).
// - constant 30 fps, H.264 High, 4:2:0 SDR (HDR phone video is tone-mapped), short side capped at
//   1080, AAC, faststart MP4.
// If anything goes wrong the original file is used, as before.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const TALK = 30;
const STILL = 30;

let ffmpegPath;
async function ffmpeg() {
  if (ffmpegPath !== undefined) return ffmpegPath;
  try {
    const p = (await import("ffmpeg-static")).default;
    ffmpegPath = p && (await fs.access(p).then(() => true, () => false)) ? p : null;
  } catch {
    ffmpegPath = null;
  }
  if (!ffmpegPath) {
    // A system ffmpeg, if there is one.
    ffmpegPath = await run("ffmpeg", ["-version"], 5000).then(() => "ffmpeg", () => null);
  }
  return ffmpegPath;
}

function run(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => {
      err += d;
      if (err.length > 400_000) err = err.slice(-200_000);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(err);
      else reject(Object.assign(new Error(`ffmpeg exited with ${code}: ${err.trim().split("\n").slice(-3).join(" | ")}`), { stderr: err }));
    });
  });
}

// What ffmpeg says about the input: duration (may be null), fps, size, HDR, audio.
export function parseProbe(text) {
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const video = /Stream #\S+.*Video: (.*)/.exec(text)?.[1] || "";
  const size = /, (\d{2,5})x(\d{2,5})/.exec(video);
  const fps = /([\d.]+) fps/.exec(video);
  const rotate = /rotation of (-?[\d.]+) degrees|rotate\s*:\s*(-?\d+)/.exec(text);
  const rot = rotate ? Math.abs(Number(rotate[1] ?? rotate[2])) % 180 : 0;
  let width = size ? Number(size[1]) : 0;
  let height = size ? Number(size[2]) : 0;
  if (rot === 90) [width, height] = [height, width];
  return {
    duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null,
    width,
    height,
    fps: fps ? Number(fps[1]) : null,
    hdr: /smpte2084|arib-std-b67/.test(video),
    hasAudio: /Stream #\S+.*Audio:/.test(text),
  };
}

// The still part: the last long silence (≥ 20 s), from silencedetect's output. Seconds, or null.
export function findStillStart(text, duration) {
  const starts = [...text.matchAll(/silence_start: (-?[\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...text.matchAll(/silence_end: ([\d.]+) \| silence_duration: ([\d.]+)/g)].map((m) => ({ end: Number(m[1]), dur: Number(m[2]) }));
  for (let i = starts.length - 1; i >= 0; i--) {
    const start = Math.max(0, starts[i]);
    const len = ends[i] ? ends[i].dur : duration ? duration - start : 0;
    if (len >= 20 && start >= 10) return start;
  }
  return null;
}

// Returns { name, path, info } for the new file in the same folder, or null (use the original).
// talkSeconds: how long they talked before the still part, when we know it (create-page recordings).
export async function prepareTrainingVideo(srcPath, { talkSeconds = null, log = console } = {}) {
  const bin = await ffmpeg();
  if (!bin) {
    log.warn("training video: no ffmpeg, sending the original");
    return null;
  }
  const started = Date.now();
  const probe = parseProbe(await run(bin, ["-hide_banner", "-i", srcPath, "-f", "null", "-t", "0", "-"], 60_000).catch((e) => e.stderr || ""));

  // Where the still part starts.
  let stillAt = Number(talkSeconds) > 0 ? Number(talkSeconds) : null;
  let found = "recording";
  if (!stillAt && probe.hasAudio) {
    const out = await run(bin, ["-hide_banner", "-i", srcPath, "-vn", "-af", "silencedetect=noise=-35dB:d=15", "-f", "null", "-"], 180_000).catch(() => "");
    stillAt = findStillStart(out, probe.duration);
    found = stillAt ? "silence" : "none";
  }
  // Last 30 s of talking + 30 s still. Without a known split, keep everything (just re-encode).
  const start = stillAt ? Math.max(0, stillAt - TALK) : 0;
  const length = stillAt ? Math.min(stillAt, TALK) + STILL : null;

  // Frame rate and size first (cheap), so the HDR tone-mapping only runs on 1080p frames.
  const filters = ["fps=30"];
  const short = Math.min(probe.width || 0, probe.height || 0);
  if (short > 1080) filters.push(probe.width >= probe.height ? "scale=-2:1080:flags=lanczos" : "scale=1080:-2:flags=lanczos");
  if (probe.hdr) filters.push("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv");
  filters.push("format=yuv420p");

  const name = `${crypto.randomBytes(32).toString("hex")}.mp4`;
  const out = path.join(path.dirname(srcPath), name);
  const args = ["-hide_banner", "-y"];
  if (start > 0) args.push("-ss", start.toFixed(2));
  args.push("-i", srcPath);
  if (length) args.push("-t", length.toFixed(2));
  args.push(
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", filters.join(","),
    "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-profile:v", "high", "-g", "60",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
    "-movflags", "+faststart",
    out,
  );
  try {
    await run(bin, args, 8 * 60_000);
    const st = await fs.stat(out);
    const info = {
      from: { width: probe.width, height: probe.height, fps: probe.fps, hdr: probe.hdr, duration: probe.duration },
      trim: stillAt ? { start: Math.round(start * 10) / 10, length, stillAt: Math.round(stillAt * 10) / 10, found } : null,
      bytes: st.size,
      seconds: Math.round((Date.now() - started) / 1000),
    };
    log.log?.("training video prepared", JSON.stringify(info));
    return { name, path: out, info };
  } catch (err) {
    log.warn("training video: ffmpeg failed, sending the original:", err.message);
    await fs.rm(out, { force: true });
    return null;
  }
}
