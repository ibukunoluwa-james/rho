/**
 * A private Postgres for development and tests. It lives in .data/pg, listens only on this computer
 * (port 55432) and does not touch any Postgres you already run.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PG_PORT = Number(process.env.RHO_PG_PORT ?? 55432);
const root = resolve(import.meta.dirname, "..");
const dataDir = join(root, ".data", "pg");
const exe = process.platform === "win32" ? ".exe" : "";

export function devDatabaseUrl(name: string): string {
  return `postgres://rho@127.0.0.1:${PG_PORT}/${name}`;
}

function findBin(): string {
  const candidates: string[] = [];
  if (process.env.PG_BIN) candidates.push(process.env.PG_BIN);
  const which = spawnSync(process.platform === "win32" ? "where" : "which", ["pg_ctl"], { encoding: "utf8" });
  const first = which.stdout?.split(/\r?\n/)[0];
  if (first) candidates.push(resolve(first, ".."));
  for (const base of [
    "C:/Program Files/PostgreSQL",
    "/usr/lib/postgresql",
    "/opt/homebrew/opt",
    "/usr/local/opt",
  ]) {
    if (!existsSync(base)) continue;
    const versions = readdirSync(base)
      .filter((d) => /^(postgresql@)?\d+$/.test(d))
      .sort()
      .reverse();
    for (const v of versions) candidates.push(join(base, v, "bin"));
  }
  const found = candidates.find((c) => existsSync(join(c, `pg_ctl${exe}`)));
  if (!found)
    throw new Error(
      "Postgres was not found. Install Postgres 16 or newer, set PG_BIN to its bin folder, or run `docker compose up db` and set DATABASE_URL.",
    );
  return found;
}

function run(bin: string, cmd: string, args: string[]): { code: number; out: string } {
  const r = spawnSync(join(bin, cmd + exe), args, { encoding: "utf8" });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

export async function startPg(): Promise<void> {
  const bin = findBin();
  if (!existsSync(join(dataDir, "PG_VERSION"))) {
    await mkdir(join(root, ".data"), { recursive: true });
    const init = run(bin, "initdb", ["-D", dataDir, "-U", "rho", "-A", "trust", "-E", "UTF8", "--no-locale"]);
    if (init.code !== 0) throw new Error(`initdb failed:\n${init.out}`);
  }
  if (run(bin, "pg_ctl", ["-D", dataDir, "status"]).code === 0) return;
  // Detached with no shared output, or Windows keeps this script open for as long as Postgres runs.
  // Speed over safety: this database only holds development and test data.
  const options = `-c fsync=off -c synchronous_commit=off -c full_page_writes=off -p ${PG_PORT} -c listen_addresses=127.0.0.1 -c max_connections=200 -c shared_buffers=64MB`;
  const child = spawn(
    join(bin, `pg_ctl${exe}`),
    ["-D", dataDir, "-l", join(root, ".data", "pg.log"), "-o", options, "start"],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
  for (let i = 0; i < 100; i++) {
    if (run(bin, "pg_isready", ["-h", "127.0.0.1", "-p", String(PG_PORT)]).code === 0) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Postgres did not start. See ${join(root, ".data", "pg.log")}`);
}

export function stopPg(): void {
  const r = run(findBin(), "pg_ctl", ["-D", dataDir, "-m", "fast", "stop"]);
  if (r.code !== 0 && !/no server running|PID file/i.test(r.out)) throw new Error(r.out);
}

export async function ensureDatabase(name: string): Promise<string> {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: devDatabaseUrl("postgres") });
  await client.connect();
  try {
    const found = await client.query("select 1 from pg_database where datname = $1", [name]);
    if (found.rowCount === 0) await client.query(`create database "${name.replaceAll('"', "")}"`);
  } finally {
    await client.end();
  }
  return devDatabaseUrl(name);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  if (command === "stop") {
    stopPg();
    console.log("Postgres stopped.");
  } else {
    await startPg();
    console.log(`Postgres is running on port ${PG_PORT}.`);
  }
}
