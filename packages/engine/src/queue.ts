import { PgBoss } from "pg-boss";
import type { JobMap, JobName, Logger, Queue } from "./context.ts";

export const JOB_NAMES: readonly JobName[] = [
  "access",
  "event",
  "end-billing",
  "notify",
  "gap-check",
  "apply-gap",
  "poll",
  "health",
];

/** One waiting job per subject. Repeats are dropped, because the job re-reads the database anyway. */
function singletonKey<N extends JobName>(data: JobMap[N]): string {
  return Object.values(data).join(":");
}

export async function createBoss(
  connectionString: string,
  log: Logger,
  opts: { max?: number } = {},
): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString,
    max: opts.max ?? 4,
    application_name: "rho-jobs",
    useListenNotify: true,
  });
  boss.on("error", (err) => log.error({ err: String(err) }, "Job queue error"));
  await boss.start();
  for (const name of JOB_NAMES) {
    await boss.createQueue(name, {
      policy: "short",
      notify: true,
      // Retries are planned in the database. One quick retry covers a process that stopped halfway.
      retryLimit: 1,
      retryDelay: 30,
      expireInSeconds: name === "gap-check" || name === "apply-gap" || name === "poll" ? 3600 : 120,
      deleteAfterSeconds: 24 * 3600,
      retentionSeconds: 24 * 3600,
    });
  }
  return boss;
}

export class BossQueue implements Queue {
  constructor(private readonly boss: PgBoss) {}
  async send<N extends JobName>(
    name: N,
    data: JobMap[N],
    opts: { delaySeconds?: number } = {},
  ): Promise<void> {
    await this.boss.send(name, data, {
      singletonKey: singletonKey(data),
      ...(opts.delaySeconds ? { startAfter: opts.delaySeconds } : {}),
    });
  }
}

/** Collects jobs so a test can run them one after another. */
export class MemoryQueue implements Queue {
  jobs: { name: JobName; data: JobMap[JobName] }[] = [];
  async send<N extends JobName>(name: N, data: JobMap[N]): Promise<void> {
    const key = singletonKey(data);
    if (this.jobs.some((j) => j.name === name && singletonKey(j.data) === key)) return;
    this.jobs.push({ name, data });
  }
}
