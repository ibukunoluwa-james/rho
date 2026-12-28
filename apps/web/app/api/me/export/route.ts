import { exportMemberData } from "@rho/engine";
import { getCtx } from "@/lib/runtime.ts";
import { currentMember } from "@/lib/session.ts";

/** Everything we hold about the signed-in person, as a file they can keep. */
export async function GET(): Promise<Response> {
  const session = await currentMember();
  if (!session)
    return new Response("Please sign in first.", { status: 401, headers: { "cache-control": "no-store" } });
  const data = await exportMemberData(await getCtx(), session.member.id);
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": 'attachment; filename="my-data.json"',
      "cache-control": "no-store",
    },
  });
}
