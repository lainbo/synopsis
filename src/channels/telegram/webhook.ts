import type { Context } from "hono";
import { enqueue } from "../../jobs/queue";
import { getTelegramChatId } from "../../services/config";
import { buildOriginalEmailText } from "../../services/email-readable-text";
import { trashGmailMessage } from "../../services/gmail-backup";
import { readGmailMail, type MailRef } from "../../services/gmail-mail";
import type { Env } from "../../types";
import { getErrorReason } from "../../utils/error-reason";
import { logError, logInfo } from "../../utils/logging";
import { decodeButtonData, type MailAction } from "../button-data";
import {
  answerTelegramCallback,
  deleteTelegramMessage,
  editTelegramKeyboard,
  editTelegramMessage,
  sendTelegramMessage
} from "./api";
import {
  buildDeletingKeyboard,
  buildOriginalKeyboard,
  buildOriginalMessage,
  buildSummaryKeyboard,
  buildSummaryMessage,
  buildSummaryPendingKeyboard,
  type TelegramKeyboard
} from "./message";

type AppContext = Context<{ Bindings: Env }>;

interface TelegramUpdate {
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number };
    message?: CallbackMessage;
  };
}

interface CallbackMessage {
  message_id: number;
  chat: { id: number; type: string };
  // Telegram 读不到原消息时不带按钮。
  reply_markup?: { inline_keyboard: Array<Array<{ callback_data?: string }>> };
}

interface Click {
  ref: MailRef;
  messageId: string;
  // 操作失败时恢复成这组按钮。
  keyboard: TelegramKeyboard;
}

export async function handleTelegramWebhook(c: AppContext): Promise<Response> {
  const secret = c.env.TG_WEBHOOK_SECRET?.trim();

  if (!secret) {
    return c.notFound();
  }

  if (c.req.header("X-Telegram-Bot-Api-Secret-Token") !== secret) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { callback_query: callback } = await c.req.json<TelegramUpdate>();

  if (callback) {
    await handleCallback(c.env, callback);
  }

  return c.json({ ok: true });
}

async function handleCallback(
  env: Env,
  callback: NonNullable<TelegramUpdate["callback_query"]>
): Promise<void> {
  const button = decodeButtonData(callback.data);

  if (!button || !callback.message || !isOwnerChat(env, callback)) {
    logInfo("telegram_callback_rejected");
    await answer(env, callback.id, { text: "操作不可用或已过期", show_alert: true });
    return;
  }

  const { action, ref } = button;
  const messageId = String(callback.message.message_id);
  const keyboard = buildCurrentKeyboard(callback.message, ref);

  if (!(await answer(env, callback.id, { text: PROGRESS_TEXTS[action] }))) {
    return;
  }

  try {
    await actions[action](env, { ref, messageId, keyboard });
    logInfo("telegram_callback_done", { action, messageId });
  } catch (error) {
    logError("telegram_callback_failed", error, { action, messageId });
    await sendNotice(env, `操作失败（${getErrorReason(error)}），请稍后重试`);
  }
}

// 只接受本人在 Bot 私聊中的点击。
function isOwnerChat(
  env: Env,
  { from, message }: NonNullable<TelegramUpdate["callback_query"]>
): boolean {
  const ownerId = getTelegramChatId(env);

  return (
    message?.chat.type === "private" &&
    String(message.chat.id) === ownerId &&
    String(from.id) === ownerId
  );
}

// 摘要视图带「原文」按钮，其余情况用「返回摘要」：它在两种视图下都能点，
// 摘要生成期间点删除失败后，按钮也不会停在不可点击的「摘要生成中」。
function buildCurrentKeyboard({ reply_markup: markup }: CallbackMessage, ref: MailRef): TelegramKeyboard {
  const isSummary = markup?.inline_keyboard
    .flat()
    .some((button) => decodeButtonData(button.callback_data)?.action === "raw");

  return isSummary ? buildSummaryKeyboard(ref) : buildOriginalKeyboard(ref);
}

const PROGRESS_TEXTS: Record<MailAction, string> = {
  raw: "正在读取原文…",
  sum: "正在重新生成摘要…",
  del: "正在删除…"
};

const actions: Record<MailAction, (env: Env, click: Click) => Promise<void>> = {
  async raw(env, { ref, messageId }) {
    const { email } = await readGmailMail(env, ref);
    await editTelegramMessage(env, messageId, buildOriginalMessage(buildOriginalEmailText(email), ref));
  },

  // 先把按钮换成生成中再入队：反过来时，摘要可能先写回消息，又被生成中的按钮覆盖。
  // 任何一步失败都恢复按钮，换按钮超时也可能已经生效。
  async sum(env, click) {
    const { ref, messageId } = click;

    try {
      await editTelegramKeyboard(env, messageId, buildSummaryPendingKeyboard(ref));
      await enqueue(env, {
        type: "mail",
        ref,
        replace: { channel: "telegram", chatId: getTelegramChatId(env), messageId }
      });
    } catch (error) {
      await restoreKeyboard(env, click);
      throw error;
    }
  },

  // 「删除中」只是进度提示，换按钮失败时照常删除。
  async del(env, click) {
    const { ref, messageId, keyboard } = click;

    await editTelegramKeyboard(env, messageId, buildDeletingKeyboard(keyboard)).catch((error) => {
      logError("telegram_deleting_keyboard_failed", error, { messageId });
    });

    try {
      await trashGmailMessage(env, ref.account, ref.id);
      await removeMessage(env, messageId);
    } catch (error) {
      await restoreKeyboard(env, click);
      throw error;
    }
  }
};

async function removeMessage(env: Env, messageId: string): Promise<void> {
  try {
    await deleteTelegramMessage(env, messageId);
  } catch (error) {
    logError("telegram_delete_failed", error, { messageId });
    // Bot 不能删除超过 48 小时的消息，但仍可以改写。
    await editTelegramMessage(
      env,
      messageId,
      buildSummaryMessage("🗑 邮件已移入 Gmail 垃圾箱，这条消息请手动删除。")
    );
  }
}

async function restoreKeyboard(env: Env, { messageId, keyboard }: Click): Promise<void> {
  await editTelegramKeyboard(env, messageId, keyboard).catch((error) => {
    logError("telegram_keyboard_restore_failed", error, { messageId });
  });
}

// 回调不带点击时间，只有应答结果能判断点击是否过期，所以执行操作前先应答。
// 应答失败时不再执行，也不向外抛：webhook 返回 500 会让 Telegram 重试，并堵住本人后续的点击。
async function answer(
  env: Env,
  callbackId: string,
  options: { text: string; show_alert?: boolean }
): Promise<boolean> {
  try {
    await answerTelegramCallback(env, callbackId, options);
    return true;
  } catch (error) {
    logError("telegram_callback_answer_failed", error);
    return false;
  }
}

async function sendNotice(env: Env, text: string): Promise<void> {
  await sendTelegramMessage(env, buildSummaryMessage(text)).catch((error) => {
    logError("telegram_notice_failed", error);
  });
}
