import { syncGmailDirectMessages } from "../services/gmail-direct";
import {
  deliver,
  processFallbackMail,
  processMail
} from "../services/mail-notification";
import type { Env } from "../types";
import { logError } from "../utils/logging";
import { retryDelaySeconds, type Job } from "./queue";

export async function runJobs(batch: MessageBatch<Job>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const { body: job, attempts } = message;

    try {
      await runJob(env, job);
      message.ack();
    } catch (error) {
      logError("job_failed", error, { type: job.type, attempts });
      message.retry({ delaySeconds: retryDelaySeconds(attempts) });
    }
  }
}

function runJob(env: Env, job: Job): Promise<void> {
  switch (job.type) {
    case "mail":
      return processMail(env, job.ref, job.replace);
    case "fallback_mail":
      return processFallbackMail(env, job);
    case "notify":
      return deliver(env, job.notification);
    case "gmail_sync":
      return syncGmailDirectMessages(env, job.account);
  }
}
