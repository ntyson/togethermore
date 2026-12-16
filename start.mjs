// Marketing site server. Serves public/ with the settings in public/serve.json (same as the `serve`
// CLI), takes waitlist signups at POST /api/waitlist and serves their count at GET /api/waitlist/count
// (see waitlist.mjs), and exits cleanly on SIGTERM so Railway doesn't mark the old deployment "crashed".
import http from "node:http";
import fs from "node:fs";
import handler from "serve-handler";
import { startWaitlist, handleWaitlist, handleWaitlistCount, closeWaitlist } from "./waitlist.mjs";

const config = { ...JSON.parse(fs.readFileSync(new URL("./public/serve.json", import.meta.url))), public: "public" };
const port = Number(process.env.PORT) || 3000;

const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/api/waitlist" || path === "/api/waitlist/count") {
    const handle = path === "/api/waitlist" ? handleWaitlist : handleWaitlistCount;
    return handle(req, res).catch((err) => {
      console.error("waitlist: unexpected error:", err.message);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ success: false, error: "Something went wrong. Please try again." }));
      }
    });
  }
  return handler(req, res, config);
});
server.listen(port, "0.0.0.0", () => console.log(`TogetherMore site on http://0.0.0.0:${port}`));
startWaitlist();

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`${signal} received: shutting down cleanly`);
    server.close(() => closeWaitlist().finally(() => process.exit(0)));
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
