import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

export const ROOT = resolve(import.meta.dirname, "..");
const running = new Set<ChildProcess>();

/** Starts a Node program and prints its lines with a name in front. */
export function run(
  name: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    onExit?: (code: number | null) => void;
  } = {},
): ChildProcess {
  const child = spawn(process.execPath, args, {
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  for (const stream of [child.stdout, child.stderr])
    createInterface({ input: stream }).on("line", (line) => console.log(`[${name}] ${line}`));
  child.on("exit", (code) => {
    running.delete(child);
    opts.onExit?.(code);
  });
  return child;
}

/** Runs a Node program to its end. */
export function runToEnd(
  name: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<void> {
  return new Promise((done, fail) => {
    run(name, args, {
      ...opts,
      onExit: (code) => (code === 0 ? done() : fail(new Error(`${name} stopped with code ${code}`))),
    });
  });
}

/** Stops only what `run` started, including the processes those started themselves. */
export function stopAll(): void {
  for (const child of running) {
    if (process.platform === "win32" && child.pid)
      spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    else child.kill("SIGTERM");
  }
}

export function onStop(work: () => Promise<void> | void): void {
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    stopAll();
    await work();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

export async function waitForUrl(url: string, seconds = 120): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const up = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) }).then(
      (r) => r.status < 500 || r.status === 503,
      () => false,
    );
    if (up) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not answer within ${seconds} seconds.`);
}
