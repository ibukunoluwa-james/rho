import { formatMoney } from "@rho/core";
import {
  type CommunityRow,
  type Ctx,
  findCommunityBySlug,
  findOwnMembership,
  getOpenState,
  type OpenState,
  type PlanRow,
  planLabel,
  refusePurchase,
} from "@rho/engine";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { checkoutAction } from "@/app/join/actions.ts";
import { ActionForm, Submit } from "@/components/form.tsx";
import { MemberSignIn, SignedInAs } from "@/components/member/sign-in.tsx";
import { Shell } from "@/components/shell.tsx";
import { Field, Notice } from "@/components/ui.tsx";
import { COUNTRIES } from "@/lib/countries.ts";
import { PLACE_NAME, PLATFORM_NAME } from "@/lib/history.ts";
import { first } from "@/lib/input.ts";
import { joinLink } from "@/lib/links.ts";
import { readNote } from "@/lib/note.ts";
import { getCtx } from "@/lib/runtime.ts";
import { currentMember } from "@/lib/session.ts";

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const load = cache(
  async (slug: string): Promise<CommunityRow> =>
    (await findCommunityBySlug(await getCtx(), slug)) ?? notFound(),
);

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const c = await load((await params).slug);
  return { title: `Join ${c.name}`, description: c.description?.slice(0, 160) };
}

export default async function Join({ params, searchParams }: Props) {
  const c = await load((await params).slug);
  const q = await searchParams;
  const ctx = await getCtx();
  const [open, note] = await Promise.all([getOpenState(ctx, c), readNote(first(q.note))]);
  const message =
    note ??
    (first(q.payment) === "canceled"
      ? "You did not finish paying. Nothing was charged."
      : first(q.signin) === "canceled"
        ? "You did not finish signing in with Discord. Nothing was changed."
        : null);
  return (
    <Shell narrow>
      <p className="mt-4 text-soft">{`A paid ${PLATFORM_NAME[c.platform]} ${PLACE_NAME[c.platform]}`}</p>
      <h1 className="text-title break-words font-bold" data-testid="join-name">
        {c.name}
      </h1>
      {c.description && <p className="mt-3 whitespace-pre-line break-words text-lg">{c.description}</p>}
      {message && (
        <div className="mt-6">
          <Notice testId="join-note">{message}</Notice>
        </div>
      )}
      {c.platform === "telegram" ? (
        <TelegramJoin ctx={ctx} c={c} open={open} />
      ) : (
        <WebJoin ctx={ctx} c={c} platform={c.platform} open={open} />
      )}
      <Terms c={c} />
    </Shell>
  );
}

/** Telegram allows sales only inside Telegram, so this page never offers a payment. */
async function TelegramJoin({ ctx, c, open }: { ctx: Ctx; c: CommunityRow; open: OpenState }) {
  const link = await joinLink(ctx, c);
  if (!open.open || !link)
    return <Closed c={c} message={open.message ?? "This community is not open yet."} />;
  return (
    <div className="room mt-8 p-5 sm:p-6">
      <p>You choose a plan, pay with Telegram Stars and join, all inside Telegram.</p>
      <a
        className="btn btn-main mt-4"
        href={link}
        target="_blank"
        rel="noreferrer"
        data-testid="open-telegram"
      >
        Open in Telegram
      </a>
    </div>
  );
}

async function WebJoin({
  ctx,
  c,
  platform,
  open,
}: {
  ctx: Ctx;
  c: CommunityRow;
  platform: "discord" | "whatsapp";
  open: OpenState;
}) {
  const session = await currentMember();
  const me = session?.identity.platform === c.platform ? session : null;
  const own = me ? await findOwnMembership(ctx, c.id, me.identity.id) : null;
  const m = own?.membership ?? null;
  const here = `/join/${c.slug}`;
  const statusLink = m && (m.desired === "in" || m.banned) && (
    <div className="mt-8">
      <Notice
        tone={m.banned ? "calm" : "lit"}
        title={m.banned ? "You cannot join this community" : "You already have a place here"}
      >
        <Link className="font-semibold underline" href={`${here}/status`} data-testid="go-status">
          See your membership
        </Link>
      </Notice>
    </div>
  );
  if (m?.banned) return statusLink;
  if (!open.open)
    return (
      <>
        {statusLink}
        <Closed c={c} message={open.message ?? "This community is not open yet."} />
      </>
    );

  // Somebody with running time can only buy what does not clash with it.
  const now = ctx.now();
  const plans = open.plans.filter(
    (p) => !m || refusePurchase({ ...m, authorizationEnc: null }, p, now) === null,
  );
  if (plans.length === 0)
    return statusLink || <Closed c={c} message="There is no plan you can buy right now." />;

  if (!me)
    return (
      <>
        <section className="mt-8" aria-labelledby="plans">
          <h2 id="plans" className="text-xl font-bold">
            {plans.length === 1 ? "What it costs" : "Plans"}
          </h2>
          <ul className="room mt-3 divide-y divide-line">
            {plans.map((p) => (
              <li key={p.id} className="p-4" data-testid="join-plan">
                <PlanText plan={p} />
              </li>
            ))}
          </ul>
        </section>
        <section className="mt-8" aria-labelledby="start">
          <h2 id="start" className="text-xl font-bold">
            {platform === "discord"
              ? "First, tell us which Discord account is yours"
              : "First, confirm your WhatsApp number"}
          </h2>
          <div className="mt-3">
            <MemberSignIn
              platform={platform}
              slug={c.slug}
              discordHref={`/api/auth/discord/start?flow=join&slug=${encodeURIComponent(c.slug)}`}
              discordReady={ctx.discordOAuth !== undefined}
            />
          </div>
        </section>
      </>
    );

  return (
    <>
      {statusLink}
      <div className="mt-8">
        <SignedInAs name={me.identity.username ?? me.identity.externalUserId} back={here} />
      </div>
      <ActionForm
        action={checkoutAction}
        values={{ slug: c.slug }}
        className="mt-4 space-y-6"
        testId="checkout-form"
      >
        <fieldset>
          <legend className="text-xl font-bold">{plans.length === 1 ? "Your plan" : "Choose a plan"}</legend>
          <div className="mt-3 grid gap-2">
            {plans.map((p, i) => (
              <label
                key={p.id}
                className="flex gap-3 rounded-control border border-edge bg-room p-4 has-checked:border-ink has-checked:bg-glow"
                data-testid="plan-choice"
              >
                <input
                  type="radio"
                  name="plan"
                  value={p.id}
                  required
                  defaultChecked={i === 0}
                  className="choice"
                />
                <PlanText plan={p} />
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="space-y-4">
          <legend className="text-xl font-bold">Your details</legend>
          <Field label="Name" name="name">
            {({ id }) => (
              <input
                id={id}
                name="name"
                autoComplete="name"
                required
                maxLength={80}
                defaultValue={me.member.name ?? ""}
                className="field"
                data-testid="join-name-field"
              />
            )}
          </Field>
          <Field
            label="Email address"
            name="email"
            hint="For your receipt, and to warn you before your access ends."
          >
            {({ id, describedBy }) => (
              <input
                id={id}
                name="email"
                type="email"
                autoComplete="email"
                required
                defaultValue={me.member.email ?? ""}
                aria-describedby={describedBy}
                className="field"
                data-testid="join-email"
              />
            )}
          </Field>
          <Field label="Country" name="country">
            {({ id }) => (
              <select
                id={id}
                name="country"
                autoComplete="country"
                required
                defaultValue={me.member.country ?? ""}
                className="field"
                data-testid="join-country"
              >
                <option value="" disabled>
                  Choose your country
                </option>
                {COUNTRIES.map((x) => (
                  <option key={x.code} value={x.code}>
                    {x.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </fieldset>
        <label className="flex gap-3">
          <input type="checkbox" name="agreed" required className="choice" data-testid="join-agree" />
          <span>
            I agree to the{" "}
            <a className="link" href="#terms">
              terms below
            </a>
            , and that the organiser of {c.name} gets my name, email address and country.
          </span>
        </label>
        <Submit busy="Opening the payment page…" testId="join-pay">
          Continue to payment
        </Submit>
      </ActionForm>
    </>
  );
}

function PlanText({ plan: p }: { plan: PlanRow }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="flex flex-wrap items-baseline justify-between gap-x-4">
        <span className="font-bold">{p.name}</span>
        <span className="font-semibold">{`${formatMoney(p.amountMinor, p.currency)} ${planLabel(p)}`}</span>
      </span>
      {p.description && <span className="mt-1 block break-words">{p.description}</span>}
      <span className="mt-1 block text-[0.9375rem] text-soft">
        {p.kind === "renewing"
          ? "Renews on its own until you turn it off."
          : "You pay once. It ends by itself."}
      </span>
    </span>
  );
}

function Closed({ c, message }: { c: CommunityRow; message: string }) {
  return (
    <div className="mt-8" data-testid="join-closed">
      <Notice title={message}>
        {c.supportContact
          ? `Questions? Contact the organiser: ${c.supportContact}`
          : "Please ask the person who sent you this link."}
      </Notice>
    </div>
  );
}

function Terms({ c }: { c: CommunityRow }) {
  return (
    <section id="terms" className="mt-12 border-t border-line pt-6" aria-labelledby="terms-title">
      <h2 id="terms-title" className="text-xl font-bold">
        Terms
      </h2>
      <ul className="mt-3 list-disc space-y-1.5 pl-5">
        <li>Your payment goes to the organiser of this community, who also decides about refunds.</li>
        <li>
          You are inside for as long as you have paid. When your paid time ends, your access ends too, without
          anybody pressing a button.
        </li>
        <li>{`If a renewal payment fails, you have ${c.renewalWindowHours} hours to fix it before your access ends.`}</li>
        <li>You can turn off renewal at any time and keep the time you paid for.</li>
        {c.platform === "whatsapp" && (
          <li>The organiser lets you in and removes you by hand, so both can take a little while.</li>
        )}
      </ul>
      {c.termsText && (
        <div className="mt-4">
          <h3 className="font-bold">From the organiser</h3>
          <p className="mt-1 whitespace-pre-line break-words" data-testid="join-terms">
            {c.termsText}
          </p>
        </div>
      )}
      {c.supportContact && (
        <p className="mt-4 text-soft">Questions? Contact the organiser: {c.supportContact}</p>
      )}
    </section>
  );
}
