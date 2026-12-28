/**
 * npm run dev: the web app and the worker with the settings from .env, on a private database.
 * Restarts by itself when code changes.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runMigrations } from "@rho/db/migrate";
import { devDatabaseUrl, ensureDatabase, startPg } from "./pg.ts";
import { onStop, ROOT, run } from "./processes.ts";

const envFile = join(ROOT, ".env");
if (!existsSync(envFile)) {
  const example = readFileSync(join(ROOT, ".env.example"), "utf8");
  writeFileSync(
    envFile,
    example.replace(/^ENCRYPTION_KEYS=.*$/m, `ENCRYPTION_KEYS=${randomBytes(32).toString("base64")}`),
  );
  console.log("Created .env with a new encryption key. Fill in the services you want to use.\n");
}
process.loadEnvFile(envFile);

if (!process.env.DATABASE_URL) {
  await startPg();
  await ensureDatabase("rho_dev");
  process.env.DATABASE_URL = devDatabaseUrl("rho_dev");
}
await runMigrations(process.env.DATABASE_URL);
const port = new URL(process.env.APP_URL ?? "http://localhost:3000").port || "3000";
run("web", [join(ROOT, "node_modules/next/dist/bin/next"), "dev", "-H", "localhost", "-p", port], {
  cwd: join(ROOT, "apps/web"),
});
run("worker", ["--watch", "--import", "tsx", "apps/worker/src/main.ts"], { env: { PORT: undefined } });
console.log(
  `\nWeb app: http://localhost:${port}\nMessages that would be emailed: http://localhost:${port}/dev/mail\nStop with Ctrl+C.\n`,
);
onStop(() => {});
