import type { Env } from "../types";
import type { Channel } from "./channel";
import { discord } from "./discord/channel";
import { telegram } from "./telegram/channel";

export const channels = { telegram, discord };

export type ChannelName = keyof typeof channels;

class NotificationProviderError extends Error {
  readonly reason = "notification_provider_invalid";

  constructor() {
    super("Invalid NOTIFICATION_PROVIDER");
    this.name = "NotificationProviderError";
  }
}

// 新通知发往 NOTIFICATION_PROVIDER 选择的渠道；其他已配置渠道的按钮照常可用。
export function getActiveChannel(env: Env): Channel {
  const name = env.NOTIFICATION_PROVIDER?.trim().toLowerCase() || "telegram";

  if (!isChannelName(name)) {
    throw new NotificationProviderError();
  }

  return channels[name];
}

function isChannelName(name: string): name is ChannelName {
  return Object.hasOwn(channels, name);
}
