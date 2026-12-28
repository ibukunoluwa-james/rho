import { accountRef, findAccountForMessage } from "@rho/engine";
import { answer, receive, save } from "@/lib/webhooks.ts";

/** Each creator has their own address, because Paystack signs with the creator's own key. */
export const POST = (
  request: Request,
  { params }: { params: Promise<{ accountId: string }> },
): Promise<Response> =>
  receive("paystack", request, async (ctx, body) => {
    const account = await findAccountForMessage(ctx, { id: (await params).accountId });
    const provider = ctx.payments.paystack;
    if (!provider || account?.provider !== "paystack") return answer(404);
    return save(
      ctx,
      "paystack",
      account.id,
      await provider.verifyWebhook(body, request.headers, accountRef(ctx, account)),
    );
  });
