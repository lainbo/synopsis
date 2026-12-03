import type { Env } from "../types";

export type NotificationProvider = "telegram" | "discord";
export type SummaryProvider = "openai" | "openrouter" | "gemini";

export function getRequiredEnv(env: Env, key: keyof Env): string {
  const value = env[key];

  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required environment binding: ${String(key)}`);
  }

  return value.trim();
}

class NotificationProviderError extends Error {
  readonly reason = "notification_provider_invalid";

  constructor() {
    super("Invalid NOTIFICATION_PROVIDER");
    this.name = "NotificationProviderError";
  }
}

export function parseNotificationProvider(env: Env): NotificationProvider | undefined {
  const value = env.NOTIFICATION_PROVIDER?.trim().toLowerCase() || "telegram";

  return value === "telegram" || value === "discord" ? value : undefined;
}

export function getNotificationProvider(env: Env): NotificationProvider {
  const provider = parseNotificationProvider(env);

  if (!provider) {
    throw new NotificationProviderError();
  }

  return provider;
}

export function getSummaryProvider(env: Env): SummaryProvider {
  const value = env.SUMMARY_PROVIDER?.trim().toLowerCase();

  if (!value || value === "openai") {
    return "openai";
  }

  if (value === "gemini" || value === "openrouter") {
    return value;
  }

  throw new Error("Invalid SUMMARY_PROVIDER");
}

// 主备份写入账号 1；第 2 个起的账号只用于 Gmail 直收。
export const PRIMARY_GMAIL_ACCOUNT = "1";

type GmailAccountVar = "GMAIL_REFRESH_TOKEN" | "GMAIL_DIRECT_LABEL";

// 账号 1 使用不带编号的变量名，其他账号在变量名后加 _编号。
export function gmailAccountVar<K extends GmailAccountVar>(
  name: K,
  account: string
): K | `${K}_${string}` {
  return account === PRIMARY_GMAIL_ACCOUNT ? name : `${name}_${account}`;
}

export function getGmailUserId(env: Env, account: string): string {
  return (account === PRIMARY_GMAIL_ACCOUNT && env.GMAIL_USER_ID?.trim()) || "me";
}

export function getApiBaseUrl(value: string | undefined, defaultUrl: string): string {
  const base = (value?.trim() || defaultUrl).replace(/\/+$/, "");
  const url = new URL(base);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("API base URL must use HTTPS without credentials, query or fragment");
  }
  return base;
}

export const POSITIVE_ID_PATTERN = /^[1-9]\d*$/;

export function getTelegramChatId(env: Env): string {
  const id = getRequiredEnv(env, "TG_CHAT_ID");
  if (!POSITIVE_ID_PATTERN.test(id)) {
    throw new Error("TG_CHAT_ID must be the owner's positive private chat ID");
  }
  return id;
}

export function getDiscordUserId(env: Env): string {
  const id = getRequiredEnv(env, "DISCORD_USER_ID");
  if (!POSITIVE_ID_PATTERN.test(id)) {
    throw new Error("DISCORD_USER_ID must be the owner's positive snowflake ID");
  }
  return id;
}

export const TELEGRAM_RETRY_DELAY_MS = 5 * 60 * 1000;

const DEFAULT_NOTIFICATION_RETRY_LIMIT = 3;
const DEFAULT_MAX_PARSE_BYTES = 10485760;

export function getNotificationRetryLimit(env: Env): number {
  return parsePositiveInteger(env.NOTIFICATION_RETRY_LIMIT, DEFAULT_NOTIFICATION_RETRY_LIMIT);
}

export function getMaxParseBytes(env: Env): number {
  return parsePositiveInteger(env.MAX_PARSE_BYTES, DEFAULT_MAX_PARSE_BYTES);
}

export function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);

  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function getOpenAIExtraBody(env: Env): Record<string, unknown> {
  const raw = env.OPENAI_EXTRA_BODY?.trim();
  if (!raw) return {};
  let extra: unknown;
  try {
    extra = JSON.parse(raw);
  } catch {
    throw new Error("Invalid OPENAI_EXTRA_BODY JSON");
  }
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
    throw new Error("OPENAI_EXTRA_BODY must be a JSON object");
  }
  if (["model", "messages", "stream"].some((key) => Object.hasOwn(extra, key))) {
    throw new Error("OPENAI_EXTRA_BODY cannot override model, messages or stream");
  }
  return extra as Record<string, unknown>;
}
