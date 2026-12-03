import { Hono } from "hono";
import { discordInteractionsHandler } from "./handlers/discord-interactions";
import { gmailPushHandler } from "./handlers/gmail-push";
import { healthHandler } from "./handlers/health";
import { telegramCallbackHandler } from "./handlers/telegram-callback";
import type { Env } from "./types";

export const app = new Hono<{ Bindings: Env }>();

app.get("/health", healthHandler);
app.post("/telegram/webhook", telegramCallbackHandler);
app.post("/discord/interactions", discordInteractionsHandler);
app.post("/gmail/push", gmailPushHandler);

app.notFound((c) => {
  return c.json({ ok: false, error: "not_found" }, 404);
});
