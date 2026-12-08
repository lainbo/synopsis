import type { Channel } from "../channel";
import { editTelegramMessage, sendTelegramMessage } from "./api";
import { buildSummaryMessage } from "./message";
import { handleTelegramWebhook } from "./webhook";

export const telegram: Channel = {
  webhookPath: "/telegram/webhook",
  handleWebhook: handleTelegramWebhook,
  send: (env, { text, ref }) => sendTelegramMessage(env, buildSummaryMessage(text, ref)),
  edit: (env, { messageId }, { text, ref }) =>
    editTelegramMessage(env, messageId, buildSummaryMessage(text, ref))
};
