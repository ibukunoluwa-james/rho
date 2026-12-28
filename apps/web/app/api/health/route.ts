import { systemHealth } from "@rho/engine";
import { getCtx } from "@/lib/runtime.ts";

/** For uptime checks. Only says which parts have a problem, never about whom. */
export async function GET(): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  try {
    const { ok, problems } = await systemHealth(await getCtx());
    return Response.json({ ok, problems: problems.map((p) => p.code) }, { status: ok ? 200 : 503, headers });
  } catch {
    return Response.json({ ok: false, problems: ["database_unreachable"] }, { status: 503, headers });
  }
}
