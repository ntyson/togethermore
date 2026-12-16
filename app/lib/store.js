// Minimal file-based store: one JSON file per clone plus the source photo.
// On Railway, mount a volume at DATA_DIR so clones survive redeploys.
import fs from "node:fs/promises";
import path from "node:path";

const ID_RE = /^[0-9a-f-]{36}$/;

export class Store {
  constructor(dir) {
    this.dir = dir;
  }
  async init() {
    await fs.mkdir(path.join(this.dir, "clones"), { recursive: true });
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
    await this.update(clone);
  }
  async update(clone) {
    const f = this.file(clone.id);
    await fs.writeFile(`${f}.tmp`, JSON.stringify(clone, null, 2));
    await fs.rename(`${f}.tmp`, f);
  }
  async photoPath(id) {
    const c = await this.get(id);
    return c?.photoFile ? path.join(this.dir, "clones", c.photoFile) : null;
  }
  async remove(id) {
    const c = await this.get(id);
    if (!c) return;
    if (c.photoFile) await fs.rm(path.join(this.dir, "clones", c.photoFile), { force: true });
    await fs.rm(this.file(id), { force: true });
  }
}
