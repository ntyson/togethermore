// Settings an admin edits at /admin: prices, how long the beta price is locked, and the page's counters.
// Stored as one JSON row (key 'site') in the shared settings table; anything not saved yet uses DEFAULTS.
import { pool, query } from "./db.mjs";
export { money, describe } from "./terms.mjs"; // the price in plain words (shared with the admin preview)

export const DEFAULTS = Object.freeze({
  regularPriceCents: 99900, // the monthly price after the beta / after the lock ends
  betaPriceCents: 49900, // the first month, paid at beta sign-up
  lockedPriceCents: 49900, // the monthly price while it's locked in
  lockMonths: 12, // how many paid months (including the first) are at the locked price; 0 = for as long as they stay a member
  freeMonths: 3, // free months founding members get after their first paid month (the next payment is 1 + this many months later)
  betaOpen: true, // false: no checkout, the page offers the free waitlist only
  foundingSpots: 1000,
  showCountFrom: 50, // hide the live signup count until it reaches this
  countBaseline: 0, // real signups collected before the database existed, added to the live count
  appUrl: process.env.APP_URL || "https://app-production-cdb495f1.up.railway.app", // where members set up their companion
});

const FIELDS = {
  regularPriceCents: cents,
  betaPriceCents: cents,
  lockedPriceCents: cents,
  lockMonths: int(0, 120),
  freeMonths: int(0, 12),
  betaOpen: (v) => (typeof v === "boolean" ? v : undefined),
  foundingSpots: int(1, 1_000_000),
  showCountFrom: int(0, 1_000_000),
  countBaseline: int(0, 1_000_000),
  appUrl: (v) => {
    try {
      const u = new URL(String(v).trim());
      return u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) ? u.href.replace(/\/$/, "") : undefined;
    } catch {
      return undefined;
    }
  },
};
const MESSAGES = {
  regularPriceCents: "Enter a price between $1 and $100,000.",
  betaPriceCents: "Enter a price between $1 and $100,000.",
  lockedPriceCents: "Enter a price between $1 and $100,000.",
  lockMonths: "Enter a whole number of months from 0 to 120 (0 means for as long as they stay a member).",
  freeMonths: "Enter a whole number of months from 0 to 12.",
  betaOpen: "Choose open or closed.",
  foundingSpots: "Enter a whole number from 1 to 1,000,000.",
  showCountFrom: "Enter a whole number from 0 to 1,000,000.",
  countBaseline: "Enter a whole number from 0 to 1,000,000.",
  appUrl: "Enter a full https:// address.",
};

let cache = { at: 0, value: null };

/** The current settings (defaults merged with what's saved). Cached for 15 seconds. */
export async function getSettings() {
  if (cache.value && Date.now() - cache.at < 15_000) return cache.value;
  let saved = {};
  if (pool) {
    try {
      const { rows } = await query("SELECT value FROM settings WHERE key = 'site'");
      saved = rows[0]?.value || {};
    } catch (err) {
      console.error("settings: couldn't read, using defaults:", err.message);
      if (cache.value) return cache.value;
    }
  }
  const value = { ...DEFAULTS };
  for (const [k, check] of Object.entries(FIELDS)) if (k in saved && check(saved[k]) !== undefined) value[k] = check(saved[k]);
  cache = { at: Date.now(), value };
  return value;
}

/** Checks a partial update. Returns { values } or { errors: { field: message } }. */
export function validate(patch, current) {
  const values = {};
  const errors = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in FIELDS)) continue;
    const ok = FIELDS[k](v);
    if (ok === undefined) errors[k] = MESSAGES[k];
    else values[k] = ok;
  }
  const next = { ...current, ...values };
  if (!errors.regularPriceCents && !errors.lockedPriceCents && next.lockMonths > 0 && next.regularPriceCents < next.lockedPriceCents) {
    errors.regularPriceCents = "The regular price can't be lower than the locked price.";
  }
  return Object.keys(errors).length ? { errors } : { values };
}

export async function saveSettings(values, by) {
  if (!pool) throw Object.assign(new Error("There's no database, so settings can't be saved. Set DATABASE_URL."), { status: 503 });
  const current = await getSettings();
  const next = { ...current, ...values, updatedBy: by || null };
  await query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('site', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(next)],
  );
  cache = { at: 0, value: null };
  return getSettings();
}

function cents(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 100 && n <= 10_000_000 ? n : undefined;
}
function int(min, max) {
  return (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
  };
}
