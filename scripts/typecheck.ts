/** Type-checks every package, two at a time so a laptop stays usable. */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const projects = ["packages", "apps"]
  .flatMap((d) => readdirSync(join(root, d)).map((p) => join(d, p, "tsconfig.json")))
  .concat("tsconfig.json")
  .filter((p) => existsSync(join(root, p)));
const tsc = join(root, "node_modules/typescript/bin/tsc");
let failed = false;

async function worker(): Promise<void> {
  for (let p = projects.shift(); p; p = projects.shift()) {
    const project = p;
    await new Promise<void>((done) => {
      const child = spawn(process.execPath, [tsc, "-p", project, "--noEmit"], { cwd: root });
      let out = "";
      child.stdout.on("data", (d) => {
        out += d;
      });
      child.stderr.on("data", (d) => {
        out += d;
      });
      child.on("close", (code) => {
        if (code !== 0) failed = true;
        console.log(`${code === 0 ? "ok  " : "FAIL"} ${project}${out ? `\n${out}` : ""}`);
        done();
      });
    });
  }
}
await Promise.all([worker(), worker()]);
process.exit(failed ? 1 : 0);
