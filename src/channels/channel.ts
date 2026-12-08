import type { Context } from "hono";
import type { MailRef } from "../services/gmail-mail";
import type { Env } from "../types";
import type { ChannelName } from "./registry";

export interface Notification {
  // 同一条通知重发时保持不变，支持去重的渠道据此避免重复消息。
  key: string;
  text: string;
  // Gmail 中有原件的邮件带操作按钮。
  ref?: MailRef;
  // 改写已有消息；没有时发送新消息。
  replace?: MessageTarget;
}

export interface MessageTarget {
  channel: ChannelName;
  chatId: string;
  messageId: string;
}

// 接入新的聊天工具：实现这个接口，并加入 registry.ts。按钮进度、防重复等体验由各渠道用平台自身的能力实现。
export interface Channel {
  webhookPath: string;
  handleWebhook(c: Context<{ Bindings: Env }>): Promise<Response>;
  send(env: Env, notification: Notification): Promise<void>;
  edit(env: Env, target: MessageTarget, notification: Notification): Promise<void>;
  // 生成摘要期间提前完成发送前的准备。
  warmUp?(env: Env): Promise<void>;
}
