import { PermanentError } from "@rho/core";
import { exportMembersCsv, ownCommunity } from "@rho/engine";
import { getCtx } from "@/lib/runtime.ts";
import { currentCreator } from "@/lib/session.ts";

/** The member list as a file. Sent in pieces, so a large community does not fill the memory. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const creator = await currentCreator();
  if (!creator) return new Response("Please sign in again.", { status: 401 });
  const ctx = await getCtx();
  const { id } = await params;
  let slug: string;
  try {
    slug = (await ownCommunity(ctx, creator.id, id)).slug;
  } catch (err) {
    if (err instanceof PermanentError) return new Response(err.userMessage, { status: 404 });
    throw err;
  }
  const rows = exportMembersCsv(ctx, creator.id, id)[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  let first = true;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await rows.next();
      if (first && !next.done) next.value = `\uFEFF${next.value}`; // Excel reads names correctly only with this mark.
      first = false;
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
    async cancel() {
      await rows.return?.();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${slug}-members.csv"`,
      "cache-control": "no-store",
    },
  });
}
