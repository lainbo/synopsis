import { getDiscordUserId, getRequiredEnv, POSITIVE_ID_PATTERN } from "./config";
import { MESSAGE_TRUNCATION_NOTICE, PRIVACY_ROUTE_NOTICE } from "./summary-error-text";
import { VERIFICATION_CODE_LINE_PATTERN } from "./summary-prompt";
import type { Env } from "../types";
import { truncateAtGraphemeBoundary } from "../utils/text-limit";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_CONTENT_LIMIT = 2000;
const DISCORD_EMBED_DESCRIPTION_LIMIT = 4096;
const DISCORD_TIMEOUT_MS = 10000;
const URL_SPLIT_PATTERN = /(https?:\/\/[^\s<>()]+)/g;
const DISCORD_CANNOT_DM_USER_CODE = 50007;

const cachedDmChannels = new Map<string, string>();
const cachedPublicKeys = new Map<string, CryptoKey>();

export const DISCORD_CUSTOM_ID_VIEW_RAW = "view_raw";
export const DISCORD_CUSTOM_ID_BACK_SUMMARY = "back_summary";
export const DISCORD_CUSTOM_ID_TRASH_GMAIL = "trash_gmail";

export class DiscordError extends Error {
  readonly reason: string;
  readonly status?: number;

  constructor(reason: string, status?: number) {
    super("Discord request failed");
    this.name = "DiscordError";
    this.reason = reason;
    this.status = status;
  }
}

export interface DiscordButtonComponent {
  type: 2;
  style: 2 | 4;
  label: string;
  custom_id: string;
  disabled?: boolean;
}

export interface DiscordActionRow {
  type: 1;
  components: DiscordButtonComponent[];
}

export interface DiscordMessageOptions {
  components?: DiscordActionRow[];
  timeoutMs?: number;
}

export interface DiscordMessageUpdatePayload {
  content: string;
  embeds: Array<{ description: string }>;
  allowed_mentions: { parse: never[] };
  components: DiscordActionRow[];
}

export async function sendDiscordMessage(
  env: Env,
  text: string,
  options: DiscordMessageOptions = {}
): Promise<{ messageId: string; channelId: string }> {
  const { token, userId } = readDiscordBotCredentials(env);
  const cacheKey = buildDmCacheKey(token, userId);
  const channelId = await resolveDiscordDmChannelId(token, userId, cacheKey, options.timeoutMs);
  const body: Record<string, unknown> = {
    content: renderDiscordContent(text),
    allowed_mentions: { parse: [] }
  };

  if (options.components) {
    body.components = options.components;
  }

  let result: unknown;
  try {
    result = await requestDiscord({
      method: "POST",
      path: `/channels/${encodeURIComponent(channelId)}/messages`,
      token,
      body,
      timeoutMs: options.timeoutMs,
      readJson: true
    });
  } catch (error) {
    if (error instanceof DiscordError && error.status === 404) {
      cachedDmChannels.delete(cacheKey);
    }
    throw error;
  }

  const messageId = extractSnowflakeField(result, "id", "discord_missing_message_id");
  return { messageId, channelId };
}

export async function deleteDiscordMessage(
  env: Env,
  params: { channelId: string; messageId: string },
  timeoutMs = DISCORD_TIMEOUT_MS
): Promise<void> {
  const { token } = readDiscordBotCredentials(env);
  if (!POSITIVE_ID_PATTERN.test(params.channelId) || !POSITIVE_ID_PATTERN.test(params.messageId)) {
    throw new DiscordError("discord_invalid_target");
  }

  try {
    await requestDiscord({
      method: "DELETE",
      path: `/channels/${encodeURIComponent(params.channelId)}/messages/${encodeURIComponent(params.messageId)}`,
      token,
      timeoutMs
    });
  } catch (error) {
    if (!(error instanceof DiscordError && error.status === 404)) {
      throw error;
    }
  }
}

export async function editDiscordInteractionOriginal(
  applicationId: string,
  interactionToken: string,
  payload: DiscordMessageUpdatePayload,
  timeoutMs = DISCORD_TIMEOUT_MS
): Promise<void> {
  if (!POSITIVE_ID_PATTERN.test(applicationId) || !interactionToken.trim()) {
    throw new DiscordError("discord_invalid_interaction_token");
  }

  await requestDiscord({
    method: "PATCH",
    path: `/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
    body: payload,
    timeoutMs
  });
}

export function buildDiscordSummaryComponents(
  options: { showDeleteWithGmail?: boolean } = {}
): DiscordActionRow[] {
  const buttons: DiscordButtonComponent[] = [
    { type: 2, style: 2, label: "原文", custom_id: DISCORD_CUSTOM_ID_VIEW_RAW }
  ];

  if (options.showDeleteWithGmail) {
    buttons.push({
      type: 2,
      style: 4,
      label: "🗑 删邮件+消息",
      custom_id: DISCORD_CUSTOM_ID_TRASH_GMAIL
    });
  }

  return [{ type: 1, components: buttons }];
}

export function buildDiscordOriginalComponents(
  options: { showDeleteWithGmail?: boolean; summaryPending?: boolean } = {}
): DiscordActionRow[] {
  const buttons: DiscordButtonComponent[] = [
    {
      type: 2,
      style: 2,
      label: options.summaryPending ? "⏳ 摘要生成中…" : "返回摘要",
      custom_id: DISCORD_CUSTOM_ID_BACK_SUMMARY,
      disabled: options.summaryPending
    }
  ];

  if (options.showDeleteWithGmail) {
    buttons.push({
      type: 2,
      style: 4,
      label: "🗑 删邮件+消息",
      custom_id: DISCORD_CUSTOM_ID_TRASH_GMAIL
    });
  }

  return [{ type: 1, components: buttons }];
}

export function buildDiscordTrashRetryComponents(): DiscordActionRow[] {
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 4, label: "🗑 重试删除", custom_id: DISCORD_CUSTOM_ID_TRASH_GMAIL }
      ]
    }
  ];
}

export function buildDiscordSummaryUpdateData(
  text: string,
  options: { showDeleteWithGmail?: boolean } = {}
): DiscordMessageUpdatePayload {
  return {
    content: renderDiscordContent(text),
    embeds: [],
    allowed_mentions: { parse: [] },
    components: buildDiscordSummaryComponents(options)
  };
}

export function buildDiscordOriginalUpdateData(
  text: string,
  options: { showDeleteWithGmail?: boolean } = {}
): DiscordMessageUpdatePayload {
  return {
    content: "",
    embeds: [{ description: renderDiscordEmbedDescription(text) }],
    allowed_mentions: { parse: [] },
    components: buildDiscordOriginalComponents(options)
  };
}

export function renderDiscordContent(text: string): string {
  return renderDiscordMarkdown(text, DISCORD_CONTENT_LIMIT);
}

export function renderDiscordEmbedDescription(text: string): string {
  return renderDiscordMarkdown(text, DISCORD_EMBED_DESCRIPTION_LIMIT);
}

export async function verifyDiscordInteractionSignature(
  publicKeyHex: string,
  signatureHex: string,
  timestamp: string,
  rawBody: string
): Promise<boolean> {
  if (
    !/^[0-9a-fA-F]{64}$/.test(publicKeyHex) ||
    !/^[0-9a-fA-F]{128}$/.test(signatureHex) ||
    !timestamp
  ) {
    return false;
  }

  try {
    const normalizedKey = publicKeyHex.toLowerCase();
    let cryptoKey = cachedPublicKeys.get(normalizedKey);
    if (!cryptoKey) {
      cryptoKey = await crypto.subtle.importKey(
        "raw",
        hexToBytes(normalizedKey),
        { name: "Ed25519" },
        false,
        ["verify"]
      );
      cachedPublicKeys.set(normalizedKey, cryptoKey);
    }

    const message = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      cryptoKey,
      hexToBytes(signatureHex),
      message
    );
  } catch {
    return false;
  }
}

async function resolveDiscordDmChannelId(
  token: string,
  userId: string,
  cacheKey: string,
  timeoutMs = DISCORD_TIMEOUT_MS
): Promise<string> {
  const cached = cachedDmChannels.get(cacheKey);
  if (cached) {
    return cached;
  }

  const result = await requestDiscord({
    method: "POST",
    path: "/users/@me/channels",
    token,
    body: { recipient_id: userId },
    timeoutMs,
    readJson: true
  });

  const channelId = extractSnowflakeField(result, "id", "discord_missing_channel_id");
  cachedDmChannels.set(cacheKey, channelId);
  return channelId;
}

function readDiscordBotCredentials(env: Env): { token: string; userId: string } {
  try {
    return {
      token: getRequiredEnv(env, "DISCORD_BOT_TOKEN"),
      userId: getDiscordUserId(env)
    };
  } catch {
    throw new DiscordError("discord_config_invalid");
  }
}

function buildDmCacheKey(token: string, userId: string): string {
  const appPrefix = token.split(".")[0] ?? "bot";
  return `${appPrefix}:${userId}`;
}

function renderDiscordMarkdown(text: string, maxLength: number): string {
  const normalized = text.replaceAll("\r\n", "\n");
  const hasPrivacyNotice = normalized.endsWith(PRIVACY_ROUTE_NOTICE);
  const rawBody = hasPrivacyNotice
    ? normalized.slice(0, -PRIVACY_ROUTE_NOTICE.length).trimEnd()
    : normalized;

  const escapedBody = rawBody.split("\n").map(renderDiscordLine).join("\n");
  const escapedPrivacy = PRIVACY_ROUTE_NOTICE.split("\n").map(renderDiscordLine).join("\n");
  const full = hasPrivacyNotice
    ? escapedBody
      ? `${escapedBody}\n\n${escapedPrivacy}`
      : escapedPrivacy
    : escapedBody;

  if (full.length <= maxLength) {
    return full;
  }

  const suffix = `\n\n${MESSAGE_TRUNCATION_NOTICE}${hasPrivacyNotice ? `\n\n${escapedPrivacy}` : ""}`;
  // Discord 按转义后的实际字符数校验长度，裁剪后去掉末尾悬空的单个转义反斜杠。
  const truncated = stripDanglingEscape(
    truncateAtGraphemeBoundary(escapedBody, maxLength - suffix.length).trimEnd()
  );
  return truncated + suffix;
}

function renderDiscordLine(line: string): string {
  const codeMatch = VERIFICATION_CODE_LINE_PATTERN.exec(line);
  if (codeMatch) {
    return `验证码: \`${codeMatch[1]!}\``;
  }

  const escaped = line
    .split(URL_SPLIT_PATTERN)
    .map((part, index) => (index % 2 === 1 ? `<${part}>` : escapeDiscordText(part)))
    .join("");

  return escaped
    .replace(/^(\s*)(#{1,3}|-#|>{1,3}|[-+])(?=\s)/, "$1\\$2")
    .replace(/^(\s*\d+)\.(?=\s)/, "$1\\.");
}

function escapeDiscordText(text: string): string {
  return text.replace(/[\\*_~`|<[]/g, "\\$&");
}

function stripDanglingEscape(text: string): string {
  let trailingBackslashes = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) {
    trailingBackslashes++;
  }
  return trailingBackslashes % 2 === 1 ? text.slice(0, -1) : text;
}

function extractSnowflakeField(
  result: unknown,
  field: string,
  missingReason: string
): string {
  if (!result || typeof result !== "object") {
    throw new DiscordError(missingReason);
  }
  const value = (result as Record<string, unknown>)[field];
  if (typeof value !== "string" || !POSITIVE_ID_PATTERN.test(value)) {
    throw new DiscordError(missingReason);
  }
  return value;
}

async function requestDiscord(request: {
  method: string;
  path: string;
  token?: string;
  body?: object;
  timeoutMs?: number;
  readJson?: boolean;
}): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), request.timeoutMs ?? DISCORD_TIMEOUT_MS);
  const headers: Record<string, string> = {};
  if (request.token) {
    headers.authorization = `Bot ${request.token}`;
  }
  if (request.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  try {
    const response = await fetch(`${DISCORD_API_BASE}${request.path}`, {
      method: request.method,
      headers,
      body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
      signal: controller.signal
    });

    if (!response.ok) {
      throw await toDiscordHttpError(response);
    }

    if (!request.readJson) {
      await response.body?.cancel();
      return undefined;
    }

    try {
      return await response.json();
    } catch {
      throw new DiscordError("discord_invalid_response", response.status);
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new DiscordError("discord_timeout");
    }
    throw error instanceof DiscordError ? error : new DiscordError("discord_fetch_failed");
  } finally {
    clearTimeout(timeout);
  }
}

async function toDiscordHttpError(response: Response): Promise<DiscordError> {
  if (response.status === 403) {
    try {
      const payload = (await response.json()) as { code?: unknown };
      if (payload?.code === DISCORD_CANNOT_DM_USER_CODE) {
        return new DiscordError("discord_cannot_dm_user", 403);
      }
    } catch {
      // 响应体不可解析时按普通 403 处理。
    }
    return new DiscordError("discord_http_403", 403);
  }

  await response.body?.cancel();
  return new DiscordError(`discord_http_${response.status}`, response.status);
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}
