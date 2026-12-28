import { syncAccess } from "./access.ts";
import type { Ctx, JobMap, JobName } from "./context.ts";
import { pollAccount, processEvent } from "./events.ts";
import { applyGapRun, runGapCheck } from "./gap.ts";
import { checkHealth } from "./health.ts";
import { sendNotification } from "./notify.ts";
import { endBilling } from "./renewals.ts";

/** What each wake-up job does. */
export const HANDLERS: { [N in JobName]: (ctx: Ctx, data: JobMap[N]) => Promise<unknown> } = {
  access: (ctx, d) => syncAccess(ctx, d.membershipId),
  event: (ctx, d) => processEvent(ctx, d.eventId),
  "end-billing": (ctx, d) => endBilling(ctx, d.membershipId),
  notify: (ctx, d) => sendNotification(ctx, d.notificationId),
  "gap-check": (ctx, d) => runGapCheck(ctx, d.communityId),
  "apply-gap": (ctx, d) => applyGapRun(ctx, d.runId),
  poll: (ctx, d) => pollAccount(ctx, d.accountId),
  health: (ctx, d) => checkHealth(ctx, d.communityId),
};
