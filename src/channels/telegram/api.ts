import { getRequiredEnv, getTelegramChatId } from "../../services/config";
import type { Env } from "../../types";
import type { TelegramKeyboard, TelegramMessageData } from "./message";

const TELEGRAM_TIMEOUT_MS = 10000;

class TelegramError extends Error {
  readonly reason: string;
  readonly status?: number;

  constructor(reason: string, status?: number) {
    super("Telegram request failed");
    this.name = "TelegramError";
    this.reason = reason;
    this.status = status;
  }
}

export async function sendTelegramMessage(env: Env, data: TelegramMessageData): Promise<void> {
  await postTelegram(env, "sendMessage", { chat_id: getTelegramChatId(env), ...data });
}

export async function editTelegramMessage(
  env: Env,
  messageId: string,
  data: TelegramMessageData
): Promise<void> {
  await editMessage(env, "editMessageText", messageId, data);
}

export async function editTelegramKeyboard(
  env: Env,
  messageId: string,
  keyboard: TelegramKeyboard
): Promise<void> {
  await editMessage(env, "editMessageReplyMarkup", messageId, { reply_markup: keyboard });
}

async function editMessage(env: Env, method: string, messageId: string, body: object): Promise<void> {
  try {
    await postTelegram(env, method, {
      chat_id: getTelegramChatId(env),
      message_id: Number(messageId),
      ...body
    });
  } catch (error) {
    // 消息已被删除，或已经是这个内容。
    if (!(error instanceof TelegramError && error.status === 400)) {
      throw error;
    }
  }
}

export async function deleteTelegramMessage(env: Env, messageId: string): Promise<void> {
  await postTelegram(env, "deleteMessage", {
    chat_id: getTelegramChatId(env),
    message_id: Number(messageId)
  });
}

export async function answerTelegramCallback(
  env: Env,
  callbackId: string,
  options: { text: string; show_alert?: boolean }
): Promise<void> {
  await postTelegram(env, "answerCallbackQuery", { callback_query_id: callbackId, ...options });
}

async function postTelegram(env: Env, method: string, body: object): Promise<void> {
  const token = getRequiredEnv(env, "TG_BOT_TOKEN");
  const signal = AbortSignal.timeout(TELEGRAM_TIMEOUT_MS);

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal
    });

    await response.body?.cancel();

    if (!response.ok) {
      throw new TelegramError(`telegram_http_${response.status}`, response.status);
    }
  } catch (error) {
    if (error instanceof TelegramError) {
      throw error;
    }
    throw new TelegramError(signal.aborted ? "telegram_timeout" : "telegram_fetch_failed");
  }
}
