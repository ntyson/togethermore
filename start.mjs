// Marketing site server (Express). The landing page is static (public/, served with the settings in public/serve.json);
// the only thing a static page can't do on its own is keep signups, so the server adds:
//   POST /api/waitlist        waitlist signups: saved to Postgres, also forwarded to the old waitlist API (server/waitlist.mjs)
//   GET  /api/waitlist/count  the live signup count for "Join N families" and the founding counter
//   POST /api/questions       "Ask a question" form: saved to the `questions` table (server/questions.mjs)
// It exits cleanly on SIGTERM so Railway doesn't mark the old deployment "crashed" on redeploy.
import fs from "node:fs";
import express from "express";
import handler from "serve-handler";
import { close as closeDb } from "./server/db.mjs";
import { startWaitlist, handleWaitlist, handleWaitlistCount } from "./server/waitlist.mjs";
import { handleQuestion } from "./server/questions.mjs";

const config = { ...JSON.parse(fs.readFileSync(new URL("./public/serve.json", import.meta.url))), public: "public" };
const port = Number(process.env.PORT) || 3000;
const app = express();
app.disable("x-powered-by");

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// The waitlist reads its own body (with its own size limit and error messages).
app.all("/api/waitlist", wrap(handleWaitlist));
app.all("/api/waitlist/count", wrap(handleWaitlistCount));
app.all("/api/questions", wrap(handleQuestion));
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));
app.use("/api", (err, _req, res, _next) => {
  console.error("api error:", err.message);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

// Everything else: static files, exactly as the `serve` CLI would (rewrites, headers, no directory listings).
app.use((req, res) => handler(req, res, config));

const server = app.listen(port, "0.0.0.0", () => console.log(`TogetherMore site on http://0.0.0.0:${port}`));
startWaitlist();

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`${signal} received: shutting down cleanly`);
    server.close(() => closeDb().finally(() => process.exit(0)));
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
