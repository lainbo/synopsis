import { handleEmail } from "./handlers/email";
import { runJobs } from "./jobs/consumer";
import type { Job } from "./jobs/queue";
import { app } from "./router";
import { maintainGmailDirect } from "./services/gmail-direct";
import type { Env } from "./types";

export default {
  fetch: app.fetch,
  email: handleEmail,
  queue: runJobs,
  scheduled: (_controller, env) => maintainGmailDirect(env)
} satisfies ExportedHandler<Env, Job>;
