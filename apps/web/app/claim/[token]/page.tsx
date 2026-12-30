import { botLink, findClaim } from "@rho/engine";
import type { ReactNode } from "react";
import { claimAction } from "@/app/join/actions.ts";
import { Contact } from "@/components/contact.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { LocalTime } from "@/components/local-time.tsx";
import { MemberSignIn, SignedInAs } from "@/components/member/sign-in.tsx";
import { Shell } from "@/components/shell.tsx";
import { Notice } from "@/components/ui.tsx";
import { first } from "@/lib/input.ts";
import { readNote } from "@/lib/note.ts";
import { getCtx } from "@/lib/runtime.ts";
import { currentMember } from "@/lib/session.ts";

export const metadata = { title: "Claim your place" };
type Props = {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const RESULTS: Record<string, string> = {
  used: "This place was already claimed by a different account.",
  expired: "The paid time on this place has ended.",
  not_found: "This link does not work for the account you signed in with.",
};

export default async function Claim({ params, searchParams }: Props) {
  const { token } = await params;
  const q = await searchParams;
  const ctx = await getCtx();
  const found = token.length <= 100 ? await findClaim(ctx, token) : null;
  if (!found)
    return (
      <Page title="This link does not work">
        <p>
          Check that you opened the whole link from your email. If it still does not work, ask the organiser
          of your community for a new one.
        </p>
      </Page>
    );
  const { row, c } = found;
  if (row.paidUntil <= ctx.now() && !row.claimedAt)
    return (
      <Page title="The paid time on this place has ended">
        <p>You can still join {c.name} by choosing a plan.</p>
        <a className="btn btn-main mt-4" href={`/join/${c.slug}`} data-testid="claim-plans">
          See plans
        </a>
      </Page>
    );

  const session = await currentMember();
  const me = session?.identity.platform === c.platform ? session : null;
  const message =
    RESULTS[first(q.result)] ??
    (first(q.signin) === "canceled"
      ? "You did not finish signing in with Discord. Nothing was changed."
      : await readNote(first(q.note)));
  const telegram = c.platform === "telegram" ? await botLink(ctx, c, `claim_${token}`) : null;
  return (
    <Page title={`Claim your place in ${c.name}`}>
      <p>
        Your membership is paid until <LocalTime at={row.paidUntil} />. Connect the account you use in the
        community, and your access goes on as before. It costs nothing.
      </p>
      {message && (
        <div className="mt-6">
          <Notice tone="stop" testId="claim-note">
            {message}
          </Notice>
        </div>
      )}
      <div className="mt-8">
        {c.platform === "telegram" ? (
          telegram ? (
            <a
              className="btn btn-main"
              href={telegram}
              target="_blank"
              rel="noreferrer"
              data-testid="claim-telegram"
            >
              Claim it in Telegram
            </a>
          ) : (
            <p>The Telegram bot of this community is not running yet. Please try again later.</p>
          )
        ) : me ? (
          <>
            <SignedInAs name={me.identity.username ?? me.identity.externalUserId} back={`/claim/${token}`} />
            <ActionForm action={claimAction} values={{ token }} className="mt-4">
              <Submit busy="Claiming your place…" testId="claim-place">
                Claim my place
              </Submit>
            </ActionForm>
          </>
        ) : (
          <MemberSignIn
            platform={c.platform}
            slug={c.slug}
            discordHref={`/api/auth/discord/start?flow=claim&token=${encodeURIComponent(token)}`}
            discordReady={ctx.discordOAuth !== undefined}
          />
        )}
      </div>
      {c.supportContact && (
        <p className="mt-10 text-soft">
          Questions? Contact the organiser: <Contact value={c.supportContact} />
        </p>
      )}
    </Page>
  );
}

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Shell narrow>
      <h1 className="text-title mt-6 break-words font-bold" data-testid="claim-title">
        {title}
      </h1>
      <div className="mt-3">{children}</div>
    </Shell>
  );
}
