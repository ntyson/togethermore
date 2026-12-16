// One-time move of the old file storage (DATA_DIR on the Railway volume) into Postgres.
// Runs at startup when DATABASE_URL is set. The files are left where they are as a backup;
// a "filesImported" setting makes sure they are only imported once.
import fs from "node:fs/promises";
import path from "node:path";
import { getSetting, setSetting, withTx } from "./db.js";

const ID_JSON = /^[0-9a-f-]{36}\.json$/;
const PHOTO_TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

async function readJsonDir(dir) {
  const out = [];
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!ID_JSON.test(name)) continue;
    try {
      out.push(JSON.parse(await fs.readFile(path.join(dir, name), "utf8")));
    } catch (err) {
      console.warn(`import: skipped ${name}: ${err.message}`);
    }
  }
  return out;
}

export async function importFiles(pool, dataDir, store, { videosInBackground = false } = {}) {
  if (!(await getSetting(pool, "filesImported"))) {
    const clones = await readJsonDir(path.join(dataDir, "clones"));
    const people = await readJsonDir(path.join(dataDir, "people"));
    const counts = { clones: 0, photos: 0, people: 0, usageEvents: 0, rates: false };
    await withTx(pool, async (db) => {
      for (const c of clones) {
        const r = await db.query("insert into clones (id, owner_id, created_at, data) values ($1, $2, $3, $4) on conflict (id) do nothing", [
          c.id,
          c.ownerId || null,
          c.createdAt || new Date().toISOString(),
          JSON.stringify(c),
        ]);
        counts.clones += r.rowCount;
        if (c.photoFile) {
          const buf = await fs.readFile(path.join(dataDir, "clones", c.photoFile)).catch(() => null);
          if (buf) {
            const ext = path.extname(c.photoFile).slice(1);
            const p = await db.query("insert into photos (clone_id, mimetype, data) values ($1, $2, $3) on conflict (clone_id) do nothing", [c.id, PHOTO_TYPES[ext] || "image/jpeg", buf]);
            counts.photos += p.rowCount;
          }
        }
      }
      for (const p of people) {
        const r = await db.query("insert into people (id, owner_id, kind, created_at, data) values ($1, $2, $3, $4, $5) on conflict (id) do nothing", [
          p.id,
          p.ownerId || null,
          p.kind || null,
          p.createdAt || new Date().toISOString(),
          JSON.stringify(p),
        ]);
        counts.people += r.rowCount;
      }
      const usageDir = path.join(dataDir, "usage");
      for (const name of (await fs.readdir(usageDir).catch(() => [])).filter((n) => /^\d{4}-\d{2}\.jsonl$/.test(n)).sort()) {
        const lines = (await fs.readFile(path.join(usageDir, name), "utf8")).split("\n");
        for (const line of lines) {
          let ev;
          try {
            ev = line && JSON.parse(line);
          } catch {}
          if (!ev?.t || !ev.p) continue;
          await db.query("insert into usage_events (t, provider, clone_id, owner_id, data) values ($1, $2, $3, $4, $5)", [ev.t, ev.p, ev.clone || null, ev.owner || null, JSON.stringify(ev)]);
          counts.usageEvents++;
        }
      }
      const rates = await fs.readFile(path.join(usageDir, "rates.json"), "utf8").then(JSON.parse, () => null);
      if (rates && !(await db.query("select 1 from settings where key = 'rates'")).rowCount) {
        await setSetting(pool, "rates", rates, db);
        counts.rates = true;
      }
      await setSetting(pool, "filesImported", { at: new Date().toISOString(), from: dataDir, ...counts }, db);
    });
    console.log(
      `Imported the old files into Postgres: ${counts.clones} AI version(s), ${counts.photos} photo(s), ${counts.people} profile(s), ${counts.usageEvents} spend record(s)${counts.rates ? ", spend rates" : ""}.`,
    );
  }

  const videos = moveLocalVideos(pool, store).catch((err) => console.warn("moving training videos failed", err.message));
  if (!videosInBackground) await videos;
}

// Training videos still sitting in DATA_DIR/uploads (from before Postgres, or a copy cut short by
// a restart) are moved into the database.
async function moveLocalVideos(pool, store) {
  const { rows } = await pool.query("select name from videos");
  const have = new Set(rows.map((r) => r.name));
  for (const name of await fs.readdir(store.uploadsDir).catch(() => [])) {
    if (have.has(name) || !store.localVideo(name)) continue;
    try {
      await store.keepVideo(name);
      console.log(`Moved training video ${name.slice(0, 8)}… into Postgres`);
    } catch (err) {
      console.warn(`Couldn't move training video ${name.slice(0, 8)}… into Postgres: ${err.message}`);
    }
  }
}
