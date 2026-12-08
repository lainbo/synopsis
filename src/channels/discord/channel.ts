import type { Channel } from "../channel";
import { editDiscordMessage, openDiscordDm, sendDiscordMessage } from "./api";
import { handleDiscordInteraction } from "./interactions";
import { buildSummaryMessage } from "./message";

export const discord: Channel = {
  webhookPath: "/discord/interactions",
  handleWebhook: handleDiscordInteraction,
  send: (env, { key, text, ref }) => sendDiscordMessage(env, buildSummaryMessage(text, ref), key),
  edit: (env, { chatId, messageId }, { text, ref }) =>
    editDiscordMessage(env, chatId, messageId, buildSummaryMessage(text, ref)),
  warmUp: async (env) => {
    await openDiscordDm(env);
  }
};
