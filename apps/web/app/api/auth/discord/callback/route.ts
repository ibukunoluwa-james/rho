import { finishDiscord } from "@/lib/discord-flow.ts";
import { redirectOr } from "@/lib/redirect-to.ts";

export async function GET(request: Request): Promise<Response> {
  return redirectOr("/sign-in-problem", "discord-callback", () =>
    finishDiscord(new URL(request.url).searchParams),
  );
}
