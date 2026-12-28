import { listOwnMemberships, type OwnMembership } from "@rho/engine";
import Link from "next/link";
import { eraseMeAction } from "@/app/join/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { SignedInAs } from "@/components/member/sign-in.tsx";
import { Shell } from "@/components/shell.tsx";
import { Empty, Light, Notice, PageTitle, Section, When } from "@/components/ui.tsx";
import { PLATFORM_NAME } from "@/lib/history.ts";
import { first } from "@/lib/input.ts";
import { type MemberState, memberState } from "@/lib/member-state.ts";
import { readNote } from "@/lib/note.ts";
import { getCtx } from "@/lib/runtime.ts";
import { currentMember } from "@/lib/session.ts";

export const metadata = { title: "My memberships" };

const LABEL: Record<MemberState, string> = {
  none: "No access",
  checking: "Confirming your payment",
  adding: "Letting you in",
  tap_to_join: "Waiting for you to join",
  waiting_for_organiser: "Waiting for the organiser",
  left: "You left",
  problem: "Not in yet",
  inside: "You are in",
  ended: "Ended",
  blocked: "Blocked by the organiser",
  paused: "Paused by the organiser",
};

export default async function Me({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const q = await searchParams;
  const ctx = await getCtx();
  const session = await currentMember();
  const note = await readNote(first(q.note));
  if (!session)
    return (
      <Shell narrow>
        <PageTitle>My memberships</PageTitle>
        {first(q.deleted) === "1" && (
          <div className="mb-6">
            <Notice testId="deleted-note" title="Your data is deleted">
              Your name, email address, country and sign-ins are gone. Organisers keep the payment records
              that tax law asks for.
            </Notice>
          </div>
        )}
        {note && (
          <div className="mb-6">
            <Notice>{note}</Notice>
          </div>
        )}
        <div className="space-y-6">
          {ctx.discordOAuth && (
            <div>
              <p className="mb-3">Joined a Discord community? Sign in with the same account.</p>
              <a className="btn btn-main" href="/api/auth/discord/start?flow=me" data-testid="me-discord">
                Continue with Discord
              </a>
            </div>
          )}
          <p>Joined a WhatsApp group? Open the community’s join page and confirm your number there.</p>
          <p>Joined a Telegram group? Open the community’s bot in Telegram and send /status.</p>
        </div>
      </Shell>
    );

  const memberships = await listOwnMemberships(ctx, session.member.id);
  return (
    <Shell narrow>
      <PageTitle>My memberships</PageTitle>
      <SignedInAs name={session.identity.username ?? session.identity.externalUserId} back="/me" />
      <div className="mt-6">
        {memberships.length === 0 ? (
          <Empty title="No memberships yet">
            When you join a community with this account, you find it here. Open the link the organiser gave
            you to start.
          </Empty>
        ) : (
          <ul className="room divide-y divide-line" data-testid="my-memberships">
            {memberships.map((o) => (
              <Row key={o.membership.id} own={o} />
            ))}
          </ul>
        )}
      </div>
      <Section title="My data">
        <p>Download everything we hold about you as a file, or delete it.</p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <a className="btn btn-plain" href="/api/me/export" download data-testid="download-data">
            Download my data
          </a>
          <Confirm
            trigger="Delete my data"
            title="Delete your data?"
            confirm="Delete my data"
            action={eraseMeAction}
            values={{}}
            testId="delete-data"
          >
            <p>
              We delete your name, email address, country and sign-ins, and sign you out. This cannot be
              undone.
            </p>
            <p>
              Organisers keep the payment records that tax law asks for. While a membership is running, you
              have to end it first.
            </p>
          </Confirm>
        </div>
      </Section>
    </Shell>
  );
}

function Row({ own: { membership: m, community: c, plan } }: { own: OwnMembership }) {
  const state = memberState(m, { communityStatus: c.status, justPaid: false });
  const line = (
    <span className="mt-1 flex items-center gap-2">
      <Light state={state === "inside" ? "on" : state === "problem" ? "warn" : "off"} />
      {LABEL[state]}
    </span>
  );
  const until = m.desired === "in" && (m.removeAt ?? m.paidThrough);
  return (
    <li className="p-4" data-testid="my-membership" data-state={state}>
      {c.platform === "telegram" ? (
        <span className="text-lg font-bold">{c.name}</span>
      ) : (
        <Link className="link inline-flex min-h-6 text-lg font-bold" href={`/join/${c.slug}/status`}>
          {c.name}
        </Link>
      )}
      <span className="ml-2 text-soft">
        {[PLATFORM_NAME[c.platform], plan?.name].filter(Boolean).join(", ")}
      </span>
      {line}
      {until && (
        <p className="mt-1">
          {m.autoRenew && !m.lastRenewalError && m.paidThrough ? (
            <>
              Renews <When at={m.paidThrough} />
            </>
          ) : (
            <>
              Ends <When at={until} />
            </>
          )}
        </p>
      )}
    </li>
  );
}
