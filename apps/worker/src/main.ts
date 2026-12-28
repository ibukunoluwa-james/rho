import { createServer } from "node:http";
import { createRuntime, errorText, setUpBots, systemHealth } from "@rho/engine";
import { type Listener, listenToDiscord, listenToSimulator } from "./discord-gateway.ts";
import { startWorker, WORKER_POOL_SIZE } from "./worker.ts";

const runtime = await createRuntime({ poolSize: WORKER_POOL_SIZE });
const { ctx } = runtime;
const { DISCORD_BOT_TOKEN, DISCORD_API_BASE } = ctx.config;

let discord: Listener | undefined;
if (DISCORD_API_BASE) discord = listenToSimulator(ctx, DISCORD_API_BASE);
else if (DISCORD_BOT_TOKEN) discord = await listenToDiscord(ctx, DISCORD_BOT_TOKEN);

const worker = await startWorker(runtime);
void setUpBots(ctx).catch((err) =>
  ctx.log.error({ err: errorText(err) }, "Could not set up the Telegram bots"),
);

/** Lets the hosting service see whether this process still works. Set PORT to turn it on. */
const port = Number(process.env.PORT);
const server = port
  ? createServer((_req, res) => {
      systemHealth(ctx)
        .then((h) => {
          const alive = !h.problems.some((p) => p.code === "worker_stopped");
          res
            .writeHead(alive ? 200 : 503, { "content-type": "application/json" })
            .end(JSON.stringify({ ok: alive }));
        })
        .catch(() => res.writeHead(503).end());
    }).listen(port)
  : undefined;

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  ctx.log.info({ signal }, "Stopping. Jobs that are running get 10 seconds to finish.");
  setTimeout(() => process.exit(1), 25_000).unref();
  server?.close();
  await discord?.stop();
  await worker.stop();
  await runtime.close();
  process.exit(0);
}
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
process.on("unhandledRejection", (err) => ctx.log.error({ err: errorText(err) }, "Unhandled error"));
