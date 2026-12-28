import Link from "next/link";
import { Month } from "@/components/month.tsx";
import { appName, NavLink, Shell } from "@/components/shell.tsx";
import { getCtx } from "@/lib/runtime.ts";

const STEPS = [
  {
    title: "Connect your community",
    text: "Add the bot to your Discord server, make your own Telegram bot, or paste your WhatsApp group link. We check that the bot has the rights it needs.",
  },
  {
    title: "Set your price",
    text: "Monthly, yearly or a one-time pass. Money goes straight to your own Stripe or Paystack account, or arrives as Stars in your Telegram bot.",
  },
  {
    title: "Share your join link",
    text: "People pay and get in. When their time ends, they are taken out. You see everybody on one page.",
  },
];

const PLATFORMS = [
  {
    name: "Discord",
    pay: "Card and local payment methods, through your Stripe or Paystack account",
    enter: "Added to your server right after paying",
    leave: "Removed, or loses the paid role. You choose",
  },
  {
    name: "Telegram",
    pay: "Telegram Stars, inside Telegram",
    enter: "Taps one button. Only the account that paid is let in",
    leave: "Removed from the group or channel",
  },
  {
    name: "WhatsApp",
    pay: "Card and local payment methods, through your Stripe or Paystack account",
    enter: "You let them in. We give you the list",
    leave: "You remove them. We give you the list and keep reminding you",
  },
];

const CASES = [
  {
    when: "A payment fails",
    answer:
      "We try again and send the member a link to fix it. They keep access for the extra time you set, from 1 to 7 days.",
  },
  {
    when: "Somebody cancels",
    answer: "They stay until the time they paid for is over. They are not charged again.",
  },
  { when: "You give a refund", answer: "Access ends at once." },
  {
    when: "Somebody gets in another way",
    answer:
      "A regular check compares who is inside with who has paid. If a check would remove unusually many people, it stops and asks you first.",
  },
  { when: "A payment arrives late", answer: "The member is let back in, without you doing anything." },
];

/** Only says something about our fee when there is one. */
async function trialDays(): Promise<number | null> {
  try {
    const ctx = await getCtx();
    return ctx.platformBilling ? ctx.config.TRIAL_DAYS : null;
  } catch {
    return null;
  }
}

export default async function Home() {
  const trial = await trialDays();
  const start = (
    <Link href="/dashboard" className="btn btn-main min-h-12 px-6 text-lg" data-testid="start">
      Start your community
    </Link>
  );
  return (
    <Shell
      nav={
        <NavLink href="/login" testId="nav-login">
          Sign in
        </NavLink>
      }
    >
      <div className="mt-6 grid items-end gap-8 sm:mt-12 lg:grid-cols-[8fr_5fr]">
        <h1 className="text-display font-extrabold leading-[1.02] tracking-[-0.03em]">
          They pay, they’re in.
          <br />
          It ends, they’re out.
        </h1>
        <div>
          <p className="text-lg">
            {appName()} runs the door of your paid Discord, Telegram or WhatsApp community. It takes the
            payment, lets the member in, and keeps checking that the people inside are the people who paid.
          </p>
          <div className="mt-6">{start}</div>
          {trial ? (
            <p className="mt-3 text-soft">Free for the first {trial} days, then a flat monthly fee.</p>
          ) : null}
        </div>
      </div>

      <Month />

      <section className="mt-20">
        <h2 className="text-title font-bold">Set up in three steps</h2>
        <ol className="mt-6 grid gap-8 md:grid-cols-3">
          {STEPS.map((step, i) => (
            <li key={step.title} className="border-t-2 border-ink pt-4">
              <h3 className="text-xl font-bold">
                {i + 1}. {step.title}
              </h3>
              <p className="mt-2">{step.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="mt-20">
        <h2 className="text-title font-bold">What each platform allows</h2>
        <p className="mt-2 max-w-2xl">
          Discord and Telegram work on their own. WhatsApp does not let any tool add people to a normal group,
          so there the last tap is yours.
        </p>
        <div className="room mt-6 divide-y divide-line">
          {PLATFORMS.map((p) => (
            <div key={p.name} className="grid gap-4 p-5 md:grid-cols-[8rem_1fr_1fr_1fr]">
              <h3 className="text-xl font-bold">{p.name}</h3>
              <dl className="contents">
                <div>
                  <dt className="font-semibold text-soft">How they pay</dt>
                  <dd>{p.pay}</dd>
                </div>
                <div>
                  <dt className="font-semibold text-soft">Getting in</dt>
                  <dd>{p.enter}</dd>
                </div>
                <div>
                  <dt className="font-semibold text-soft">Going out</dt>
                  <dd>{p.leave}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>
      </section>

      <section className="mt-20 grid gap-8 lg:grid-cols-[2fr_3fr]">
        <h2 className="text-title font-bold">When things do not go to plan</h2>
        <dl className="space-y-5">
          {CASES.map((c) => (
            <div key={c.when}>
              <dt className="text-lg font-bold">{c.when}</dt>
              <dd className="mt-1 max-w-xl">{c.answer}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="mt-20 rounded-room bg-lamp p-6 text-lamp-ink sm:p-10">
        <h2 className="text-title max-w-xl font-bold">Already have members? Bring them along.</h2>
        <p className="mt-3 max-w-xl text-lg">
          Upload your current list with the date each person has paid until. They keep their time, and you
          look at the list before anybody is removed.
        </p>
        <Link
          href="/dashboard"
          className="btn mt-6 min-h-12 bg-lamp-ink px-6 text-lg text-white"
          data-testid="start-bottom"
        >
          Start your community
        </Link>
      </section>
    </Shell>
  );
}
