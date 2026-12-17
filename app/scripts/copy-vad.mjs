// Copies the voice-detection model (Silero VAD) and its runtime (onnxruntime-web) into public/build/vad,
// with gzipped copies the server sends to browsers that accept gzip. Run by `npm run build`.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const nm = path.join(here, "..", "node_modules");
const out = path.join(here, "..", "public", "build", "vad");
const files = [
  ["@ricky0123/vad-web/dist/silero_vad_v5.onnx"],
  ["onnxruntime-web/dist/ort-wasm-simd-threaded.mjs"],
  ["onnxruntime-web/dist/ort-wasm-simd-threaded.wasm"],
];
fs.mkdirSync(out, { recursive: true });
for (const [rel] of files) {
  const src = path.join(nm, rel);
  const dest = path.join(out, path.basename(rel));
  const data = fs.readFileSync(src);
  fs.writeFileSync(dest, data);
  fs.writeFileSync(dest + ".gz", zlib.gzipSync(data, { level: 9 }));
}
console.log(`voice detection assets → public/build/vad (${files.length} files)`);
