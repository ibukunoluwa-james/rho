import { findBotSecret, MAIN_BOT } from "@rho/engine";
import { answer, receive, takeTelegram } from "@/lib/webhooks.ts";

/** `main` is our own bot, which creators use to make theirs. Every other id is a creator's bot. */
export const POST = (
  request: Request,
  { params }: { params: Promise<{ botId: string }> },
): Promise<Response> =>
  receive("telegram", request, async (ctx, body) => {
    const { botId } = await params;
    const secret = botId === MAIN_BOT ? ctx.config.TELEGRAM_WEBHOOK_SECRET : await findBotSecret(ctx, botId);
    return secret ? takeTelegram(ctx, request.headers, body, botId, secret) : answer(404);
  });
