import { formatMoney, STAR_IN_USD, TemporaryError } from "@rho/core";
import {
  type CommunityRow,
  type CreatorRow,
  type Ctx,
  canCheckPhones,
  getCommunityBot,
  getSetup,
  HEALTH_WARNINGS,
  listOpenInvites,
  type SetupStep,
} from "@rho/engine";
import Link from "next/link";
import type { ReactNode } from "react";
import {
  checkHealthAction,
  connectWhatsAppAction,
  deleteInviteAction,
  goLiveAction,
  saveSupportAction,
  setPausedAction,
  telegramLinkAction,
} from "@/app/dashboard/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { CopyLink } from "@/components/copy.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { RefreshEvery } from "@/components/live.tsx";
import { PaymentAccounts } from "@/components/payment-accounts.tsx";
import { Field, Light, Notice, PageTitle, When } from "@/components/ui.tsx";
import { PLACE_NAME } from "@/lib/history.ts";
import { first } from "@/lib/input.ts";
import { joinLink } from "@/lib/links.ts";
import { readNote } from "@/lib/note.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Setup" };
type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function Setup({ params, searchParams }: Props) {
  const { creator, community: c } = await requireCommunity((await params).id, "/setup");
  const ctx = await getCtx();
  const q = await searchParams;
  const [{ steps, ready }, note, link] = await Promise.all([
    getSetup(ctx, creator.id, c.id),
    readNote(first(q.note)),
    joinLink(ctx, c),
  ]);
  const next = steps.find((s) => !s.done);
  const body: Record<SetupStep["key"], ReactNode> = {
    connect: <Connect ctx={ctx} creator={creator} c={c} />,
    health: <Health ctx={ctx} creator={creator} c={c} />,
    payments:
      c.platform === "telegram" ? (
        <p>Your bot is connected, but it cannot take Stars yet. Please check its rights again above.</p>
      ) : (
        <PaymentAccounts ctx={ctx} creatorId={creator.id} community={c} />
      ),
    plan: (
      <>
        {c.platform === "telegram" && (
          <div className="mb-4 max-w-xl space-y-3" data-testid="stars-money">
            <p>Members pay with Telegram Stars, inside your bot. There is no payment account to connect.</p>
            <p>
              You turn Stars into money yourself, through Telegram’s partner Fragment. You need at least 1,000
              Stars, and new Stars can take up to 21 days before you can use them. Telegram pays about{" "}
              {formatMoney(1000 * STAR_IN_USD * 100, "USD")} for 1,000 Stars, and it can change that.{" "}
              <a
                className="link"
                href="https://telegram.org/tos/bot-developers"
                target="_blank"
                rel="noreferrer"
              >
                Telegram’s terms
              </a>
            </p>
          </div>
        )}
        <Link className="btn btn-plain" href={`/dashboard/c/${c.id}/plans`} data-testid="setup-plans">
          {steps.find((s) => s.key === "plan")?.done ? "See plans" : "Add a plan"}
        </Link>
      </>
    ),
    support: (
      <ActionForm action={saveSupportAction} values={{ community: c.id }} className="max-w-md space-y-4">
        <Field label="Contact for members" name="support" hint="An email address, a username or a link.">
          {({ id, describedBy }) => (
            <input
              id={id}
              name="support"
              required
              maxLength={200}
              defaultValue={c.supportContact ?? ""}
              aria-describedby={describedBy}
              className="field"
              data-testid="support-contact"
            />
          )}
        </Field>
        <Submit tone="plain" testId="support-save">
          Save contact
        </Submit>
      </ActionForm>
    ),
  };
  return (
    <>
      <PageTitle>Setup</PageTitle>
      {note && (
        <div className="mb-6">
          <Notice tone="stop" testId="setup-note">
            {note}
          </Notice>
        </div>
      )}
      {first(q.stripe) === "failed" && (
        <div className="mb-6">
          <Notice tone="stop">Stripe did not answer as expected. Please try again below.</Notice>
        </div>
      )}

      <div
        className={`max-w-3xl rounded-room p-5 sm:p-6 ${c.status === "active" ? "bg-lamp text-lamp-ink" : "border border-line bg-room"}`}
        data-testid="go-live-panel"
        data-status={c.status}
      >
        {c.status === "active" ? (
          <>
            <p className="text-xl font-bold">Your community is open</p>
            {link && (
              <p className="mt-2 flex flex-wrap items-center gap-3">
                <span className="break-all font-medium" data-testid="join-link">
                  {link}
                </span>
                <CopyLink value={link} label="Copy join link" />
              </p>
            )}
            <div className="mt-4">
              <Confirm
                trigger="Pause"
                title={`Pause ${c.name}?`}
                confirm="Pause"
                tone="main"
                action={setPausedAction}
                values={{ community: c.id, paused: "true" }}
                testId="pause"
              >
                <p>
                  While it is paused, nobody can join and nobody is added or removed. Renewals keep being
                  charged. People whose time ends are removed when you open it again.
                </p>
              </Confirm>
            </div>
          </>
        ) : c.status === "paused" ? (
          <>
            <p className="text-xl font-bold">Paused</p>
            <p className="mt-1">Nobody can join, and nobody is added or removed.</p>
            <ActionForm
              action={setPausedAction}
              values={{ community: c.id, paused: "false" }}
              className="mt-4"
            >
              <Submit testId="resume">Open again</Submit>
            </ActionForm>
          </>
        ) : (
          <>
            <p className="text-xl font-bold">
              {ready
                ? "Everything is ready"
                : `${steps.filter((s) => s.done).length} of ${steps.length} steps done`}
            </p>
            <p className="mt-1 text-soft">
              {ready
                ? `Open the community, and people can join with your link.${c.platform === "whatsapp" ? "" : " Your first member check runs right after. It only makes a list and removes nobody."}`
                : "When all steps are done, you can open the community."}
            </p>
            {ready ? (
              <ActionForm action={goLiveAction} values={{ community: c.id }} className="mt-4">
                <Submit busy="Checking everything…" testId="go-live">
                  Open the community
                </Submit>
              </ActionForm>
            ) : (
              next && (
                <a className="btn btn-main mt-4" href={`#step-${next.key}`} data-testid="next-step">
                  Next: {next.title.charAt(0).toLowerCase() + next.title.slice(1)}
                </a>
              )
            )}
          </>
        )}
      </div>

      <ol className="mt-8 max-w-3xl divide-y divide-line border-y border-line">
        {steps.map((step) => (
          <li
            key={step.key}
            id={`step-${step.key}`}
            className="scroll-mt-4 py-6"
            data-testid={`step-${step.key}`}
            data-done={step.done}
          >
            <h2 className="flex items-center gap-3 text-xl font-bold">
              <Light state={step.done ? "on" : "off"} />
              {step.title}
              <span className="sr-only">{step.done ? " (done)" : " (not done yet)"}</span>
            </h2>
            <div className="mt-3 sm:pl-7">{body[step.key]}</div>
          </li>
        ))}
      </ol>
    </>
  );
}

async function Connect({ ctx, creator, c }: { ctx: Ctx; creator: CreatorRow; c: CommunityRow }) {
  if (c.platform === "discord") {
    if (!ctx.discordOAuth || !ctx.discord)
      return (
        <p className="text-soft">Discord is not set up on this server yet. Ask the person who runs it.</p>
      );
    const href = `/api/auth/discord/start?flow=server&community=${c.id}`;
    return c.externalId ? (
      <>
        <p>Your server is connected, and it has a “Paid member” role.</p>
        <p className="mt-2">
          <a className="link" href={href} data-testid="discord-reconnect">
            Add the bot again
          </a>{" "}
          if it was removed from the server.
        </p>
      </>
    ) : (
      <>
        <p>
          Choose your server in Discord. You need to own it, or have the Manage Server right. The bot asks to
          create invites, manage roles and kick members, and for nothing else.
        </p>
        <a className="btn btn-main mt-4" href={href} data-testid="discord-connect">
          Add the bot to my server
        </a>
      </>
    );
  }

  if (c.platform === "whatsapp") {
    return (
      <ActionForm
        action={connectWhatsAppAction}
        values={{ community: c.id }}
        className="max-w-md space-y-4"
        testId="whatsapp-form"
      >
        <p>
          In WhatsApp, open the group info and turn on “Approve new members”. Then nobody gets in without you.
        </p>
        <Field label="Group name" name="groupName">
          {({ id }) => (
            <input
              id={id}
              name="groupName"
              required
              maxLength={80}
              defaultValue={c.name}
              className="field"
              data-testid="whatsapp-name"
            />
          )}
        </Field>
        <Field
          label="Invite link"
          name="inviteLink"
          hint="In the group info, choose Invite via link, then Copy link."
        >
          {({ id, describedBy }) => (
            <input
              id={id}
              name="inviteLink"
              type="url"
              required
              defaultValue={c.inviteLink ?? ""}
              placeholder="https://chat.whatsapp.com/…"
              aria-describedby={describedBy}
              className="field"
              data-testid="whatsapp-link"
            />
          )}
        </Field>
        <Submit tone={c.externalId ? "plain" : "main"} testId="whatsapp-save">
          Save group
        </Submit>
      </ActionForm>
    );
  }

  const bot = await getCommunityBot(ctx, c);
  if (!creator.telegramUserId)
    return (
      <>
        <p>First connect your own Telegram account. Our bot then helps you make a bot that belongs to you.</p>
        <ActionForm action={telegramLinkAction} className="mt-4">
          <Submit testId="telegram-link">Get my Telegram link</Submit>
        </ActionForm>
        <RefreshEvery seconds={5} />
      </>
    );
  if (!bot)
    return (
      <>
        <p>
          Your Telegram account is connected. Now make your own bot: open our bot, choose “Create my bot”, and
          confirm in Telegram.
        </p>
        {ctx.config.TELEGRAM_BOT_USERNAME && (
          <a
            className="btn btn-main mt-4"
            href={ctx.telegram.botLink(ctx.config.TELEGRAM_BOT_USERNAME)}
            target="_blank"
            rel="noreferrer"
            data-testid="telegram-open-main"
          >
            Open our bot
          </a>
        )}
        <RefreshEvery seconds={5} />
      </>
    );
  if (!c.externalId)
    return (
      <>
        <p>
          Your bot <span className="font-bold">@{bot.username}</span> is ready. Add it to a private group or
          channel as an admin that can add and ban users.
        </p>
        <p className="mt-4 flex flex-wrap gap-3">
          <a
            className="btn btn-main"
            href={bot.addToGroupUrl}
            target="_blank"
            rel="noreferrer"
            data-testid="telegram-add-group"
          >
            Add to a group
          </a>
          <a
            className="btn btn-plain"
            href={bot.addToChannelUrl}
            target="_blank"
            rel="noreferrer"
            data-testid="telegram-add-channel"
          >
            Add to a channel
          </a>
        </p>
        <RefreshEvery seconds={5} />
      </>
    );
  return (
    <p>
      Connected through your bot <span className="font-bold">@{bot.username}</span>.{" "}
      {c.inviteLink
        ? "It made its own join link. Please turn off all older invite links in Telegram, because they let anybody in."
        : "It still has to make a join link. Check that it may add users."}
    </p>
  );
}

async function Health({ ctx, creator, c }: { ctx: Ctx; creator: CreatorRow; c: CommunityRow }) {
  if (!c.externalId) return <p className="text-soft">Comes after the first step.</p>;
  const isKick = c.platform === "discord" && c.removalStyle === "kick";
  let silent = false;
  const invites = isKick
    ? await listOpenInvites(ctx, creator.id, c.id).catch((err) => {
        if (!(err instanceof TemporaryError)) throw err;
        silent = true;
        return null;
      })
    : null;
  const real = c.healthProblems.filter((p) => !HEALTH_WARNINGS.has(p.code));
  // The list below, or the advice to do it by hand, already covers open invites.
  const hints = c.healthProblems.filter(
    (p) => HEALTH_WARNINGS.has(p.code) && p.code !== "open_invites" && p.code !== "invites_unchecked",
  );
  return (
    <div className="space-y-5">
      {real.map((p) => (
        <Notice key={p.code} tone="stop" title={p.message} testId={`problem-${p.code}`}>
          {p.fix}
        </Notice>
      ))}
      {real.length === 0 && (
        <p>
          {c.platform === "whatsapp"
            ? canCheckPhones(ctx)
              ? "They send us a ready-made message from their own WhatsApp. That way nobody joins with somebody else’s number."
              : "Nobody can join yet. This service has no WhatsApp Business number, which only the people who run it can connect. Please ask them."
            : `The bot can do everything it needs in your ${PLACE_NAME[c.platform]}.`}
        </p>
      )}
      {hints.map((p) => (
        <Notice key={p.code} title={p.message} testId={`hint-${p.code}`}>
          {p.fix}
        </Notice>
      ))}

      {silent && (
        <Notice title="Discord is not answering right now" testId="invites-silent">
          So we cannot show your open invite links. Everything else on this page works. Look again in a few
          minutes.
        </Notice>
      )}
      {isKick && invites === null && !silent && (
        <Notice title="Close your open invite links" testId="invites-by-hand">
          Anybody with an old invite link can come in without paying. In Discord, open Server Settings, then
          Invites, and delete them all. The bot does not need any of them.
        </Notice>
      )}
      {isKick && invites && invites.length > 0 && (
        <div data-testid="invites">
          <p className="font-bold">Open invite links</p>
          <p className="text-soft">
            Anybody with one of these can come in without paying. Please delete them.
          </p>
          <ul className="mt-2 divide-y divide-line border-y border-line">
            {invites.map((i) => (
              <li key={i.code} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0">
                  <p className="break-all font-semibold">{i.url}</p>
                  <p className="text-[0.9375rem] text-soft">
                    {[
                      i.channelName ? `#${i.channelName}` : null,
                      i.createdBy ? `made by ${i.createdBy}` : null,
                      i.uses !== null ? `used ${i.uses} ${i.uses === 1 ? "time" : "times"}` : null,
                      i.expiresAt ? null : "never ends",
                    ]
                      .filter(Boolean)
                      .join(", ")}
                    {i.expiresAt && (
                      <>
                        . Ends <When at={i.expiresAt} />
                      </>
                    )}
                  </p>
                </div>
                <ActionForm action={deleteInviteAction} values={{ community: c.id, code: i.code }}>
                  <Submit small tone="plain" busy="Deleting…" testId="invite-delete">
                    Delete
                  </Submit>
                </ActionForm>
              </li>
            ))}
          </ul>
        </div>
      )}

      {c.platform !== "whatsapp" && (
        <ActionForm action={checkHealthAction} values={{ community: c.id }}>
          <Submit small tone="plain" busy="Checking…" testId="health-check">
            Check again
          </Submit>
          {c.healthCheckedAt && (
            <span className="ml-3 text-[0.9375rem] text-soft">
              Last checked <When at={c.healthCheckedAt} />
            </span>
          )}
        </ActionForm>
      )}
    </div>
  );
}
