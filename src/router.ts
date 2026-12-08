import { Hono } from "hono";
import { channels } from "./channels/registry";
import { gmailPushHandler, gmailWatchHandler, requireGmailDirect } from "./handlers/gmail-push";
import { healthHandler } from "./handlers/health";
import type { Env } from "./types";

export const app = new Hono<{ Bindings: Env }>();

app.get("/health", healthHandler);
app.post("/gmail/push", requireGmailDirect, gmailPushHandler);
app.post("/gmail/watch", requireGmailDirect, gmailWatchHandler);

for (const { webhookPath, handleWebhook } of Object.values(channels)) {
  app.post(webhookPath, handleWebhook);
}

app.notFound((c) => {
  return c.json({ ok: false, error: "not_found" }, 404);
});
