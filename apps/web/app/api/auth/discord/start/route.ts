import { beginDiscord } from "@/lib/discord-flow.ts";
import { allowed } from "@/lib/limits.ts";
import { redirectOr, redirectTo } from "@/lib/redirect-to.ts";

export async function GET(request: Request): Promise<Response> {
  if (!(await allowed("signin"))) return redirectTo("/sign-in-problem?why=busy");
  return redirectOr("/sign-in-problem", "discord-start", () =>
    beginDiscord(new URL(request.url).searchParams),
  );
}
