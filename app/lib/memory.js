// Claude jobs that grow a Life Story:
//   - interview(): one step of a training session. Files what the last answer said, then asks the next question.
//   - learnFromCall(): after a call, files new things the loved one shared about themselves.
//   - summarize(): rewrites the person's summary from all their entries, so prompts stay compact.
import { TOPICS, topicIds, storyText, coverage, lovedOneLabel } from "./people.js";

const BETAS = ["server-side-fallback-2026-07-01"];

const factsSchema = (kind) => ({
  type: "array",
  description: "New facts from the latest answer. Empty if it added nothing new.",
  items: {
    type: "object",
    properties: {
      text: { type: "string", description: "One standalone fact or memory, one or two sentences, third person, with names. Keep their own words for sayings." },
      topic: { type: "string", enum: topicIds(kind) },
    },
    required: ["text", "topic"],
    additionalProperties: false,
  },
});

async function askJson(anthropic, { model, system, messages, schema, effort = "low", maxTokens = 2000 }) {
  const msg = await anthropic.beta.messages.create({
    model,
    max_tokens: maxTokens,
    betas: BETAS,
    fallbacks: "default",
    output_config: { effort, format: { type: "json_schema", schema } },
    system,
    messages,
  });
  if (msg.stop_reason === "refusal") throw new Error("Claude declined this one. Try rephrasing.");
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try {
    return { data: JSON.parse(text), message: msg };
  } catch {
    throw new Error(msg.stop_reason === "max_tokens" ? "The answer was too long to process. Try a shorter one." : "Couldn't read Claude's answer.");
  }
}

function subjectLine(person, self) {
  if (person.kind === "self") return `${person.name || "the user"} (the family member using TogetherMore)`;
  const label = lovedOneLabel(person);
  const who = [person.name && person.name !== label ? person.name : "", person.relationship ? `${self?.name || "the user"}'s ${person.relationship}` : ""].filter(Boolean).join(", ");
  return `${label}${who ? ` (${who})` : ""}, who is living with dementia`;
}

// One step of a training session. history: [{ role: "assistant"|"user", content }], oldest first,
// ending with the user's latest answer (or empty to start). focus: an optional topic id.
export async function interview(anthropic, { model, person, self, history, focus }) {
  const kind = person.kind;
  const counts = coverage(person);
  const topics = TOPICS[kind].filter(([id]) => id !== "calls").map(([id, label]) => `- ${id} (${label}): ${counts[id] || 0} entries`);
  const userName = self?.name || "the user";
  const aboutSelf = kind === "self";
  const subject = subjectLine(person, self);

  const system = [
    `You are TogetherMore's life-story interviewer. You're talking with ${userName}, a family member, to build the Life Story file of ${aboutSelf ? "themselves" : subject}.`,
    aboutSelf
      ? `${userName} is making an AI version of themselves that their loved one with dementia can video-call. The richer their Life Story, the more the AI version sounds like them and the more memories it can share.`
      : `An AI version of ${userName} will video-call ${lovedOneLabel(person)}. The richer ${lovedOneLabel(person)}'s Life Story, the better it can talk about the people, places and things they love, and avoid what upsets them.`,
    "",
    "Each turn:",
    "1. Read the latest answer and file every new, concrete fact or memory in it as `facts` (standalone, third person, with names; keep memorable phrases in their own words). Don't repeat what's already in the Life Story. Don't invent or infer.",
    "2. Write `reply`: a brief, warm acknowledgement of what they shared (one short sentence, no flattery), then exactly ONE next question.",
    "",
    "Good questions are specific and easy to answer in a few sentences, and invite a story: who, where, what happened, what it felt like. Follow up on something interesting they just said, or move to a topic with few entries. Don't ask for things already known. Avoid yes/no questions.",
    aboutSelf
      ? "Also ask how they talk with their loved ones: nicknames, phrases they always say, their humour, how they say goodbye."
      : `Also learn what comforts ${lovedOneLabel(person)}, what to steer away from, and their routines, but they are not the one being interviewed: ask ${userName} about them.`,
    "Be sensitive: dementia, grief and family history can be painful. If an answer is short or they'd rather not, move on gently.",
    "If there's no answer yet, greet them in one short sentence and ask the first question.",
    "",
    "Topics and how many entries each has so far:",
    ...topics,
    focus ? `\n${userName} asked to focus on: ${TOPICS[kind].find(([id]) => id === focus)?.[1] || focus}. Stay on it until it's well covered.` : "",
    "",
    `${aboutSelf ? `${userName}'s` : `${lovedOneLabel(person)}'s`} Life Story so far:`,
    storyText(person, { max: 300 }) || "(empty)",
    "",
    kind === "lovedOne" ? onboardingText(person, userName) : person.speakingStyle ? `How ${userName} talks: ${person.speakingStyle}` : "",
  ].join("\n");

  const trimmed = trimHistory(history);
  const messages = trimmed.length ? trimmed : [{ role: "user", content: "(Start the session.)" }];

  return askJson(anthropic, {
    model,
    system,
    messages,
    effort: "medium",
    schema: {
      type: "object",
      properties: { facts: factsSchema(kind), reply: { type: "string" } },
      required: ["facts", "reply"],
      additionalProperties: false,
    },
  });
}

// Keep a training session's history to the most recent exchanges, starting with a user turn.
function trimHistory(history) {
  const h = history
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, 6000) }))
    .slice(-24);
  // The API needs a user turn first; the session opens with the interviewer's question.
  if (h.length && h[0].role !== "user") h.unshift({ role: "user", content: "(Start the session.)" });
  return h;
}

function onboardingText(p, userName) {
  const lines = [];
  if (p.youAre) lines.push(`${userName} is their ${p.youAre}.`);
  if (p.setting) lines.push(`Lives: ${p.setting}`);
  if (p.loves) lines.push(`Loves talking about: ${p.loves}`);
  if (p.avoid) lines.push(`Topics to avoid: ${p.avoid}`);
  if (p.notes) lines.push(`Notes: ${p.notes}`);
  return lines.length ? `What ${userName} told us when setting up ${lovedOneLabel(p)}'s profile:\n${lines.join("\n")}` : "";
}

// After a call: what's worth keeping, for both sides.
//   lovedOneFacts: new things the loved one shared about their own life (filed in their Life Story).
//   selfFacts:     new things about the family member that came up: what the loved one said about them,
//                  memories they share (filed in the family member's own Life Story, so every AI version knows).
//   note:          a short note on the call, so the next call can pick up where this one left off.
// transcript: [{ role: "user" (the loved one) | "assistant" (the AI version), content }]
export async function learnFromCall(anthropic, { model, lovedOne, self, transcript }) {
  const label = lovedOneLabel(lovedOne);
  const me = self?.name || "the family member";
  const lines = transcript
    .filter((m) => typeof m.content === "string" && m.content.trim())
    .slice(-120)
    .map((m) => `${m.role === "user" ? label : `AI version of ${me}`}: ${m.content.slice(0, 2000)}`);
  if (!lines.some((l) => l.startsWith(`${label}:`))) return { data: { lovedOneFacts: [], selfFacts: [], note: "" }, message: null };
  const system = [
    `You keep the Life Story files for a family. Below is a transcript of a video call between ${subjectLine(lovedOne, self)}, and an AI version of ${me}, their ${lovedOne.youAre || "family member"}.`,
    "",
    `lovedOneFacts: anything new ${label} shared about their own life, people, likes and memories, plus anything that clearly upset them (topic "avoid") or comforted them (topic "comfort"). ${label} has dementia, so what they say may be confused or inaccurate: write it as what they said ("${label} said..."), never as established fact.`,
    `selfFacts: anything new about ${me} that came up, from ${label}'s side: what ${label} said about ${me}, or memories ${label} brought up that involve ${me} (write it as "${label} remembered..."). Never file what the AI version said about itself: it may be made up.`,
    `note: two or three plain sentences for next time: what they talked about, how ${label} seemed, and anything worth picking up again (a story left unfinished, something the AI version said it would ask about). Empty if nothing happened.`,
    "",
    "Skip small talk, questions, and anything already in a Life Story. Most calls add only a few facts or none.",
    "",
    `${label}'s Life Story so far:`,
    storyText(lovedOne, { max: 300 }) || "(empty)",
    "",
    `${me}'s Life Story so far:`,
    storyText(self, { max: 300 }) || "(empty)",
  ].join("\n");
  return askJson(anthropic, {
    model,
    system,
    messages: [{ role: "user", content: `Call transcript:\n\n${lines.join("\n")}` }],
    maxTokens: 3000,
    schema: {
      type: "object",
      properties: { lovedOneFacts: factsSchema("lovedOne"), selfFacts: factsSchema("self"), note: { type: "string" } },
      required: ["lovedOneFacts", "selfFacts", "note"],
      additionalProperties: false,
    },
  });
}

// Rewrites the summary from every entry. Called after a training session or when many entries piled up.
export async function summarize(anthropic, { model, person, self }) {
  const all = person.story.map((e) => `- [${e.topic}${e.source === "call" ? ", from a call" : ""}] ${e.text}`).join("\n");
  const msg = await anthropic.beta.messages.create({
    model,
    max_tokens: 2500,
    betas: BETAS,
    fallbacks: "default",
    output_config: { effort: "low" },
    system: `Write a compact profile of ${subjectLine(person, self)} from their Life Story entries, for an AI that will ${person.kind === "self" ? "speak as them" : "talk with them"} on video calls. Plain prose grouped under short labels (e.g. "Growing up:"), up to about 500 words. Keep names, places, dates and their own phrases. Keep "from a call" items marked as things they said. Add nothing that isn't in the entries.`,
    messages: [{ role: "user", content: all || "(no entries)" }],
  });
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  return { text: msg.stop_reason === "refusal" ? "" : text, message: msg };
}
