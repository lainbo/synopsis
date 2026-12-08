import { getDiscordUserId, getRequiredEnv, POSITIVE_ID_PATTERN } from "../../services/config";
import type { Env } from "../../types";
import type { DiscordMessageData } from "./message";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_TIMEOUT_MS = 10000;
const CANNOT_DM_USER_PATTERN = /"code":\s*50007\b/;
const DISCORD_NONCE_LIMIT = 25;

export interface InteractionWebhook {
  applicationId: string;
  token: string;
}

const cachedDmChannels = new Map<string, string>();

class DiscordError extends Error {
  readonly reason: string;
  readonly status?: number;

  constructor(reason: string, status?: number) {
    super("Discord request failed");
    this.name = "DiscordError";
    this.reason = reason;
    this.status = status;
  }
}

// 查到的私信频道编号留在内存中，随后的 sendDiscordMessage 直接使用。
export async function openDiscordDm(env: Env): Promise<string> {
  const { token, userId } = readBotCredentials(env);
  const cached = cachedDmChannels.get(userId);

  if (cached) {
    return cached;
  }

  const channelId = readChannelId(
    await requestDiscord({
      method: "POST",
      path: "/users/@me/channels",
      token,
      body: { recipient_id: userId }
    })
  );

  cachedDmChannels.set(userId, channelId);
  return channelId;
}

export async function sendDiscordMessage(
  env: Env,
  data: DiscordMessageData,
  key: string
): Promise<void> {
  const { token, userId } = readBotCredentials(env);
  const channelId = await openDiscordDm(env);

  try {
    await requestDiscord({
      method: "POST",
      path: `/channels/${channelId}/messages`,
      token,
      // Discord 几分钟内收到相同的 nonce 时返回已有消息，上次发送已成功但响应丢失时不会重复。
      body: { ...data, nonce: key.slice(0, DISCORD_NONCE_LIMIT), enforce_nonce: true }
    });
  } catch (error) {
    if (error instanceof DiscordError && error.status === 404) {
      cachedDmChannels.delete(userId);
    }
    throw error;
  }
}

export async function editDiscordMessage(
  env: Env,
  channelId: string,
  messageId: string,
  data: DiscordMessageData
): Promise<void> {
  await requestDiscordMessage(env, "PATCH", channelId, messageId, data);
}

export async function deleteDiscordMessage(
  env: Env,
  channelId: string,
  messageId: string
): Promise<void> {
  await requestDiscordMessage(env, "DELETE", channelId, messageId);
}

// 改写按钮所在的消息。
export async function editInteractionMessage(webhook: InteractionWebhook, data: object): Promise<void> {
  await requestDiscord({
    method: "PATCH",
    path: `${interactionPath(webhook)}/messages/@original`,
    body: data
  });
}

// 另发一条回复。
export async function sendInteractionFollowup(webhook: InteractionWebhook, data: object): Promise<void> {
  await requestDiscord({ method: "POST", path: interactionPath(webhook), body: data });
}

function interactionPath({ applicationId, token }: InteractionWebhook): string {
  return `/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}`;
}

async function requestDiscordMessage(
  env: Env,
  method: "PATCH" | "DELETE",
  channelId: string,
  messageId: string,
  body?: object
): Promise<void> {
  try {
    await requestDiscord({
      method,
      path: `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
      token: readBotCredentials(env).token,
      body
    });
  } catch (error) {
    // 消息已被本人删除时无需再处理。
    if (!(error instanceof DiscordError && error.status === 404)) {
      throw error;
    }
  }
}

function readBotCredentials(env: Env): { token: string; userId: string } {
  try {
    return {
      token: getRequiredEnv(env, "DISCORD_BOT_TOKEN"),
      userId: getDiscordUserId(env)
    };
  } catch {
    throw new DiscordError("discord_config_invalid");
  }
}

function readChannelId(response: string): string {
  let id: unknown;

  try {
    ({ id } = JSON.parse(response) as { id?: unknown });
  } catch {
    throw new DiscordError("discord_invalid_response");
  }

  if (typeof id !== "string" || !POSITIVE_ID_PATTERN.test(id)) {
    throw new DiscordError("discord_missing_channel_id");
  }

  return id;
}

async function requestDiscord({ method, path, token, body }: {
  method: string;
  path: string;
  token?: string;
  body?: object;
}): Promise<string> {
  const signal = AbortSignal.timeout(DISCORD_TIMEOUT_MS);

  try {
    const response = await fetch(`${DISCORD_API_BASE}${path}`, {
      method,
      headers: {
        ...(token && { authorization: `Bot ${token}` }),
        ...(body && { "content-type": "application/json" })
      },
      body: body && JSON.stringify(body),
      signal
    });
    const text = await response.text();

    if (!response.ok) {
      throw new DiscordError(readErrorReason(response.status, text), response.status);
    }

    return text;
  } catch (error) {
    if (error instanceof DiscordError) {
      throw error;
    }
    throw new DiscordError(signal.aborted ? "discord_timeout" : "discord_fetch_failed");
  }
}

function readErrorReason(status: number, text: string): string {
  return status === 403 && CANNOT_DM_USER_PATTERN.test(text)
    ? "discord_cannot_dm_user"
    : `discord_http_${status}`;
}
