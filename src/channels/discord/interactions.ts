import type { Context } from "hono";
import { enqueue } from "../../jobs/queue";
import { getDiscordUserId } from "../../services/config";
import { buildOriginalEmailText } from "../../services/email-readable-text";
import { trashGmailMessage } from "../../services/gmail-backup";
import { readGmailMail, type MailRef } from "../../services/gmail-mail";
import type { Env } from "../../types";
import { getErrorReason } from "../../utils/error-reason";
import { logError, logInfo } from "../../utils/logging";
import { decodeButtonData, type MailAction } from "../button-data";
import {
  deleteDiscordMessage,
  editInteractionMessage,
  sendInteractionFollowup,
  type InteractionWebhook
} from "./api";
import {
  buildOriginalMessage,
  buildSummaryPendingButtons,
  type DiscordActionRow,
  type DiscordMessageData
} from "./message";
import { verifyDiscordInteractionSignature } from "./signature";

type AppContext = Context<{ Bindings: Env }>;

const INTERACTION_TYPE_PING = 1;
const INTERACTION_TYPE_MESSAGE_COMPONENT = 3;
const MESSAGE_FLAG_EPHEMERAL = 64;

// Discord 要求 3 秒内应答，超过这段等待时间就先应答，再在后台补上结果。
const REPLY_WAIT_MS = 2000;

const REPLY_NEW_MESSAGE = 4;
const REPLY_ACKNOWLEDGE = 6;
const REPLY_UPDATE_MESSAGE = 7;

type InteractionReply =
  | { type: typeof REPLY_NEW_MESSAGE; data: { content: string; flags: number } }
  | { type: typeof REPLY_ACKNOWLEDGE }
  | { type: typeof REPLY_UPDATE_MESSAGE; data: DiscordMessageData | { components: DiscordActionRow[] } };

interface DiscordInteraction {
  type?: unknown;
  application_id?: string;
  token?: string;
  guild_id?: string | null;
  channel_id?: string;
  user?: { id?: string };
  message?: { id?: string };
  data?: { custom_id?: string };
}

interface Click {
  action: MailAction;
  ref: MailRef;
  channelId: string;
  messageId: string;
  webhook: InteractionWebhook;
}

export async function handleDiscordInteraction(c: AppContext): Promise<Response> {
  const publicKey = c.env.DISCORD_PUBLIC_KEY?.trim();

  if (!publicKey) {
    return c.notFound();
  }

  const rawBody = await c.req.text();
  const verified = await verifyDiscordInteractionSignature(
    publicKey,
    c.req.header("X-Signature-Ed25519") ?? "",
    c.req.header("X-Signature-Timestamp") ?? "",
    rawBody
  );

  if (!verified) {
    return new Response("Invalid request signature", { status: 401 });
  }

  const interaction = JSON.parse(rawBody) as DiscordInteraction;

  if (interaction.type === INTERACTION_TYPE_PING) {
    return c.json({ type: INTERACTION_TYPE_PING });
  }

  const click = parseOwnerClick(c.env, interaction);

  if (!click) {
    logInfo("discord_interaction_rejected");
    return c.json(buildNotice("操作不可用或已过期"));
  }

  return c.json(await replyInTime(c, click.webhook, runAction(c, click)));
}

// 只接受本人在 Bot 私信中的点击。
function parseOwnerClick(env: Env, interaction: DiscordInteraction): Click | null {
  const { type, application_id: applicationId, token, guild_id: guildId, channel_id: channelId } = interaction;
  const messageId = interaction.message?.id;
  const button = decodeButtonData(interaction.data?.custom_id);
  const isOwnerDm = !guildId && interaction.user?.id === getDiscordUserId(env);

  if (
    type !== INTERACTION_TYPE_MESSAGE_COMPONENT ||
    !isOwnerDm ||
    !button ||
    !applicationId ||
    !token ||
    !channelId ||
    !messageId
  ) {
    return null;
  }

  return { ...button, channelId, messageId, webhook: { applicationId, token } };
}

// 结果在时限内就绪就直接作为应答，按钮在此期间显示 Discord 自带的加载效果。
async function replyInTime(
  c: AppContext,
  webhook: InteractionWebhook,
  result: Promise<InteractionReply>
): Promise<InteractionReply> {
  const reply = await Promise.race([
    result,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), REPLY_WAIT_MS))
  ]);

  if (!reply) {
    c.executionCtx.waitUntil(
      result
        .then((late) => sendLateReply(webhook, late))
        .catch((error) => logError("discord_late_reply_failed", error))
    );
  }

  return reply ?? { type: REPLY_ACKNOWLEDGE };
}

async function sendLateReply(webhook: InteractionWebhook, reply: InteractionReply): Promise<void> {
  if (reply.type === REPLY_UPDATE_MESSAGE) {
    await editInteractionMessage(webhook, reply.data);
  } else if (reply.type === REPLY_NEW_MESSAGE) {
    await sendInteractionFollowup(webhook, reply.data);
  }
}

// 失败时消息和按钮保持原样，可以直接再点一次。
async function runAction(c: AppContext, click: Click): Promise<InteractionReply> {
  const { action, messageId } = click;

  try {
    const reply = await actions[action](c, click);
    logInfo("discord_interaction_done", { action, messageId });
    return reply;
  } catch (error) {
    logError("discord_interaction_failed", error, { action, messageId });
    return buildNotice(`操作失败（${getErrorReason(error)}），请稍后重试`);
  }
}

const actions: Record<MailAction, (c: AppContext, click: Click) => Promise<InteractionReply>> = {
  async raw({ env }, { ref }) {
    const { email } = await readGmailMail(env, ref);
    return { type: REPLY_UPDATE_MESSAGE, data: buildOriginalMessage(buildOriginalEmailText(email), ref) };
  },

  async sum({ env }, { ref, channelId, messageId }) {
    await enqueue(env, {
      type: "mail",
      ref,
      replace: { channel: "discord", chatId: channelId, messageId }
    });
    return { type: REPLY_UPDATE_MESSAGE, data: { components: [buildSummaryPendingButtons(ref)] } };
  },

  async del({ env, executionCtx }, { ref, channelId, messageId, webhook }) {
    await trashGmailMessage(env, ref.account, ref.id);
    executionCtx.waitUntil(
      deleteDiscordMessage(env, channelId, messageId).catch((error) => {
        logError("discord_delete_failed", error, { messageId });
        return sendInteractionFollowup(
          webhook,
          buildNotice("邮件已移入 Gmail 垃圾箱，但消息删除失败，请再点一次或手动删除").data
        );
      })
    );
    return { type: REPLY_ACKNOWLEDGE };
  }
};

function buildNotice(content: string) {
  return { type: REPLY_NEW_MESSAGE, data: { content, flags: MESSAGE_FLAG_EPHEMERAL } } as const;
}
