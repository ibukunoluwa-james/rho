import { DAY } from "@rho/core";
import { formatDate, type MemberStatusLabel } from "@rho/engine";
import Link from "next/link";
import type { ReactNode } from "react";
import { Wrong } from "@/components/form.tsx";
import { LocalDay } from "@/components/local-time.tsx";
import { away } from "@/lib/activity.ts";

/** The name of the product, with its Greek letter drawn as an open door. */
export function Brand({ name, href = "/" }: { name: string; href?: string }) {
  return (
    <Link href={href} className="inline-flex min-h-11 items-center gap-2 text-xl font-bold">
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="6" className="fill-[#17233a] [.night_&]:fill-[#2a3b57]" />
        <path
          d="M11 27V14.5a6 6 0 1 1 6 6h-1.5"
          fill="none"
          stroke="#ffd23f"
          strokeWidth="3.6"
          strokeLinecap="round"
        />
      </svg>
      {name}
    </Link>
  );
}

/** Date and time with the zone written out, the same everywhere in the product. */
export function When({ at }: { at: Date }) {
  return <time dateTime={at.toISOString()}>{formatDate(at)}</time>;
}

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
/** Only the day, for tables whose heading already says UTC. */
export function Day({ at }: { at: Date | null }) {
  if (!at) return <span className="text-soft">None</span>;
  return (
    <time dateTime={at.toISOString()} title={formatDate(at)} className="whitespace-nowrap">
      {dayFormat.format(at)}
    </time>
  );
}

type Light = "on" | "half" | "fail" | "off" | "left" | "warn" | "stranger" | "unknown";
/** A window: lit when somebody is inside, dark when they are out. */
export function Light({ state }: { state: Light }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="flex-none">
      <rect
        x="1"
        y="1"
        width="12"
        height="12"
        className={
          state === "on"
            ? "fill-lamp"
            : state === "warn"
              ? "fill-stop-wash"
              : state === "stranger"
                ? "fill-stop"
                : "fill-transparent"
        }
      />
      {state === "half" && <rect x="1" y="7" width="12" height="6" className="fill-lamp" />}
      {state === "fail" && <path d="M1 7l6-6h4L1 11zM3 13L13 3v4l-6 6z" className="fill-lamp" />}
      <rect
        x="1"
        y="1"
        width="12"
        height="12"
        fill="none"
        strokeWidth="1.5"
        strokeDasharray={state === "unknown" ? "2.5 2" : undefined}
        className={
          state === "warn" || state === "stranger" || state === "fail" ? "stroke-stop" : "stroke-ink"
        }
      />
      {state === "left" && <rect x="4.5" y="4.5" width="5" height="5" className="fill-lamp" />}
      {state === "warn" && <path d="M4 4l6 6M10 4l-6 6" className="stroke-stop" strokeWidth="1.5" />}
    </svg>
  );
}

const STATUS: Record<MemberStatusLabel, { label: string; light: Light }> = {
  active: { label: "Active", light: "on" },
  ending: { label: "Ending", light: "half" },
  payment_failed: { label: "Payment failed", light: "fail" },
  not_in: { label: "Paid but not in", light: "warn" },
  left: { label: "Left, still paid", light: "left" },
  removing: { label: "Being removed", light: "warn" },
  removed: { label: "Removed", light: "off" },
  blocked: { label: "Blocked", light: "off" },
  never_paid: { label: "Never paid", light: "off" },
};
export function Status({ value }: { value: MemberStatusLabel }) {
  const s = STATUS[value];
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap font-medium" data-status={value}>
      <Light state={s.light} />
      {s.label}
    </span>
  );
}

export function PageTitle({ children, lead }: { children: ReactNode; lead?: ReactNode }) {
  return (
    <header className="mb-6 max-w-2xl">
      <h1 className="text-title font-bold">{children}</h1>
      {lead && <p className="mt-2 text-soft">{lead}</p>}
    </header>
  );
}

export function Section({
  title,
  lead,
  children,
  id,
}: {
  title: string;
  lead?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section className="mt-10 first:mt-0" id={id} aria-label={title}>
      <h2 className="text-xl font-bold">{title}</h2>
      {lead && <p className="mt-1 max-w-2xl text-soft">{lead}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** An action somebody needs now and then. Open from the start when its answer is on the page. */
export function Fold({
  title,
  open,
  children,
  testId,
}: {
  title: string;
  open?: boolean;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <details className="fold" open={open} data-testid={testId}>
      <summary>{title}</summary>
      <div className="pb-6 pt-1">{children}</div>
    </details>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="room max-w-2xl p-6" data-testid="empty">
      <p className="text-lg font-bold">{title}</p>
      {children && <div className="mt-2 text-soft">{children}</div>}
    </div>
  );
}

export function Notice({
  tone = "calm",
  title,
  children,
  testId,
}: {
  tone?: "calm" | "stop" | "lit";
  title?: string;
  children?: ReactNode;
  testId?: string;
}) {
  const style =
    tone === "stop"
      ? "border-stop bg-stop-wash"
      : tone === "lit"
        ? "border-ink bg-lamp text-lamp-ink"
        : "border-line bg-room";
  return (
    <div className={`max-w-2xl rounded-room border p-4 ${style}`} data-testid={testId}>
      {title && <p className="font-bold">{title}</p>}
      {children && <div className={title ? "mt-1" : ""}>{children}</div>}
    </div>
  );
}

interface FieldProps {
  label: string;
  name: string;
  hint?: ReactNode;
  children: (ids: { id: string; describedBy?: string }) => ReactNode;
  /** Needed when the same field name is on one page twice. */
  scope?: string;
}
export function Field({ label, name, hint, children, scope = "f" }: FieldProps) {
  const id = `${scope}-${name}`;
  const hintId = `${id}-hint`;
  return (
    <div>
      <label htmlFor={id} className="mb-1 block font-semibold">
        {label}
      </label>
      {children({ id, describedBy: hint ? hintId : undefined })}
      <Wrong name={name} />
      {hint && (
        <p id={hintId} className="mt-1 text-[0.9375rem] text-soft">
          {hint}
        </p>
      )}
    </div>
  );
}

/**
 * One membership drawn as time: a lit line for what is paid, a mark for today, and the moment the
 * light goes out. All positions are attributes, because the page allows no inline styles.
 */
export function PaidTimeLine({
  from,
  until,
  now,
  renews,
  local,
}: {
  from: Date;
  until: Date | null;
  now: Date;
  /** More time is bought at `until`, so nothing ends there. */
  renews?: boolean;
  /** For members: days on the clock of their own device. Creators see UTC, like everywhere else. */
  local?: boolean;
}) {
  const day = (at: Date) =>
    local ? (
      <LocalDay at={at} />
    ) : (
      <>
        <Day at={at} /> (UTC)
      </>
    );
  const start = Math.min(from.getTime(), now.getTime()) - DAY;
  const end =
    Math.max((until ?? new Date(now.getTime() + 30 * DAY)).getTime(), now.getTime() + 2 * DAY) + DAY;
  const x = (t: number) => Math.round(((t - start) / (end - start)) * 1000);
  const [a, b, today] = [x(from.getTime()), until ? x(until.getTime()) : 1000, x(now.getTime())];
  return (
    <div>
      <svg
        viewBox="0 0 1000 40"
        preserveAspectRatio="none"
        className="h-10 w-full"
        // The dates stand in the line below, on the right clock.
        aria-hidden="true"
      >
        <line
          x1="0"
          x2="1000"
          y1="20"
          y2="20"
          className="stroke-line"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />
        <rect
          x={a}
          y="12"
          width={Math.max(6, b - a)}
          height="16"
          className="fill-lamp stroke-ink"
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1={today}
          x2={today}
          y1="2"
          y2="38"
          className="stroke-ink"
          strokeWidth="3"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <p className="mt-1 flex flex-wrap justify-between gap-x-6 text-[0.9375rem]">
        <span className="text-soft">Since {day(from)}</span>
        <span>
          {until ? (
            <>
              {renews ? "Renews" : "Ends"} <strong>{away(until, now)}</strong>, on {day(until)}
            </>
          ) : (
            "No end date"
          )}
        </span>
      </p>
    </div>
  );
}
