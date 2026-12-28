import "server-only";
import { PermanentError } from "@rho/core";
import { type Ctx, createRuntime, type Runtime } from "@rho/engine";

/**
 * One set of connections, kept on `globalThis`, so a reload in development reuses it. Next loads
 * pages and route handlers as separate copies of our modules. An error made by one copy is not an
 * `instanceof` the other copy's class, so each copy gets a runtime of its own.
 */
const store = globalThis as typeof globalThis & {
  __rhoRuntimes?: Map<typeof PermanentError, Promise<Runtime>>;
};

export async function getCtx(): Promise<Ctx> {
  store.__rhoRuntimes ??= new Map();
  const runtimes = store.__rhoRuntimes;
  let runtime = runtimes.get(PermanentError);
  if (!runtime) {
    runtime = createRuntime({ poolSize: 10 }).catch((err: unknown) => {
      // Try again on the next request, instead of remembering a database that was not up yet.
      runtimes.delete(PermanentError);
      throw err;
    });
    runtimes.set(PermanentError, runtime);
  }
  return (await runtime).ctx;
}
