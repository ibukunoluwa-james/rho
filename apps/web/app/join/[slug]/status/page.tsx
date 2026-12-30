import { formatMoney } from "@rho/core";
import { type CommunityRow, type Ctx, findCommunityBySlug, planLabel } from "@rho/engine";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { setRenewalAction, tryAgainAction } from "@/app/join/actions.ts";
import { MemberHead } from "@/components/building.tsx";
import { Confirm } from "@/components/confirm.tsx";
import { Contact } from "@/components/contact.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { LiveStatus } from "@/components/live.tsx";
import { LocalTime } from "@/components/local-time.tsx";
import { MemberSignIn, SignedInAs } from "@/components/member/sign-in.tsx";
import { Shell } from "@/components/shell.tsx";
import { Light, Notice, PaidTimeLine } from "@/components/ui.tsx";
import { first } from "@/lib/input.ts";
import { discordServerUrl } from "@/lib/links.ts";
import { fixFor, isMoving, type MemberState } from "@/lib/member-state.ts";
import { readNote } from "@/lib/note.ts";
import { getCtx } from "@/lib/runtime.ts";
import { currentMember } from "@/lib/session.ts";
import { loadStatus, type StatusView } from "@/lib/status.ts";

export const metadata = { title: "Your membership" };
type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function MembershipStatus({ params, searchParams }: Props) {
  const ctx = await getCtx();
  const c = (await findCommunityBySlug(ctx, (await params).slug)) ?? notFound();
  const { platform } = c;
  const joinPage = `/join/${c.slug}`;
  if (platform === "telegram") redirect(joinPage);
  const q = await searchParams;
  const justPaid = first(q.paid) === "1";
  const session = await currentMember();
  const signIn = (
    <MemberSignIn
      platform={platform}
      slug={c.slug}
      discordHref={`/api/auth/discord/start?flow=join&slug=${encodeURIComponent(c.slug)}`}
      discordReady={ctx.discordOAuth !== undefined}
    />
  );

  if (session?.identity.platform !== platform)
    return (
      <Shell narrow>
        <h1 className="text-title mt-4 break-words font-bold">{`Your membership of ${c.name}`}</h1>
        <p className="mt-2">
          {justPaid
            ? "Thank you. Sign in with the account you joined with, to see your place."
            : "Sign in with the account you joined with."}
        </p>
        <div className="mt-6">{signIn}</div>
      </Shell>
    );

  const view = await loadStatus(c, session.identity.id, justPaid);
  if (view.state === "none") redirect(joinPage);
  const note = await readNote(first(q.note));
  const m = view.own?.membership;
  const moving = isMoving(view.state) || (view.again === "waiting" && !view.isSlow);
  return (
    <Shell
      narrow
      hero={
        <MemberHead state={LIGHT[view.state]}>
          <h1 className="break-words text-lg font-semibold text-soft">{c.name}</h1>
          <div aria-live="polite">
            <Panel ctx={ctx} c={c} view={view} signIn={signIn} joinPage={joinPage} />
          </div>
        </MemberHead>
      }
    >
      {/* Also looks now and then while nothing moves, so an open page does not go stale. */}
      <LiveStatus
        key={String(moving)}
        url={`/api/join/${c.slug}/status${justPaid ? "?paid=1" : ""}`}
        version={view.version}
        fastMs={moving ? 2_000 : 20_000}
      />
      {view.again === "waiting" && (
        <div className="mt-4">
          <Notice title="We are confirming your payment" testId="paying-again">
            You do not have to pay again.{" "}
            {view.isSlow
              ? "Some payments, like bank transfers, take a few days. Your new end date shows up here."
              : "Your new end date shows up here in a moment."}
          </Notice>
        </div>
      )}
      {view.again === "arrived" && m?.paidThrough && (
        <div className="mt-4">
          <Notice tone="lit" title="Payment received" testId="paid-again">
            {m.autoRenew ? "Your membership renews on" : "You are in until"} <LocalTime at={m.paidThrough} />.
          </Notice>
        </div>
      )}
      {note && (
        <div className="mt-4">
          <Notice testId="status-note">{note}</Notice>
        </div>
      )}
      {m && view.state !== "blocked" && view.state !== "checking" && (
        <Details ctx={ctx} c={c} view={view} joinPage={joinPage} />
      )}
      <div className="mt-10 border-t border-line pt-4">
        <SignedInAs
          name={session.identity.username ?? session.identity.externalUserId}
          back={`${joinPage}/status`}
        />
        <p className="flex flex-wrap items-center gap-x-6">
          <Link className="link inline-flex min-h-11 items-center" href="/me" data-testid="all-memberships">
            All my memberships
          </Link>
          {c.supportContact && (
            <span>
              Questions? Contact the organiser: <Contact value={c.supportContact} />
            </span>
          )}
        </p>
      </div>
    </Shell>
  );
}

/** What the member's own window shows. */
const LIGHT: Record<Exclude<MemberState, "none">, "on" | "half" | "off" | "warn"> = {
  checking: "half",
  adding: "half",
  tap_to_join: "half",
  waiting_for_organiser: "half",
  left: "off",
  problem: "warn",
  inside: "on",
  ended: "off",
  blocked: "off",
  paused: "off",
};

const TITLES: Record<Exclude<MemberState, "none">, string> = {
  checking: "Confirming your payment…",
  adding: "Letting you in…",
  tap_to_join: "One more tap",
  waiting_for_organiser: "The organiser lets you in",
  left: "You left",
  problem: "You are not in yet",
  inside: "You are in",
  ended: "Your access has ended",
  blocked: "You cannot join this community",
  paused: "The community is taking a break",
};

function Panel({
  ctx,
  c,
  view,
  signIn,
  joinPage,
}: {
  ctx: Ctx;
  c: CommunityRow;
  view: StatusView;
  signIn: ReactNode;
  joinPage: string;
}) {
  const { state } = view;
  if (state === "none") return null;
  const m = view.own?.membership;
  const discord = c.platform === "discord" && c.externalId ? discordServerUrl(ctx, c.externalId) : null;
  const tryAgain = (label: string) => (
    <ActionForm action={tryAgainAction} values={{ slug: c.slug }}>
      <Submit testId={state === "left" ? "come-back" : "try-again"}>{label}</Submit>
    </ActionForm>
  );
  const body: Record<Exclude<MemberState, "none">, ReactNode> = {
    checking: view.isSlow ? (
      <div data-testid="slow-payment">
        <p>
          Some ways of paying, like a bank transfer, take up to a few days. You do not have to pay again. We
          email you when you are in.
        </p>
        <p className="mt-3">
          Did you leave the payment page without paying?{" "}
          <Link className="link" href={joinPage}>
            Choose a plan again
          </Link>
        </p>
      </div>
    ) : (
      <p>
        A card payment takes a few seconds, a bank transfer up to a few days. You can close this page. We
        email you when you are in.
      </p>
    ),
    adding: (
      <p>
        {c.platform === "discord"
          ? "We are adding you to the Discord server. This takes a few seconds."
          : "This takes a few seconds."}
      </p>
    ),
    tap_to_join: m?.joinUrl ? (
      <a className="btn btn-main" href={m.joinUrl} target="_blank" rel="noreferrer" data-testid="join-group">
        Join the group
      </a>
    ) : (
      <p>Your join link is on its way.</p>
    ),
    waiting_for_organiser: m?.joinUrl ? (
      <>
        <p>
          Your payment is confirmed. Tap the button and ask to join the group. The organiser has your number
          and lets you in.
        </p>
        <a
          className="btn btn-main mt-4"
          href={m.joinUrl}
          target="_blank"
          rel="noreferrer"
          data-testid="join-group"
        >
          Ask to join in WhatsApp
        </a>
        <p className="mt-4 text-soft">This page changes when you are in. You can also close it.</p>
      </>
    ) : (
      <p>Your payment is confirmed. The organiser adds you by hand, so it can take a little while.</p>
    ),
    left: (
      <>
        <p>
          {m?.autoRenew && m.paidThrough ? (
            <>
              Your membership still runs, and renews on <LocalTime at={m.paidThrough} />. Come back in, or
              turn off renewal below.
            </>
          ) : m?.removeAt ? (
            <>
              Your membership runs until <LocalTime at={m.removeAt} />. Until then you can come back at any
              time.
            </>
          ) : (
            "Your place is still yours. You can come back at any time."
          )}
        </p>
        <div className="mt-4">{tryAgain("Come back in")}</div>
      </>
    ),
    problem: (
      <>
        <p className="font-semibold" data-testid="access-problem">
          {m?.accessError}
        </p>
        <div className="mt-4">
          {problemFix(fixFor(m?.accessErrorCode ?? null, c.platform), c, signIn, tryAgain)}
        </div>
        <p className="mt-4">
          Your payment is safe. We keep trying on our own, and your paid time stays yours.
        </p>
      </>
    ),
    inside: discord ? (
      <a className="btn btn-main" href={discord} target="_blank" rel="noreferrer" data-testid="open-discord">
        Open Discord
      </a>
    ) : c.inviteLink ? (
      <a
        className="btn btn-main"
        href={c.inviteLink}
        target="_blank"
        rel="noreferrer"
        data-testid="open-whatsapp"
      >
        Open the group
      </a>
    ) : (
      <p>You can use the group now.</p>
    ),
    ended: (
      <>
        <p data-testid="ended-because">{endedBecause(m?.desiredReason, c.supportContact !== null)}</p>
        <Link className="btn btn-main mt-4" href={joinPage} data-testid="buy-again">
          Buy again
        </Link>
      </>
    ),
    blocked: (
      <p>{`The organiser does not let this account in. ${c.supportContact ? "You can contact them about it." : ""}`}</p>
    ),
    paused: (
      <p>
        The organiser has paused the community for now. You are let in as soon as they open it again. Your
        payment is safe.
      </p>
    ),
  };
  return (
    <section className="mt-1" data-testid="member-state" data-state={state} aria-labelledby="state-title">
      <h2 id="state-title" className="text-title flex items-center gap-3 font-bold">
        {TITLES[state]}
        {(state === "checking" || state === "adding") && (
          <span className="busy-dot">
            <Light state="half" />
          </span>
        )}
      </h2>
      <div className="mt-4">{body[state]}</div>
    </section>
  );
}

/** The true reason. Somebody who was removed must not read that their time ran out. */
function endedBecause(reason: string | undefined, contact: boolean): string {
  const ask = contact ? " You can ask them about it, or about a refund. Their contact is below." : "";
  switch (reason) {
    case "revoked":
      return `The organiser ended your membership. You are not charged again.${ask}`;
    case "refunded":
      return "Your payment was returned, so your access ended with it.";
    case "disputed":
      return "Your bank is looking into a payment of yours, so your access is paused until that is settled.";
    case "renewal_failed":
      return "Your renewal was not paid, so your access ended. Buy again and you are back in within moments.";
    default:
      return "Your paid time is over. Buy again and you are back in within moments.";
  }
}

function problemFix(
  fix: "sign_in" | "leave_server" | "contact",
  c: CommunityRow,
  signIn: ReactNode,
  tryAgain: (label: string) => ReactNode,
): ReactNode {
  switch (fix) {
    case "sign_in":
      return signIn;
    case "leave_server":
      return tryAgain("I left a server, try again");
    case "contact":
      return (
        <>
          <p className="mb-3">
            {c.supportContact ? (
              <>
                If it does not work soon, contact the organiser: <Contact value={c.supportContact} />
              </>
            ) : (
              "The organiser has been told. If it does not work soon, please ask them."
            )}
          </p>
          {tryAgain("Try again")}
        </>
      );
  }
}

function Details({
  ctx,
  c,
  view,
  joinPage,
}: {
  ctx: Ctx;
  c: CommunityRow;
  view: StatusView;
  joinPage: string;
}) {
  const own = view.own;
  if (!own) return null;
  const { membership: m, plan } = own;
  const now = ctx.now();
  const running = m.desired === "in";
  const renews = m.autoRenew && !m.lastRenewalError && m.paidThrough !== null;
  const price =
    m.priceMinor && m.priceCurrency && m.planKind && m.periodUnit && m.periodCount
      ? `${formatMoney(m.priceMinor, m.priceCurrency)} ${planLabel({ kind: m.planKind, periodUnit: m.periodUnit, periodCount: m.periodCount })}`
      : null;
  // A free place ends no payment by itself, so say it is free only when nothing is charged any more.
  const free = m.desiredReason === "exempt" && !m.autoRenew;
  const values = { slug: c.slug };
  if (!running) return null;
  return (
    <section className="mt-4 space-y-5" aria-labelledby="details-title">
      <h2 id="details-title" className="text-xl font-bold">
        Your membership
      </h2>
      {m.lastRenewalError && (
        <Notice tone="stop" title="Your last payment did not go through" testId="payment-problem">
          <p>
            {m.lastRenewalError}
            {m.removeAt && (
              <>
                {" "}
                Your access ends <LocalTime at={m.removeAt} now={now} />, unless you fix it before.
              </>
            )}
          </p>
          {m.paymentUpdateUrl ? (
            <a
              className="btn btn-main mt-3"
              href={m.paymentUpdateUrl}
              rel="noreferrer"
              data-testid="fix-payment"
            >
              Fix payment
            </a>
          ) : (
            <Link className="btn btn-main mt-3" href={joinPage} data-testid="fix-payment">
              Pay again
            </Link>
          )}
        </Notice>
      )}
      <PaidTimeLine
        from={m.accessGrantedAt ?? m.createdAt}
        until={renews ? m.paidThrough : m.removeAt}
        now={now}
        renews={renews}
        local
      />
      <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
        <Fact
          label="Plan"
          value={
            free
              ? "Free place from the organiser"
              : [plan?.name, price].filter(Boolean).join(", ") || "A place from the organiser"
          }
        />
        {renews ? (
          <Fact label="Renews" value={m.paidThrough && <LocalTime at={m.paidThrough} />} testId="renews-at" />
        ) : (
          <Fact
            label="Access ends"
            value={m.removeAt ? <LocalTime at={m.removeAt} /> : "No end date"}
            testId="ends-at"
          />
        )}
      </dl>
      {m.autoRenew ? (
        <Confirm
          trigger="Turn off renewal"
          title="Turn off renewal?"
          confirm="Turn off renewal"
          action={setRenewalAction}
          values={{ ...values, on: "false" }}
          testId="renewal-off"
        >
          <p>
            You are not charged again.
            {m.removeAt && !m.lastRenewalError && m.paidThrough && (
              <>
                {" "}
                You stay inside until <LocalTime at={m.paidThrough} />, and then your access ends.
              </>
            )}
          </p>
        </Confirm>
      ) : free ? (
        <p data-testid="free-place">You are not charged.</p>
      ) : m.planKind === "renewing" && !m.billingEndRequestedAt && m.paidThrough && m.paidThrough > now ? (
        <ActionForm action={setRenewalAction} values={{ ...values, on: "true" }}>
          <p className="mb-3">
            Renewal is off. You are not charged again, and your access ends on the date above.
          </p>
          <Submit tone="plain" testId="renewal-on">
            Turn renewal on again
          </Submit>
        </ActionForm>
      ) : m.removeAt && view.again !== "waiting" ? (
        <p>
          This does not renew. To stay longer,{" "}
          <Link className="link" href={joinPage} data-testid="buy-more">
            choose a plan
          </Link>{" "}
          before it ends.
        </p>
      ) : null}
    </section>
  );
}

function Fact({ label, value, testId }: { label: string; value: ReactNode; testId?: string }) {
  return (
    <div>
      <dt className="text-soft">{label}</dt>
      <dd className="font-semibold" data-testid={testId}>
        {value}
      </dd>
    </div>
  );
}
