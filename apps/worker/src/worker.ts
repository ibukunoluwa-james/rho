import {
  type Ctx,
  errorText,
  HANDLERS,
  JOB_NAMES,
  type JobMap,
  type JobName,
  type Runtime,
  Timetable,
} from "@rho/engine";

/** How many jobs of each kind run at the same time. */
const CONCURRENCY: Record<JobName, number> = {
  access: 8,
  event: 4,
  "end-billing": 2,
  notify: 3,
  "gap-check": 1,
  "apply-gap": 1,
  poll: 1,
  health: 1,
};

/**
 * Without the burst setting a worker rests up to 30 seconds after every job, because it expects to be
 * woken for the next one. With 2,000 removals waiting that would take hours.
 */
const workOptions = (name: JobName) => ({
  localConcurrency: CONCURRENCY[name],
  batchSize: 1,
  burstWhenBatchFull: true,
  pollingIntervalSeconds: 2,
  notifyPollingIntervalSeconds: 5,
});

/** An access job holds one connection for its lock and uses another one to work. */
export const WORKER_POOL_SIZE = CONCURRENCY.access * 2 + 14;

export interface WorkerHandle {
  stop(): Promise<void>;
}

export async function startWorker(
  runtime: Runtime,
  opts: { tickSeconds?: number } = {},
): Promise<WorkerHandle> {
  const { ctx, boss } = runtime;
  if (!boss) throw new Error("The worker needs the job queue.");
  for (const name of JOB_NAMES) {
    await boss.work<JobMap[JobName]>(name, workOptions(name), async (jobs) => {
      for (const job of jobs) await handle(ctx, name, job.data);
    });
  }

  const timetable = new Timetable(ctx);
  let stopping = false;
  const tick = () => {
    if (stopping) return;
    timetable
      .tick()
      .catch((err) => ctx.log.error({ err: errorText(err) }, "The timetable could not run, will try again"));
  };
  tick();
  const timer = setInterval(tick, (opts.tickSeconds ?? 5) * 1000);
  ctx.log.info({ jobs: JOB_NAMES.length }, "Worker started");

  return {
    async stop() {
      stopping = true;
      clearInterval(timer);
      await timetable.idle();
    },
  };
}

async function handle(ctx: Ctx, name: JobName, data: JobMap[JobName]): Promise<void> {
  try {
    await (HANDLERS[name] as (ctx: Ctx, data: JobMap[JobName]) => Promise<unknown>)(ctx, data);
  } catch (err) {
    ctx.log.error({ job: name, ...data, err: errorText(err) }, "A job failed");
    throw err;
  }
}
