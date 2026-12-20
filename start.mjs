// Marketing site server (Express). The landing page is static (public/, served with the settings in public/serve.json).
// Since Dec 19, 2026 the page is a copy of the original www.togethermore.ai site: its waitlist form posts straight to the old
// waitlist API and it has no chat, so the public routes below are unused for now. They're kept so the page can use them again:
//   POST /api/waitlist        waitlist signups: saved to Postgres, also forwarded to the old waitlist API (server/waitlist.mjs)
//   GET  /api/waitlist/count  the signup count
//   /api/chat...              "Request more info" live chat: AI first, the team can take over (server/chat.mjs)
//   /admin                    the chat inbox, behind ADMIN_PASSWORD (server/admin.html); still has the chats from before
// It exits cleanly on SIGTERM so Railway doesn't mark the old deployment "crashed" on redeploy.
import fs from "node:fs";
import express from "express";
import handler from "serve-handler";
import { close as closeDb } from "./server/db.mjs";
import { startWaitlist, handleWaitlist, handleWaitlistCount } from "./server/waitlist.mjs";
import {
  startChat, pollChat, postVisitorMessage,
  adminAuth, adminListChats, adminGetChat, adminPostMessage, adminSetMode, adminSetHandled,
} from "./server/chat.mjs";
import { aiEnabled } from "./server/chat-ai.mjs";

const config = { ...JSON.parse(fs.readFileSync(new URL("./public/serve.json", import.meta.url))), public: "public" };
const port = Number(process.env.PORT) || 3000;
const app = express();
app.disable("x-powered-by");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// The waitlist reads its own body (with its own size limit and error messages).
app.all("/api/waitlist", wrap(handleWaitlist));
app.all("/api/waitlist/count", wrap(handleWaitlistCount));
const json = express.json({ limit: "16kb" });
app.post("/api/chat", json, wrap(startChat));
app.get("/api/chat/:id", wrap(pollChat));
app.post("/api/chat/:id/messages", json, wrap(postVisitorMessage));
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));
app.use("/api", (err, _req, res, _next) => {
  // express.json() rejects bad or oversized bodies with a status of 400 or 413.
  if (err.status === 400 || err.status === 413) {
    return res.status(err.status).json({ success: false, error: err.status === 413 ? "That message is too long." : "Something went wrong. Please try again." });
  }
  console.error("api error:", err.message);
  res.status(500).json({ success: false, error: "Something went wrong. Please try again." });
});

// The chat inbox. The page itself is in server/, not public/, so it's only served behind the password.
app.use("/admin", adminAuth);
app.get("/admin", (_req, res) => res.sendFile(new URL("./server/admin.html", import.meta.url).pathname));
app.get("/admin/api/chats", wrap(adminListChats));
app.get("/admin/api/chats/:id", wrap(adminGetChat));
app.post("/admin/api/chats/:id/messages", json, wrap(adminPostMessage));
app.post("/admin/api/chats/:id/mode", json, wrap(adminSetMode));
app.post("/admin/api/chats/:id/handled", json, wrap(adminSetHandled));
app.use("/admin", (err, _req, res, _next) => {
  console.error("admin error:", err.message);
  res.status(err.status || 500).json({ error: err.status === 400 ? "Bad request." : "Something went wrong." });
});

// Everything else: static files, exactly as the `serve` CLI would (rewrites, headers, no directory listings).
app.use((req, res) => handler(req, res, config));

const server = app.listen(port, "0.0.0.0", () => console.log(`TogetherMore site on http://0.0.0.0:${port}`));
startWaitlist();
console.log(aiEnabled ? "chat: AI assistant on" : "chat: ANTHROPIC_API_KEY is not set, so only the team answers chats");

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`${signal} received: shutting down cleanly`);
    server.close(() => closeDb().finally(() => process.exit(0)));
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
