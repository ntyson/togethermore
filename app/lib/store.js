// Minimal file-based store: one JSON file per clone, plus its photo and (temporarily) its training video.
// On Railway, mount a volume at DATA_DIR so clones survive redeploys.
import fs from "node:fs/promises";
import path from "node:path";

const ID_RE = /^[0-9a-f-]{36}$/;

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.locks = new Map();
  }
  async init() {
    await fs.mkdir(path.join(this.dir, "clones"), { recursive: true });
    await fs.mkdir(this.uploadsDir, { recursive: true });
  }
  get uploadsDir() {
    return path.join(this.dir, "uploads");
  }
  file(id) {
    if (!ID_RE.test(id)) return null;
    return path.join(this.dir, "clones", `${id}.json`);
  }
  async get(id) {
    const f = this.file(id);
    if (!f) return null;
    try {
      return JSON.parse(await fs.readFile(f, "utf8"));
    } catch {
      return null;
    }
  }
  async list() {
    const names = await fs.readdir(path.join(this.dir, "clones"));
    const out = [];
    for (const n of names.filter((n) => n.endsWith(".json"))) {
      const c = await this.get(n.replace(/\.json$/, ""));
      if (c) out.push(c);
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async save(clone, photo) {
    if (photo) {
      const ext = photo.mimetype === "image/png" ? "png" : photo.mimetype === "image/webp" ? "webp" : "jpg";
      clone.photoFile = `${clone.id}.${ext}`;
      await fs.writeFile(path.join(this.dir, "clones", clone.photoFile), photo.buffer);
    }
    await this.write(clone);
  }
  async write(clone) {
    const f = this.file(clone.id);
    await fs.writeFile(`${f}.tmp`, JSON.stringify(clone, null, 2));
    await fs.rename(`${f}.tmp`, f);
  }
  // Read-modify-write under a per-clone lock, so background face jobs and status checks
  // never overwrite each other's changes. fn may mutate the clone; returns the saved clone.
  async patch(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    const tail = prev.then(() => mine);
    this.locks.set(id, tail);
    await prev;
    try {
      const clone = await this.get(id);
      if (!clone) return null;
      await fn(clone);
      await this.write(clone);
      return clone;
    } finally {
      release();
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }
  async photoPath(id) {
    const c = await this.get(id);
    return c?.photoFile ? path.join(this.dir, "clones", c.photoFile) : null;
  }
  videoPath(name) {
    if (!/^[0-9a-f]{64}\.(mp4|webm|mov)$/.test(name || "")) return null;
    return path.join(this.uploadsDir, name);
  }
  async removeVideo(name) {
    const p = this.videoPath(name);
    if (p) await fs.rm(p, { force: true });
  }
  async remove(id) {
    const c = await this.get(id);
    if (!c) return;
    if (c.photoFile) await fs.rm(path.join(this.dir, "clones", c.photoFile), { force: true });
    if (c.video?.file) await this.removeVideo(c.video.file);
    await fs.rm(this.file(id), { force: true });
  }
}
