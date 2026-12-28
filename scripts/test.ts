/**
 * Runs vitest from the real folder path. On Windows a lower-case drive letter ("c:\") makes Node load
 * vitest twice, and every test file then fails before it starts.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const root = realpathSync
  .native(resolve(import.meta.dirname, ".."))
  .replace(/^[a-z]:/, (d) => d.toUpperCase());
const args = [resolve(root, "node_modules/vitest/vitest.mjs"), "run", ...process.argv.slice(2)];
const r = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
process.exit(r.status ?? 1);
