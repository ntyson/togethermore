// AI versions ("clones"): one record each, plus its photo and (for VIDEO_KEEP_DAYS) its training video.
// With Postgres (DATABASE_URL) all of it is in the database; otherwise files in DATA_DIR (local dev).
//
// Uploaded training videos first land in DATA_DIR/uploads (multer writes there). keepVideo() then
// copies them into Postgres and removes the local copy, so a redeploy never loses one.
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { FileDocs, PgDocs, withTx } from "./db.js";

const VIDEO_RE = /^[0-9a-f]{64}\.(mp4|webm|mov)$/;
const VIDEO_TYPES = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
const PHOTO_TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const CHUNK = 4 * 1024 * 1024;

export class Store {
  constructor(dir, pool = null) {
    this.dir = dir;
    this.pool = pool;
    this.docs = pool ? new PgDocs(pool, "clones") : new FileDocs(path.join(dir, "clones"));
  }
  async init() {
    await this.docs.init();
    await fs.mkdir(this.uploadsDir, { recursive: true });
  }
  get uploadsDir() {
    return path.join(this.dir, "uploads");
  }
  get(id) {
    return this.docs.get(id);
  }
  async list() {
    return (await this.docs.list()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  write(clone) {
    return this.docs.write(clone);
  }
  // Read-modify-write under a per-clone lock, so background face jobs and status checks never
  // overwrite each other's changes. fn may mutate the clone; returns the saved clone.
  patch(id, fn) {
    return this.docs.patch(id, fn);
  }
  async save(clone, photo) {
    if (photo) {
      const ext = photo.mimetype === "image/png" ? "png" : photo.mimetype === "image/webp" ? "webp" : "jpg";
      clone.photoFile = `${clone.id}.${ext}`;
      if (this.pool) {
        await this.pool.query(
          "insert into photos (clone_id, mimetype, data) values ($1, $2, $3) on conflict (clone_id) do update set mimetype = excluded.mimetype, data = excluded.data",
          [clone.id, PHOTO_TYPES[ext], photo.buffer],
        );
      } else {
        await fs.writeFile(path.join(this.dir, "clones", clone.photoFile), photo.buffer);
      }
    }
    await this.write(clone);
  }
  // { buffer, mimetype } or null
  async photo(id) {
    if (this.pool) {
      const r = await this.pool.query("select mimetype, data from photos where clone_id = $1", [id]);
      return r.rows[0] ? { mimetype: r.rows[0].mimetype, buffer: r.rows[0].data } : null;
    }
    const c = await this.get(id);
    if (!c?.photoFile) return null;
    const ext = path.extname(c.photoFile).slice(1);
    const buffer = await fs.readFile(path.join(this.dir, "clones", c.photoFile)).catch(() => null);
    return buffer ? { buffer, mimetype: PHOTO_TYPES[ext] || "image/jpeg" } : null;
  }
  async remove(id) {
    const c = await this.get(id);
    if (!c) return;
    if (c.video?.file) await this.removeVideo(c.video.file);
    if (this.pool) {
      await this.pool.query("delete from photos where clone_id = $1", [id]);
    } else if (c.photoFile) {
      await fs.rm(path.join(this.dir, "clones", c.photoFile), { force: true });
    }
    await this.docs.remove(id);
  }

  // ---------- Training videos ----------
  localVideo(name) {
    return VIDEO_RE.test(name || "") ? path.join(this.uploadsDir, name) : null;
  }
  // Move a just-uploaded video into Postgres (no-op without it). The local copy is removed afterwards;
  // a download already reading it carries on, and new ones are served from the database.
  async keepVideo(name) {
    const file = this.localVideo(name);
    if (!this.pool || !file) return;
    const st = await fs.stat(file);
    const mimetype = VIDEO_TYPES[path.extname(name).slice(1)];
    await withTx(this.pool, async (db) => {
      await db.query("delete from videos where name = $1", [name]);
      await db.query("insert into videos (name, mimetype, size, chunk_size, created_at) values ($1, $2, $3, $4, $5)", [name, mimetype, st.size, CHUNK, st.mtime]);
      let seq = 0;
      for await (const buf of createReadStream(file, { highWaterMark: CHUNK })) {
        await db.query("insert into video_chunks (name, seq, data) values ($1, $2, $3)", [name, seq++, buf]);
      }
    });
    await fs.rm(file, { force: true });
  }
  // { size, mimetype, createdMs } or null
  async videoInfo(name) {
    const file = this.localVideo(name);
    if (!file) return null;
    const st = await fs.stat(file).catch(() => null);
    if (st?.isFile()) return { size: st.size, mimetype: VIDEO_TYPES[path.extname(name).slice(1)], createdMs: st.mtimeMs, local: file };
    if (!this.pool) return null;
    const r = await this.pool.query("select mimetype, size, chunk_size, created_at from videos where name = $1", [name]);
    const v = r.rows[0];
    return v ? { size: Number(v.size), mimetype: v.mimetype, createdMs: v.created_at.getTime(), chunkSize: v.chunk_size } : null;
  }
  // Send a video, with Range support (for Tavus' downloader and the admin's video player).
  async sendVideo(name, req, res) {
    const info = await this.videoInfo(name);
    if (!info) return false;
    res.set("Cache-Control", "no-store");
    if (info.local) {
      await new Promise((resolve) => res.sendFile(info.local, (err) => (err && !res.headersSent && res.status(404).end(), resolve())));
      return true;
    }
    let start = 0;
    let end = info.size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        if (m[2]) end = Math.min(Number(m[2]), end);
      } else {
        start = Math.max(0, info.size - Number(m[2]));
      }
      if (start > end || start >= info.size) {
        res.status(416).set("Content-Range", `bytes */${info.size}`).end();
        return true;
      }
      res.status(206).set("Content-Range", `bytes ${start}-${end}/${info.size}`);
    }
    res.set({ "Content-Type": info.mimetype, "Content-Length": String(end - start + 1), "Accept-Ranges": "bytes" });
    if (req.method === "HEAD") return res.end(), true;
    const first = Math.floor(start / info.chunkSize);
    const last = Math.floor(end / info.chunkSize);
    let closed = false;
    res.on("close", () => (closed = true));
    for (let seq = first; seq <= last && !closed; seq++) {
      const r = await this.pool.query("select data from video_chunks where name = $1 and seq = $2", [name, seq]);
      let buf = r.rows[0]?.data;
      if (!buf) break;
      const base = seq * info.chunkSize;
      buf = buf.subarray(Math.max(0, start - base), Math.min(buf.length, end - base + 1));
      if (!res.write(buf)) await new Promise((r) => (closed ? r() : res.once("drain", r).once("close", r)));
    }
    res.end();
    return true;
  }
  async removeVideo(name) {
    const file = this.localVideo(name);
    if (!file) return;
    await fs.rm(file, { force: true });
    if (this.pool) await this.pool.query("delete from videos where name = $1", [name]);
  }
  // Delete videos uploaded before cutoffMs. Returns how many were deleted.
  async sweepVideos(cutoffMs) {
    let removed = 0;
    for (const name of await fs.readdir(this.uploadsDir).catch(() => [])) {
      const file = path.join(this.uploadsDir, name);
      const st = await fs.stat(file).catch(() => null);
      if (st?.isFile() && st.mtimeMs < cutoffMs) {
        await fs.rm(file, { force: true });
        removed++;
      }
    }
    if (this.pool) {
      const r = await this.pool.query("delete from videos where created_at < $1", [new Date(cutoffMs)]);
      removed += r.rowCount;
    }
    return removed;
  }
}
