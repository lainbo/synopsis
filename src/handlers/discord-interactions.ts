import type { Context } from "hono";
import {
  deleteDiscordMessageMapping,
  deleteEmailCacheRecord,
  getDiscordMessageMapping,
  getEmailCacheRecord,
  putDiscordMessageMapping,
  type DiscordMessageMapping,
  type EmailCacheRecord
} from "../services/email-cache";
import {
  getDiscordUserId,
  parseNotificationProvider,
  PRIMARY_GMAIL_ACCOUNT
} from "../services/config";
import {
  buildDiscordOriginalComponents,
  buildDiscordOriginalUpdateData,
  buildDiscordSummaryUpdateData,
  deleteDiscordMessage,
  DISCORD_CUSTOM_ID_BACK_SUMMARY,
  DISCORD_CUSTOM_ID_TRASH_GMAIL,
  DISCORD_CUSTOM_ID_VIEW_RAW,
  editDiscordInteractionOriginal,
  sendDiscordMessage,
  verifyDiscordInteractionSignature
} from "../services/discord";
import { buildOriginalEmailText } from "../services/email-readable-text";
import { trashGmailMessage } from "../services/gmail-backup";
import {
  isSummarySkipped,
  regenerateEmailSummaryText
} from "../services/notification-orchestrator";
import {
  GMAIL_TRASH_RETRY_TEXT,
  sendDiscordGmailTrashFailedAlert
} from "../services/reliability-alerts";
import type { Env } from "../types";
import { logError, logInfo } from "../utils/logging";

type AppContext = Context<{ Bindings: Env }>;

const INTERACTION_TYPE_PING = 1;
const INTERACTION_TYPE_MESSAGE_COMPONENT = 3;
const CALLBACK_TYPE_CHANNEL_MESSAGE = 4;
const CALLBACK_TYPE_DEFERRED_UPDATE_MESSAGE = 6;
const CALLBACK_TYPE_UPDATE_MESSAGE = 7;
const MESSAGE_FLAG_EPHEMERAL = 64;

const DISCORD_DELETE_PARTIAL_SUCCESS_TEXT =
  "Gmail 邮件已在垃圾箱或已不存在，但 Discord 消息删除失败，请重试或手动删除";

// waitUntil 在响应后最多运行 30 秒，留出编辑消息的时间，避免任务被中止后按钮一直禁用。
const DISCORD_SUMMARY_DEADLINE_MS = 25000;
const DISCORD_SUMMARY_TIMEOUT_TEXT = "AI 摘要失败：生成超时，请稍后重试。";

interface DiscordInteractionPayload {
  type?: unknown;
  application_id?: unknown;
  token?: unknown;
  guild_id?: unknown;
  channel_id?: unknown;
  channel?: { id?: unknown };
  user?: { id?: unknown };
  member?: { user?: { id?: unknown } };
  message?: { id?: unknown };
  data?: {
    custom_id?: unknown;
    component_type?: unknown;
  };
}

interface ParsedComponentInteraction {
  applicationId: string;
  interactionToken: string;
  action: string;
  messageId: string;
  channelId: string;
  senderId: string;
  isDm: boolean;
}

export async function discordInteractionsHandler(c: AppContext): Promise<Response> {
  if (parseNotificationProvider(c.env) !== "discord") {
    return c.notFound();
  }

  const publicKey = c.env.DISCORD_PUBLIC_KEY?.trim();

  if (!publicKey) {
    return c.notFound();
  }

  const signature = c.req.header("X-Signature-Ed25519") ?? "";
  const timestamp = c.req.header("X-Signature-Timestamp") ?? "";
  const rawBody = await c.req.text();

  if (!(await verifyDiscordInteractionSignature(publicKey, signature, timestamp, rawBody))) {
    return new Response("Invalid request signature", { status: 401 });
  }

  let interaction: DiscordInteractionPayload;
  try {
    interaction = JSON.parse(rawBody) as DiscordInteractionPayload;
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  if (interaction?.type === INTERACTION_TYPE_PING) {
    return c.json({ type: INTERACTION_TYPE_PING });
  }

  if (interaction?.type !== INTERACTION_TYPE_MESSAGE_COMPONENT) {
    logInfo("discord_interaction_ignored", { reason: "unsupported_interaction_type" });
    return respondEphemeral(c, "操作不可用或已过期");
  }

  const parsed = parseComponentInteraction(interaction);
  if (!parsed) {
    logInfo("discord_interaction_ignored", { reason: "unparseable_interaction" });
    return respondEphemeral(c, "操作不可用或已过期");
  }

  if (
    parsed.action !== DISCORD_CUSTOM_ID_VIEW_RAW &&
    parsed.action !== DISCORD_CUSTOM_ID_BACK_SUMMARY &&
    parsed.action !== DISCORD_CUSTOM_ID_TRASH_GMAIL
  ) {
    return respondEphemeral(c, "操作不可用或已过期");
  }

  let expectedUserId: string;
  try {
    expectedUserId = getDiscordUserId(c.env);
  } catch {
    return respondEphemeral(c, "操作不可用或已过期");
  }

  if (!parsed.isDm || parsed.senderId !== expectedUserId) {
    logInfo("discord_interaction_rejected", {
      reason: "private_owner_required",
      messageId: parsed.messageId
    });
    return respondEphemeral(c, "操作不可用或已过期");
  }

  logInfo("discord_interaction_received", {
    action: parsed.action,
    messageId: parsed.messageId
  });

  const mapping = await getDiscordMessageMapping(c.env.MAIL_KV, parsed.messageId);
  if (
    !mapping ||
    mapping.userId !== expectedUserId ||
    mapping.channelId !== parsed.channelId
  ) {
    logInfo("discord_interaction_rejected", {
      reason: "mapping_missing_or_mismatch",
      messageId: parsed.messageId
    });
    return respondEphemeral(c, "操作不可用或已过期");
  }

  if (parsed.action === DISCORD_CUSTOM_ID_TRASH_GMAIL) {
    if (!mapping.gmailMessageId) {
      return respondEphemeral(c, "未找到可移入垃圾箱的 Gmail 备份");
    }

    // Discord 要求 3 秒内响应交互，先应答 DEFERRED_UPDATE_MESSAGE，再在后台删除消息并移入垃圾箱。
    c.executionCtx.waitUntil(
      deleteDiscordAndTrashGmail(c.env, mapping, mapping.gmailMessageId)
    );
    return c.json({ type: CALLBACK_TYPE_DEFERRED_UPDATE_MESSAGE });
  }

  const record = await getEmailCacheRecord(c.env.MAIL_KV, mapping.emailId);
  if (!record) {
    return respondEphemeral(c, "邮件缓存已过期或已删除");
  }

  if (parsed.action === DISCORD_CUSTOM_ID_VIEW_RAW) {
    logInfo("discord_interaction_done", {
      action: parsed.action,
      messageId: parsed.messageId
    });
    return c.json({
      type: CALLBACK_TYPE_UPDATE_MESSAGE,
      data: buildDiscordOriginalUpdateData(buildOriginalEmailText(record), {
        showDeleteWithGmail: Boolean(mapping.gmailMessageId)
      })
    });
  }

  if (isSummarySkipped(record.summary)) {
    logInfo("discord_interaction_done", {
      action: parsed.action,
      messageId: parsed.messageId
    });
    return c.json({
      type: CALLBACK_TYPE_UPDATE_MESSAGE,
      data: buildDiscordSummaryUpdateData(record.summaryText, {
        showDeleteWithGmail: Boolean(mapping.gmailMessageId)
      })
    });
  }

  c.executionCtx.waitUntil(
    regenerateDiscordSummaryInBackground(c.env, {
      parsed,
      mapping,
      record
    })
  );
  // Discord 收到应答就结束按钮自带的加载效果，而应答限时 3 秒，所以改用禁用的按钮表示摘要仍在生成。
  return c.json({
    type: CALLBACK_TYPE_UPDATE_MESSAGE,
    data: {
      components: buildDiscordOriginalComponents({
        showDeleteWithGmail: Boolean(mapping.gmailMessageId),
        summaryPending: true
      })
    }
  });
}

function parseComponentInteraction(
  interaction: DiscordInteractionPayload
): ParsedComponentInteraction | null {
  const applicationId =
    typeof interaction.application_id === "string" ? interaction.application_id : "";
  const interactionToken =
    typeof interaction.token === "string" ? interaction.token : "";
  const action =
    typeof interaction.data?.custom_id === "string" ? interaction.data.custom_id : "";
  const messageId =
    typeof interaction.message?.id === "string" ? interaction.message.id : "";
  const channelId =
    typeof interaction.channel_id === "string"
      ? interaction.channel_id
      : typeof interaction.channel?.id === "string"
        ? interaction.channel.id
        : "";
  const senderId =
    typeof interaction.user?.id === "string"
      ? interaction.user.id
      : typeof interaction.member?.user?.id === "string"
        ? interaction.member.user.id
        : "";

  if (!applicationId || !interactionToken || !messageId || !channelId) {
    return null;
  }

  return {
    applicationId,
    interactionToken,
    action,
    messageId,
    channelId,
    senderId,
    isDm: interaction.guild_id === undefined || interaction.guild_id === null
  };
}

function respondEphemeral(c: AppContext, content: string): Response {
  return c.json({
    type: CALLBACK_TYPE_CHANNEL_MESSAGE,
    data: {
      content,
      flags: MESSAGE_FLAG_EPHEMERAL,
      allowed_mentions: { parse: [] }
    }
  });
}

async function regenerateDiscordSummaryInBackground(
  env: Env,
  input: {
    parsed: ParsedComponentInteraction;
    mapping: DiscordMessageMapping;
    record: EmailCacheRecord;
  }
): Promise<void> {
  const { applicationId, interactionToken, action, messageId } = input.parsed;
  const buttonOptions = { showDeleteWithGmail: Boolean(input.mapping.gmailMessageId) };

  try {
    const text = await regenerateSummaryBeforeDeadline(env, input.record);
    await editDiscordInteractionOriginal(
      applicationId,
      interactionToken,
      buildDiscordSummaryUpdateData(text, buttonOptions)
    );
    logInfo("discord_interaction_done", { action, messageId });
  } catch (error) {
    logError("discord_interaction_edit_failed", error, { messageId });
    await editDiscordInteractionOriginal(
      applicationId,
      interactionToken,
      buildDiscordOriginalUpdateData(buildOriginalEmailText(input.record), buttonOptions)
    ).catch((restoreError) => {
      logError("discord_interaction_restore_failed", restoreError, { messageId });
    });
  }
}

async function regenerateSummaryBeforeDeadline(
  env: Env,
  record: EmailCacheRecord
): Promise<string> {
  let timer: number | null = null;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(DISCORD_SUMMARY_TIMEOUT_TEXT), DISCORD_SUMMARY_DEADLINE_MS);
  });

  return Promise.race([regenerateEmailSummaryText(env, record), deadline]).finally(() =>
    clearTimeout(timer)
  );
}

async function deleteDiscordAndTrashGmail(
  env: Env,
  mapping: DiscordMessageMapping,
  gmailMessageId: string
): Promise<void> {
  const discordDeleted = await tryDeleteDiscordMessage(env, mapping);

  if (discordDeleted) {
    await deleteDiscordMessageMapping(env.MAIL_KV, mapping.messageId).catch((error) => {
      logError("discord_delete_cleanup_failed", error, {
        messageId: mapping.messageId
      });
    });

    try {
      await trashMappedGmail(env, mapping, gmailMessageId);
    } catch (error) {
      await sendDiscordTrashRetryNotice(env, mapping, error);
      return;
    }

    await deleteEmailCacheRecord(env.MAIL_KV, mapping.emailId).catch((error) => {
      logError("discord_delete_cleanup_failed", error, {
        messageId: mapping.messageId
      });
    });
    return;
  }

  // 消息删不掉时按钮仍在，当场处理 Gmail，并另发私信告知结果，保留映射供重试。
  const notice = await trashMappedGmail(env, mapping, gmailMessageId).then(
    () => DISCORD_DELETE_PARTIAL_SUCCESS_TEXT,
    () => GMAIL_TRASH_RETRY_TEXT
  );

  await sendDiscordMessage(env, notice).catch((error) => {
    logError("discord_delete_notice_failed", error, {
      messageId: mapping.messageId
    });
  });
}

async function tryDeleteDiscordMessage(
  env: Env,
  mapping: DiscordMessageMapping
): Promise<boolean> {
  try {
    await deleteDiscordMessage(env, {
      channelId: mapping.channelId,
      messageId: mapping.messageId
    });
    return true;
  } catch (error) {
    logError("discord_delete_failed", error, {
      messageId: mapping.messageId
    });
    return false;
  }
}

async function trashMappedGmail(
  env: Env,
  mapping: DiscordMessageMapping,
  gmailMessageId: string
): Promise<void> {
  const gmailAccount = mapping.gmailAccount ?? PRIMARY_GMAIL_ACCOUNT;

  try {
    await trashGmailMessage(env, gmailAccount, gmailMessageId);
  } catch (error) {
    logError("gmail_trash_failed", error, {
      discord_message_id: mapping.messageId,
      gmail_account: gmailAccount,
      gmail_message_id: gmailMessageId
    });
    throw error;
  }
}

async function sendDiscordTrashRetryNotice(
  env: Env,
  mapping: DiscordMessageMapping,
  trashError: unknown
): Promise<void> {
  const record = await getEmailCacheRecord(env.MAIL_KV, mapping.emailId);
  const alert = await sendDiscordGmailTrashFailedAlert(env, record?.metadata, trashError);

  if (!alert.ok) {
    logError("gmail_trash_alert_failed", alert.reason, {
      discord_message_id: mapping.messageId
    });
    return;
  }

  await putDiscordMessageMapping(env.MAIL_KV, alert.messageId, {
    ...mapping,
    channelId: alert.channelId,
    messageId: alert.messageId,
    createdAt: new Date().toISOString()
  }).catch((error) => {
    logError("gmail_trash_alert_mapping_failed", error, {
      discord_message_id: alert.messageId
    });
  });
}
