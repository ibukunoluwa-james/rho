import "server-only";
import { explain } from "@/lib/action.ts";
import { getCtx } from "@/lib/runtime.ts";

/** Paths go to our own public address, whatever host the request came in on. */
export async function redirectTo(target: string): Promise<Response> {
  const { config } = await getCtx();
  const location = target.startsWith("/") ? `${config.APP_URL}${target}` : target;
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });
}

/** The same, for work that may fail before there is anywhere to go. */
export async function redirectOr(
  fallback: string,
  name: string,
  work: () => Promise<string>,
): Promise<Response> {
  try {
    return await redirectTo(await work());
  } catch (err) {
    await explain(name, err);
    return redirectTo(fallback);
  }
}
