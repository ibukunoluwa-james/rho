import { redirect } from "next/navigation";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Shell } from "@/components/shell.tsx";
import { Field, Notice } from "@/components/ui.tsx";
import { first } from "@/lib/input.ts";
import { readNote } from "@/lib/note.ts";
import { getCtx } from "@/lib/runtime.ts";
import { safePath } from "@/lib/safe-path.ts";
import { currentCreator } from "@/lib/session.ts";
import { sendLoginLink } from "./actions.ts";

export const metadata = { title: "Sign in" };

const PROBLEMS: Record<string, string> = {
  expired: "That link has run out or was already used. Ask for a new one below.",
  discord_email:
    "Your Discord account has no confirmed email address. Confirm it in Discord, or sign in with an email link.",
  canceled: "You did not finish signing in with Discord. Nothing was changed.",
  signed_out: "You are signed out.",
};

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const q = await searchParams;
  const next = safePath(first(q.next), "/dashboard");
  if (await currentCreator()) redirect(next);
  const ctx = await getCtx();
  const message = PROBLEMS[first(q.problem)] ?? (await readNote(first(q.note)));
  return (
    <Shell narrow>
      <h1 className="text-title mt-6 font-bold">Sign in to run your community</h1>
      <p className="mt-2 text-soft">New here? The same form makes your account.</p>
      {message && (
        <div className="mt-6">
          <Notice testId="login-note">{message}</Notice>
        </div>
      )}
      <ActionForm
        action={sendLoginLink}
        values={{ next }}
        className="mt-6 max-w-md space-y-4"
        testId="login-form"
      >
        <Field label="Email address" name="email">
          {({ id }) => (
            <input
              id={id}
              name="email"
              type="email"
              autoComplete="email"
              required
              className="field"
              data-testid="login-email"
            />
          )}
        </Field>
        <Submit busy="Sending…" testId="login-send">
          Email me a sign-in link
        </Submit>
      </ActionForm>
      {ctx.discordOAuth && (
        <div className="mt-8 max-w-md border-t border-line pt-6">
          <a
            className="btn btn-plain"
            href={`/api/auth/discord/start?flow=creator&next=${encodeURIComponent(next)}`}
            data-testid="login-discord"
          >
            Sign in with Discord
          </a>
          <p className="mt-2 text-soft">Uses the email address of your Discord account.</p>
        </div>
      )}
      <p className="mt-12 text-soft">
        Are you a member of a community?{" "}
        <a className="link" href="/me">
          See your memberships
        </a>
      </p>
    </Shell>
  );
}
