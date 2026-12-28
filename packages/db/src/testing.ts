import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createDb, type Db } from "./client.ts";
import { runMigrations } from "./migrate.ts";

export const TEST_ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://rho@127.0.0.1:55432/postgres";

const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));

/** Every set of migrations has a template of its own, so test runs can share it and overlap. */
const TEMPLATE_DB = (() => {
  const hash = createHash("sha256");
  for (const file of readdirSync(MIGRATIONS).sort())
    if (file.endsWith(".sql")) hash.update(readFileSync(`${MIGRATIONS}/${file}`));
  return `rho_tpl_${hash.digest("hex").slice(0, 12)}`;
})();

/** Makes the empty, migrated database that test databases are copied from. Quick when it is there. */
export async function prepareTemplate(): Promise<void> {
  const [found] = await admin(`select 1 from pg_database where datname = '${TEMPLATE_DB}'`);
  if (found) return;
  // Built under another name first, so nobody ever copies a half-finished one.
  const draft = `rho_draft_${randomBytes(6).toString("hex")}`;
  await admin(`create database ${draft}`);
  const url = new URL(TEST_ADMIN_URL);
  url.pathname = `/${draft}`;
  await runMigrations(url.toString());
  try {
    await admin(`alter database ${draft} rename to ${TEMPLATE_DB}`);
  } catch (err) {
    await admin(`drop database if exists ${draft} with (force)`);
    // Another test run was faster.
    if ((err as { code?: string }).code !== "42P04") throw err;
  }
}

export interface TestDb {
  db: Db;
  pool: pg.Pool;
  url: string;
  close(): Promise<void>;
}

/** A fresh, migrated database for one test file. Dropped on close. */
export async function createTestDb(): Promise<TestDb> {
  const name = `rho_t_${randomBytes(6).toString("hex")}`;
  await admin(`create database ${name} template ${TEMPLATE_DB}`);
  const url = new URL(TEST_ADMIN_URL);
  url.pathname = `/${name}`;
  const { db, pool } = createDb(url.toString(), { max: 10 });
  return {
    db,
    pool,
    url: url.toString(),
    async close() {
      await pool.end();
      await admin(`drop database if exists ${name} with (force)`);
    },
  };
}

export async function admin(statement: string): Promise<unknown[]> {
  const client = new pg.Client({ connectionString: TEST_ADMIN_URL });
  await client.connect();
  try {
    // Two test files can copy the template at the same moment, which Postgres refuses.
    for (let attempt = 0; ; attempt++) {
      try {
        return (await client.query(statement)).rows;
      } catch (err) {
        const busy = (err as { code?: string }).code === "55006";
        if (!busy || attempt > 40) throw err;
        await new Promise((r) => setTimeout(r, 100 + Math.random() * 150));
      }
    }
  } finally {
    await client.end();
  }
}
