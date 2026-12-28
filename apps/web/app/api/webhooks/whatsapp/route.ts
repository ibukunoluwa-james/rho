import { handleWhatsAppMessage } from "@rho/engine";
import { getCtx } from "@/lib/runtime.ts";
import { answer, receive } from "@/lib/webhooks.ts";

/** Meta checks once that this address is ours. */
export async function GET(request: Request): Promise<Response> {
  const { whatsappCloud } = await getCtx();
  if (!whatsappCloud) return answer(404);
  const challenge = whatsappCloud.verifyWebhook(new URL(request.url).searchParams);
  return challenge === null
    ? answer(403)
    : new Response(challenge, { headers: { "content-type": "text/plain" } });
}

export const POST = (request: Request): Promise<Response> =>
  receive("whatsapp", request, async (ctx, body) => {
    if (!ctx.whatsappCloud) return answer(404);
    const update = ctx.whatsappCloud.readWebhook(body, request.headers.get("x-hub-signature-256"));
    // Codes work once, so handling the same message again changes nothing.
    for (const message of update.messages) await handleWhatsAppMessage(ctx, message);
    for (const f of update.failures)
      ctx.log.warn({ code: f.code, needsTemplate: f.needsTemplate }, "WhatsApp could not deliver a message");
    return answer(200);
  });
