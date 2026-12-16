// People: the family member ("you", kind "self") and the loved ones they make AI versions for
// (kind "lovedOne"). Each person has a Life Story: a file of short entries that keeps growing,
// from onboarding, training sessions, and things a loved one mentions on calls.
//
// Ownership: a person belongs to one user (ownerId). Each user has at most one "self" profile, and
// every AI version they make takes its personality from it, so it carries across all their AI versions.
// Each loved one is who an AI version is for (and, later, what a subscription is attached to).
import path from "node:path";
import crypto from "node:crypto";
import { FileDocs, PgDocs } from "./db.js";

// Topics the Life Story is organised by; training sessions work through the gaps.
export const TOPICS = {
  self: [
    ["basics", "The basics"],
    ["childhood", "Growing up"],
    ["family", "Family"],
    ["shared", "Memories with your loved ones"],
    ["work", "Work and life's work"],
    ["places", "Places"],
    ["loves", "Favourite things"],
    ["sayings", "How you talk and what you always say"],
    ["values", "What matters to you"],
    ["milestones", "Big moments"],
    ["calls", "From calls"],
    ["other", "Other"],
  ],
  lovedOne: [
    ["basics", "The basics"],
    ["childhood", "Growing up"],
    ["family", "Family and important people"],
    ["work", "Work and life's work"],
    ["places", "Places"],
    ["loves", "Favourite things"],
    ["comfort", "What comforts them"],
    ["avoid", "Things to steer away from"],
    ["routine", "Day to day and care"],
    ["milestones", "Big moments"],
    ["calls", "Mentioned on calls"],
    ["other", "Other"],
  ],
};
export const topicIds = (kind) => TOPICS[kind].map(([id]) => id);

// Fields a person record can have. Loved-one onboarding is deliberately short.
const FIELDS = {
  self: ["name", "speakingStyle"],
  lovedOne: ["callName", "name", "relationship", "youAre", "setting", "loves", "avoid", "notes"],
};

export class People {
  constructor(dataDir, pool = null) {
    this.docs = pool ? new PgDocs(pool, "people") : new FileDocs(path.join(dataDir, "people"));
    this.selfLocks = new Map();
  }
  init() {
    return this.docs.init();
  }
  get(id) {
    return this.docs.get(id);
  }
  async list(filter = () => true) {
    return (await this.docs.list()).filter(filter).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  write(p) {
    return this.docs.write(p);
  }
  patch(id, fn) {
    return this.docs.patch(id, async (p) => {
      await fn(p);
      p.updatedAt = new Date().toISOString();
    });
  }
  remove(id) {
    return this.docs.remove(id);
  }

  async create(kind, owner, fields = {}) {
    const p = {
      id: crypto.randomUUID(),
      kind,
      ownerId: owner?.id || null,
      ownerEmail: owner?.email || null,
      ...cleanFields(kind, fields),
      story: [],
      summary: "",
      summaryAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (kind === "lovedOne") p.plan = { status: "founding" }; // subscriptions attach here later
    await this.write(p);
    return p;
  }

  // The user's own profile, made on first use. ownerId null = local / no sign-in mode.
  // Serialised per owner, so two requests at once can't make two profiles.
  async selfFor(owner, { create = true, name = "" } = {}) {
    const ownerId = owner?.id || null;
    const key = ownerId || "(none)";
    const prev = this.selfLocks.get(key) || Promise.resolve();
    const run = prev.then(async () => {
      const [existing] = await this.list((p) => p.kind === "self" && p.ownerId === ownerId);
      if (existing || !create) return existing || null;
      return this.create("self", owner, { name: name || owner?.name?.split(" ")[0] || "" });
    });
    this.selfLocks.set(key, run.catch(() => {}));
    return run;
  }
  lovedOnesFor(ownerId) {
    return this.list((p) => p.kind === "lovedOne" && p.ownerId === ownerId);
  }
}

export function cleanFields(kind, input = {}) {
  const out = {};
  for (const k of FIELDS[kind]) if (input[k] !== undefined) out[k] = String(input[k] ?? "").trim().slice(0, 4000);
  return out;
}

// Adds Life Story entries; skips empty ones and exact repeats. Returns the entries added.
export function addEntries(person, entries, source) {
  const topics = topicIds(person.kind);
  const seen = new Set(person.story.map((e) => norm(e.text)));
  const added = [];
  for (const e of entries || []) {
    const text = String(e?.text || "").trim().slice(0, 6000);
    if (!text || seen.has(norm(text))) continue;
    seen.add(norm(text));
    const entry = { id: crypto.randomUUID().slice(0, 8), text, topic: topics.includes(e.topic) ? e.topic : "other", source, at: new Date().toISOString() };
    person.story.push(entry);
    added.push(entry);
  }
  return added;
}
const norm = (s) => s.toLowerCase().replace(/\s+/g, " ").trim();

// Short label for a loved one, e.g. "Mom" or "Margaret".
export const lovedOneLabel = (p) => p?.callName || p?.name || "your loved one";

// The Life Story as text for a prompt: Claude's summary, plus entries added since it was written.
export function storyText(person, { max = 400 } = {}) {
  if (!person) return "";
  const labels = Object.fromEntries(TOPICS[person.kind].map(([id, label]) => [id, label]));
  const since = person.summaryAt && person.summary ? person.story.filter((e) => e.at > person.summaryAt) : person.story;
  const recent = since.slice(-max);
  const parts = [];
  if (person.summary) parts.push(person.summary.trim());
  if (recent.length) {
    const byTopic = new Map();
    for (const e of recent) {
      if (!byTopic.has(e.topic)) byTopic.set(e.topic, []);
      byTopic.get(e.topic).push(e);
    }
    const lines = [];
    for (const [topic, list] of byTopic) {
      lines.push(`${labels[topic] || topic}:`);
      const fromCall = person.kind === "self" ? " (came up on a call; may not be accurate)" : " (they mentioned this on a call; may not be accurate)";
      for (const e of list) lines.push(`- ${e.text}${e.source === "call" ? fromCall : ""}`);
    }
    parts.push((person.summary ? "Added since:\n" : "") + lines.join("\n"));
  }
  return parts.join("\n\n");
}

// How full each topic is, for the profile page and to steer training sessions.
export function coverage(person) {
  const counts = Object.fromEntries(topicIds(person.kind).map((t) => [t, 0]));
  for (const e of person.story) counts[e.topic] = (counts[e.topic] || 0) + 1;
  return counts;
}

// Notes on past calls, kept on the family member's own profile (one per call, newest last), so every
// AI version of them can pick up where the last call with that loved one left off.
export function addCallNote(self, note) {
  self.callNotes = [...(self.callNotes || []).filter((n) => n.callId !== note.callId), note].slice(-100);
}
export function callNotesFor(self, lovedOneId) {
  return (self?.callNotes || []).filter((n) => !lovedOneId || n.lovedOneId === lovedOneId);
}
// The last few call notes as prompt lines: "- 2 days ago: ...".
export function recentCallsText(self, lovedOneId, { max = 6, now = Date.now() } = {}) {
  const day = (iso) => {
    const d = Math.floor((startOfDay(now) - startOfDay(Date.parse(iso))) / 864e5);
    return d <= 0 ? "Earlier today" : d === 1 ? "Yesterday" : d < 14 ? `${d} days ago` : d < 60 ? `${Math.round(d / 7)} weeks ago` : `${Math.round(d / 30)} months ago`;
  };
  return callNotesFor(self, lovedOneId)
    .slice(-max)
    .map((n) => `- ${day(n.at)}: ${n.text}`)
    .join("\n");
}
const startOfDay = (t) => {
  const d = new Date(t);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
};
