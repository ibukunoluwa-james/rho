import { findCommunityBySlug } from "@rho/engine";
import { getCtx } from "@/lib/runtime.ts";
import { currentMember } from "@/lib/session.ts";
import { loadStatus } from "@/lib/status.ts";

/** The status page asks this every two seconds. `version` changes when there is something new to show. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const signedIn = await currentMember();
  const community = signedIn ? await findCommunityBySlug(await getCtx(), (await params).slug) : null;
  if (!signedIn || community?.platform !== signedIn.identity.platform)
    return Response.json({ state: "signed_out", version: "signed_out" }, { status: 401, headers });
  const { state, version } = await loadStatus(
    community,
    signedIn.identity.id,
    new URL(request.url).searchParams.get("paid") === "1",
  );
  return Response.json({ state, version }, { headers });
}
