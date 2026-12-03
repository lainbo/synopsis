import { generateEmailSummary, type SummaryResult } from "./email-summary";
import type { ParsedEmailForProcessing } from "./mime-parser";
import {
  mergeProcessingState,
  type ProcessingState
} from "./processing-state";
import {
  getDiscordUserId,
  getNotificationProvider,
  getNotificationRetryLimit,
  getRequiredEnv,
  getTelegramChatId,
  parseNotificationProvider,
  TELEGRAM_RETRY_DELAY_MS,
  type NotificationProvider
} from "./config";
import {
  getOrCreateEmailCacheEntry,
  putDiscordMessageMapping,
  putEmailCacheRecord,
  putMessageMapping,
  type CreateEmailCacheEntryResult,
  type EmailCacheRecord
} from "./email-cache";
import { buildSummaryInputText } from "./email-readable-text";
import {
  buildDiscordSummaryComponents,
  sendDiscordMessage
} from "./discord";
import {
  buildSummaryKeyboard,
  sendTelegramMessage
} from "./telegram";
import { sendAiSummaryFallbackModelAlert } from "./reliability-alerts";
import {
  formatSummaryExceptionForTelegram,
  formatSummaryFailureForTelegram,
  withPrivacyRouteNotice
} from "./summary-error-text";
import type { Env } from "../types";
import { logError, logInfo } from "../utils/logging";

export function resolveStateEmailId(state: ProcessingState): string | undefined {
  return state.email_id ?? state.telegram_email_id;
}

// 为当前所选通知渠道初始化 *_done=false，让实例在通知完成前被回收时 Cron 补偿仍能接手；
// next_retry_at 留出一个重试周期，避免与本次 waitUntil 内的即时通知竞争。
export function buildNotificationPendingPatch(
  env: Env,
  state: ProcessingState
): ProcessingState {
  const provider = getSafeNotificationProvider(env);
  const emailId = resolveStateEmailId(state) ?? crypto.randomUUID();
  const nextRetryAt = new Date(Date.now() + TELEGRAM_RETRY_DELAY_MS).toISOString();

  if (provider === "discord") {
    if (state.discord_done === true) {
      return {};
    }
    return {
      discord_done: false,
      email_id: emailId,
      discord_next_retry_at: nextRetryAt
    };
  }

  if (state.telegram_done === true) {
    return {};
  }

  return {
    telegram_done: false,
    telegram_email_id: emailId,
    telegram_next_retry_at: nextRetryAt
  };
}

export async function startEmailNotification({
  env,
  ctx,
  processingId,
  parsed,
  state
}: {
  env: Env;
  ctx: Pick<ExecutionContext, "waitUntil">;
  processingId: string;
  parsed: ParsedEmailForProcessing;
  state: ProcessingState;
}): Promise<void> {
  const provider = getSafeNotificationProvider(env);
  if (isProviderDone(provider, state)) {
    return;
  }

  const emailId = resolveStateEmailId(state);
  let cache: CreateEmailCacheEntryResult | undefined;
  if (emailId) {
    try {
      cache = await getOrCreateEmailCacheEntry(env.MAIL_KV, {
        emailId,
        parsed,
        summaryText: ""
      });
    } catch (error) {
      logError("email_cache_prepare_failed", error, { processingId });
    }
  }

  ctx.waitUntil(
    notifyEmailSummary({
      env,
      processingId,
      parsed,
      state,
      cache
    }).catch((error) => {
      logError("email_notification_failed", error, { processingId });
    })
  );
}

export interface NotifyEmailSummaryParams {
  env: Env;
  processingId: string;
  parsed: ParsedEmailForProcessing;
  state: ProcessingState;
  cache?: CreateEmailCacheEntryResult;
  retryLimit?: number;
}

export async function notifyEmailSummary({
  env,
  processingId,
  parsed,
  state,
  cache,
  retryLimit = getNotificationRetryLimit(env)
}: NotifyEmailSummaryParams): Promise<void> {
  if (state.backup_done !== true) {
    return;
  }

  const provider = getSafeNotificationProvider(env);
  if (isProviderDone(provider, state)) {
    return;
  }

  if (provider === "discord") {
    await notifyDiscordSummary({ env, processingId, parsed, state, cache, retryLimit });
    return;
  }

  await notifyTelegramSummary({ env, processingId, parsed, state, cache, retryLimit });
}

async function notifyTelegramSummary({
  env,
  processingId,
  parsed,
  state,
  cache,
  retryLimit
}: Required<Pick<NotifyEmailSummaryParams, "env" | "processingId" | "parsed" | "state" | "retryLimit">> &
  Pick<NotifyEmailSummaryParams, "cache">): Promise<void> {
  const attemptedAt = new Date();
  const attempt = (state.telegram_attempts ?? 0) + 1;
  const emailId = resolveStateEmailId(state);
  const gmailMessageId = state.backup_provider === "gmail" ? state.gmail_message_id : undefined;
  let messageId = state.telegram_message_id;
  let stage: NonNullable<ProcessingState["telegram_stage"]> = "email_cache_failed";
  let summary: SummaryResult | undefined;
  let summaryPatch: ProcessingState = {};
  let variant = state.telegram_variant;
  const backupPatch = buildBackupCarryPatch(state);

  try {
    // NOTIFICATION_PROVIDER 无效时在这里失败，记录为 notification_provider_invalid。
    getNotificationProvider(env);

    if (!emailId) {
      throw new Error("Notification cache ID is missing");
    }

    // 已取得消息编号后只修复映射和状态，不能再次发送消息。
    if (messageId === undefined) {
      const prepared = await prepareSummaryAndCache({ env, emailId, parsed, state, cache });
      summary = prepared.summary;
      summaryPatch = prepared.summaryPatch;
      variant = prepared.variant ?? variant;

      stage = "send_message_failed";
      const telegram = await sendTelegramMessage(env, prepared.formattedText, {
        replyMarkup: buildSummaryKeyboard({
          showDeleteWithGmail: Boolean(gmailMessageId)
        })
      });
      messageId = telegram.messageId;
    }

    stage = "message_sent_mapping_failed";
    await putMessageMapping(env.MAIL_KV, messageId, {
      emailId,
      chatId: getTelegramChatId(env),
      messageId,
      gmailMessageId,
      gmailAccount: state.gmail_account,
      createdAt: attemptedAt.toISOString()
    });
    stage = "message_sent_state_failed";
    await mergeProcessingState(env.MAIL_KV, processingId, {
      ...backupPatch,
      ...summaryPatch,
      telegram_done: true,
      telegram_done_at: new Date().toISOString(),
      telegram_error: undefined,
      telegram_email_id: emailId,
      telegram_message_id: messageId,
      telegram_variant: variant,
      telegram_stage: "done",
      telegram_attempts: attempt,
      telegram_last_attempt_at: attemptedAt.toISOString(),
      telegram_next_retry_at: undefined
    });
  } catch (error) {
    await mergeProcessingState(env.MAIL_KV, processingId, {
      ...backupPatch,
      ...summaryPatch,
      telegram_done: false,
      telegram_stage: stage,
      telegram_error: getReason(error, stage),
      telegram_email_id: emailId,
      telegram_message_id: messageId,
      telegram_variant: variant,
      telegram_attempts: attempt,
      telegram_last_attempt_at: attemptedAt.toISOString(),
      telegram_next_retry_at: attempt < retryLimit
        ? new Date(Date.now() + TELEGRAM_RETRY_DELAY_MS).toISOString()
        : undefined
    });
    return;
  }

  if (summary) {
    await maybeSendFallbackModelAlert(env, summary);
  }
  logInfo("telegram_notification_done", {
    processingId,
    telegram_message_id: messageId
  });
}

async function notifyDiscordSummary({
  env,
  processingId,
  parsed,
  state,
  cache,
  retryLimit
}: Required<Pick<NotifyEmailSummaryParams, "env" | "processingId" | "parsed" | "state" | "retryLimit">> &
  Pick<NotifyEmailSummaryParams, "cache">): Promise<void> {
  const attemptedAt = new Date();
  const attempt = (state.discord_attempts ?? 0) + 1;
  const emailId = resolveStateEmailId(state);
  const gmailMessageId = state.backup_provider === "gmail" ? state.gmail_message_id : undefined;
  let messageId = state.discord_message_id;
  let channelId = state.discord_channel_id;
  let stage: NonNullable<ProcessingState["discord_stage"]> = "email_cache_failed";
  let summary: SummaryResult | undefined;
  let summaryPatch: ProcessingState = {};
  let variant = state.discord_variant;
  const backupPatch = buildBackupCarryPatch(state);

  try {
    if (!emailId) {
      throw new Error("Notification cache ID is missing");
    }

    // 已取得消息编号与私信频道编号后只修复映射和状态，不能再次发送消息。
    if (messageId === undefined || !channelId) {
      const prepared = await prepareSummaryAndCache({ env, emailId, parsed, state, cache });
      summary = prepared.summary;
      summaryPatch = prepared.summaryPatch;
      variant = prepared.variant ?? variant;

      stage = "send_message_failed";
      const discord = await sendDiscordMessage(env, prepared.formattedText, {
        components: buildDiscordSummaryComponents({
          showDeleteWithGmail: Boolean(gmailMessageId)
        })
      });
      messageId = discord.messageId;
      channelId = discord.channelId;
    }

    stage = "message_sent_mapping_failed";
    await putDiscordMessageMapping(env.MAIL_KV, messageId, {
      emailId,
      channelId,
      userId: getDiscordUserId(env),
      messageId,
      gmailMessageId,
      gmailAccount: state.gmail_account,
      createdAt: attemptedAt.toISOString()
    });
    stage = "message_sent_state_failed";
    await mergeProcessingState(env.MAIL_KV, processingId, {
      ...backupPatch,
      ...summaryPatch,
      discord_done: true,
      discord_done_at: new Date().toISOString(),
      discord_error: undefined,
      email_id: emailId,
      discord_message_id: messageId,
      discord_channel_id: channelId,
      discord_variant: variant,
      discord_stage: "done",
      discord_attempts: attempt,
      discord_last_attempt_at: attemptedAt.toISOString(),
      discord_next_retry_at: undefined
    });
  } catch (error) {
    await mergeProcessingState(env.MAIL_KV, processingId, {
      ...backupPatch,
      ...summaryPatch,
      discord_done: false,
      discord_stage: stage,
      discord_error: getReason(error, stage),
      email_id: emailId,
      discord_message_id: messageId,
      discord_channel_id: channelId,
      discord_variant: variant,
      discord_attempts: attempt,
      discord_last_attempt_at: attemptedAt.toISOString(),
      discord_next_retry_at: attempt < retryLimit
        ? new Date(Date.now() + TELEGRAM_RETRY_DELAY_MS).toISOString()
        : undefined
    });
    return;
  }

  if (summary) {
    await maybeSendFallbackModelAlert(env, summary);
  }
  logInfo("discord_notification_done", {
    processingId,
    discord_message_id: messageId
  });
}

async function prepareSummaryAndCache(params: {
  env: Env;
  emailId: string;
  parsed: ParsedEmailForProcessing;
  state: ProcessingState;
  cache?: CreateEmailCacheEntryResult;
}): Promise<{
  summary?: SummaryResult;
  summaryPatch: ProcessingState;
  variant?: "summary" | "summary_placeholder";
  formattedText: string;
}> {
  const { env, emailId, parsed, state, cache } = params;
  const entry = cache ?? await getOrCreateEmailCacheEntry(env.MAIL_KV, {
    emailId,
    parsed,
    summaryText: ""
  });
  let summary = entry.record.summary;
  let text = entry.record.summaryText;

  if (!text) {
    summary ??= await generateNotificationSummary(env, parsed, entry.record.text);
    text = buildNotificationText(summary);
  }

  let summaryPatch: ProcessingState = {};
  let variant: "summary" | "summary_placeholder" | undefined;
  if (summary) {
    summaryPatch = buildSummaryStatePatch(summary);
    variant = summary.ok ? "summary" : "summary_placeholder";
  }

  if (!entry.record.summaryText) {
    await putEmailCacheRecord(env.MAIL_KV, emailId, {
      ...entry.record,
      summaryText: text,
      summary
    });
  }

  return {
    summary,
    summaryPatch,
    variant,
    formattedText: withPrivacyRouteNotice(
      text,
      summary?.privacyDowngraded ?? state.summary_privacy_downgraded ?? false
    )
  };
}

function buildBackupCarryPatch(state: ProcessingState): ProcessingState {
  return {
    backup_done: state.backup_done,
    backup_provider: state.backup_provider,
    backup_done_at: state.backup_done_at,
    gmail_message_id: state.gmail_message_id,
    gmail_account: state.gmail_account,
    fallback_message_id: state.fallback_message_id,
    backup_error: state.backup_error,
    backup_error_chain: state.backup_error_chain
  };
}

// 配置无效时走 Telegram 分支，由发送前的校验记录 notification_provider_invalid。
export function getSafeNotificationProvider(env: Env): NotificationProvider {
  return parseNotificationProvider(env) ?? "telegram";
}

function isProviderDone(provider: NotificationProvider, state: ProcessingState): boolean {
  return provider === "discord" ? state.discord_done === true : state.telegram_done === true;
}

export async function regenerateEmailSummaryText(
  env: Env,
  record: EmailCacheRecord
): Promise<string> {
  // 超大或解析失败的邮件没有缓存正文，重新请求 AI 得不到有效摘要，沿用首次通知的说明。
  if (isSummarySkipped(record.summary)) {
    return record.summaryText;
  }

  let summary;

  try {
    summary = await generateEmailSummary(env, {
      to: record.metadata.to.join(", "),
      text: buildSummaryInputText({
        parse_done: true,
        from: record.metadata.from,
        to: record.metadata.to,
        subject: record.metadata.subject,
        text: record.text,
        html: "",
        date: record.metadata.date,
        messageId: record.metadata.messageId,
        headers: []
      })
    });
  } catch (error) {
    return `${formatSummaryExceptionForTelegram(error)}，请稍后重试。`;
  }

  if (summary.ok) {
    return withPrivacyRouteNotice(summary.summary, summary.privacyDowngraded);
  }

  return withPrivacyRouteNotice(`${formatSummaryFailureForTelegram(summary.reason, {
    detail: summary.detail,
    privacyDowngraded: summary.privacyDowngraded
  })}，请稍后重试。`, summary.privacyDowngraded);
}

const SKIPPED_SUMMARY_REASONS = new Set(["summary_skipped_large_email", "summary_parse_failed"]);

export function isSummarySkipped(summary: SummaryResult | undefined): boolean {
  return summary?.ok === false && SKIPPED_SUMMARY_REASONS.has(summary.reason);
}

async function generateNotificationSummary(
  env: Env,
  parsed: ParsedEmailForProcessing,
  text: string
): Promise<SummaryResult> {
  if (parsed.parse_skipped_reason === "skipped_large_email") {
    return skippedSummary("summary_skipped_large_email");
  }

  if (!parsed.parse_done) {
    return skippedSummary("summary_parse_failed");
  }

  return generateEmailSummary(env, {
    to: parsed.to.join(", "),
    text: buildSummaryInputText({ ...parsed, text, html: "" })
  });
}

function skippedSummary(reason: string): SummaryResult {
  return { ok: false, reason, privacyDowngraded: false, fallbackModelUsed: false };
}

async function maybeSendFallbackModelAlert(
  env: Env,
  summary: SummaryResult
): Promise<void> {
  if (!summary.ok || summary.fallbackModelUsed !== true) {
    return;
  }

  const alert = await sendAiSummaryFallbackModelAlert(env, {
    primaryModel: getRequiredEnv(env, "OPENROUTER_MODEL"),
    fallbackModel: summary.model,
    reason: summary.primaryFailureReason
  });

  if (!alert.ok) {
    logError("ai_summary_fallback_model_alert_failed", alert.reason);
  }
}

function buildSummaryStatePatch(
  result: SummaryResult
): ProcessingState {
  if (result.ok) {
    return {
      summary_done: true,
      summary_done_at: new Date().toISOString(),
      summary_error: undefined,
      summary_error_detail: undefined,
      summary_privacy_downgraded: result.privacyDowngraded,
      summary_fallback_model_used: result.fallbackModelUsed,
      summary_model: result.model
    };
  }

  return {
    summary_done: false,
    summary_error: result.reason,
    summary_error_detail: result.detail,
    summary_privacy_downgraded: result.privacyDowngraded,
    summary_fallback_model_used: result.fallbackModelUsed,
    summary_model: result.model
  };
}

function buildNotificationText(summary: SummaryResult): string {
  return withPrivacyRouteNotice(
    summary.ok ? summary.summary : `${formatSummaryFailureForTelegram(summary.reason, {
      detail: summary.detail,
      privacyDowngraded: summary.privacyDowngraded
    })}，原件已完成备份，完整内容请查看邮箱。`,
    summary.privacyDowngraded
  );
}

function getReason(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "reason" in error) {
    const reason = (error as { reason?: unknown }).reason;

    if (typeof reason === "string" && reason.trim()) {
      return reason.trim();
    }
  }

  return fallback;
}
