import { enqueue, enqueueAlert } from "../jobs/queue";
import { getRequiredEnv, gmailAccountVar, PRIMARY_GMAIL_ACCOUNT } from "./config";
import { GmailApiError, gmailUserUrl, readGmailJson } from "./gmail-api";
import { putKvValue } from "./kv-write";
import { loadMailReceipt, saveMailReceipt } from "./mail-receipt";
import type { Env } from "../types";
import { getErrorReason } from "../utils/error-reason";
import { logError, logInfo } from "../utils/logging";

// 第 2 个起的直收账号由带编号的 refresh token 变量确定。
const EXTRA_ACCOUNT_PATTERN = /^GMAIL_REFRESH_TOKEN_([2-9]|[1-9]\d+)$/;

interface GmailDirectConfig {
  topic: string;
  accounts: string[];
}

interface GmailDirectWatch {
  labelId: string;
  emailAddress?: string;
  historyId: string;
}

interface GmailHistoryPage {
  history?: Array<{ messagesAdded?: Array<{ message: { id: string } }> }>;
  historyId: string;
  nextPageToken?: string;
}

export function getGmailDirectConfig(env: Env): GmailDirectConfig | null {
  const topic = env.GMAIL_DIRECT_TOPIC?.trim();

  if (!topic) {
    return null;
  }

  const extraAccounts = Object.keys(env)
    .flatMap((key) => EXTRA_ACCOUNT_PATTERN.exec(key)?.[1] ?? [])
    .sort((a, b) => Number(a) - Number(b));

  return { topic, accounts: [PRIMARY_GMAIL_ACCOUNT, ...extraAccounts] };
}

// 推送通知中的 emailAddress 与建立监听时记录的邮箱地址对应到账号。
export async function findGmailDirectAccount(
  env: Env,
  emailAddress: string
): Promise<string | undefined> {
  const address = emailAddress.toLowerCase();

  for (const account of getGmailDirectConfig(env)?.accounts ?? []) {
    const watch = await loadWatch(env, account);

    if (watch?.emailAddress?.toLowerCase() === address) {
      return account;
    }
  }

  return undefined;
}

// 每天一次：续期各账号的监听，并同步一次新增邮件。
// 监听最长 7 天有效，某天续期失败时次日再试；直收邮件间隔很长时，每天同步可以避免同步位置过期。
export async function maintainGmailDirect(env: Env): Promise<void> {
  const config = getGmailDirectConfig(env);

  if (!config) {
    return;
  }

  for (const account of config.accounts) {
    try {
      await renewWatch(env, config.topic, account);
    } catch (error) {
      logError("gmail_direct_watch_failed", error, { account });
      await enqueueAlert(env, [
        `Gmail 直收监听续期失败（账号 ${account}）`,
        "",
        `原因: ${getErrorReason(error)}`,
        "现有监听到期前仍会推送；持续失败到期后，直接发到 Gmail 的邮件每天只同步一次，域名邮件不受影响。",
        `请检查 ${gmailAccountVar("GMAIL_REFRESH_TOKEN", account)} 授权、GMAIL_DIRECT_TOPIC、${gmailAccountVar("GMAIL_DIRECT_LABEL", account)} 和 Pub/Sub 主题授权。`
      ]);
    }

    await enqueue(env, { type: "gmail_sync", account });
  }
}

export async function syncGmailDirectMessages(env: Env, account: string): Promise<void> {
  const watch = await loadWatch(env, account);

  if (!watch) {
    logInfo("gmail_direct_sync_skipped", { account, reason: "watch_missing" });
    return;
  }

  const cursorKey = directKey(account, "cursor");
  // 尚无同步位置时从建立监听时的位置开始，避免漏掉 Pub/Sub 订阅就绪前到达的邮件。
  const cursor = (await env.MAIL_KV.get(cursorKey)) ?? watch.historyId;
  const added = await listAddedMessageIds(env, account, cursor, watch.labelId);

  if (!added) {
    await resetCursor(env, account);
    await enqueueAlert(env, [
      `Gmail 直收同步位置已过期（账号 ${account}）`,
      "",
      "已从当前位置重新开始同步，此前未通知的 Gmail 直收邮件不会补发，请在 Gmail 中查看。"
    ]);
    return;
  }

  for (const id of added.messageIds) {
    const receiptId = `${withAccount("gmail", account)}:${id}`;

    // Gmail 可能为同一封邮件连续推送多次，KV 中的同步位置又要稍后才能读到新值。
    if ((await loadMailReceipt(env.MAIL_KV, receiptId)).queued) {
      continue;
    }

    await enqueue(env, { type: "mail", ref: { account, id } });
    await saveMailReceipt(env.MAIL_KV, receiptId, { queued: true });
  }

  if (added.historyId !== cursor) {
    await putKvValue(env.MAIL_KV, cursorKey, added.historyId);
  }
}

async function renewWatch(env: Env, topic: string, account: string): Promise<void> {
  const label = getRequiredEnv(env, gmailAccountVar("GMAIL_DIRECT_LABEL", account));
  const labelId = await findLabelId(env, account, label);
  const { emailAddress } = await readProfile(env, account);
  const { historyId, expiration } = await readGmailJson<{ historyId: string; expiration: string }>(
    env,
    account,
    "watch",
    gmailUserUrl(env, account, "/watch"),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topicName: topic,
        labelIds: [labelId],
        labelFilterBehavior: "include"
      })
    }
  );
  const watch: GmailDirectWatch = { labelId, emailAddress, historyId };

  await putKvValue(env.MAIL_KV, directKey(account, "watch"), JSON.stringify(watch));
  logInfo("gmail_direct_watch_renewed", { account, expiration: Number(expiration) });
}

async function listAddedMessageIds(
  env: Env,
  account: string,
  startHistoryId: string,
  labelId: string
): Promise<{ messageIds: Set<string>; historyId: string } | null> {
  const messageIds = new Set<string>();
  let pageToken: string | undefined;
  let page: GmailHistoryPage;

  do {
    const params = new URLSearchParams({
      startHistoryId,
      labelId,
      historyTypes: "messageAdded"
    });

    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    try {
      page = await readGmailJson<GmailHistoryPage>(
        env,
        account,
        "history",
        gmailUserUrl(env, account, `/history?${params}`)
      );
    } catch (error) {
      // 同步位置过旧时 Gmail 返回 404，只能从当前位置重新开始。
      if (error instanceof GmailApiError && error.status === 404) {
        return null;
      }

      throw error;
    }

    for (const record of page.history ?? []) {
      for (const { message } of record.messagesAdded ?? []) {
        messageIds.add(message.id);
      }
    }

    pageToken = page.nextPageToken;
  } while (pageToken);

  return { messageIds, historyId: page.historyId };
}

async function resetCursor(env: Env, account: string): Promise<void> {
  const { historyId } = await readProfile(env, account);

  await putKvValue(env.MAIL_KV, directKey(account, "cursor"), historyId);
  logInfo("gmail_direct_cursor_reset", { account, historyId });
}

function readProfile(
  env: Env,
  account: string
): Promise<{ emailAddress: string; historyId: string }> {
  return readGmailJson(env, account, "profile", gmailUserUrl(env, account, "/profile"));
}

async function findLabelId(env: Env, account: string, name: string): Promise<string> {
  const { labels } = await readGmailJson<{ labels: Array<{ id: string; name: string }> }>(
    env,
    account,
    "labels",
    gmailUserUrl(env, account, "/labels")
  );
  const label = labels.find((item) => item.name === name);

  if (!label) {
    throw new GmailApiError("Gmail label not found", "gmail_direct_label_not_found");
  }

  return label.id;
}

function loadWatch(env: Env, account: string): Promise<GmailDirectWatch | null> {
  return env.MAIL_KV.get<GmailDirectWatch>(directKey(account, "watch"), "json");
}

function directKey(account: string, name: "watch" | "cursor"): string {
  return `${withAccount("gmail-direct", account)}:${name}`;
}

// 账号 1 的 KV 键不带账号编号，与变量命名一致。
function withAccount(prefix: string, account: string): string {
  return account === PRIMARY_GMAIL_ACCOUNT ? prefix : `${prefix}:${account}`;
}
