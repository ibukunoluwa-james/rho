import { DAY } from "@rho/core";
import { formatDate, type MemberStatusLabel } from "@rho/engine";
import Link from "next/link";
import type { ReactNode } from "react";

/** The name of the product, with its Greek letter drawn as an open door. */
export function Brand({ name, href = "/" }: { name: string; href?: string }) {
  return (
    <Link href={href} className="inline-flex min-h-11 items-center gap-2 text-xl font-bold">
      <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="6" fill="#17233a" />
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

type Light = "on" | "half" | "off" | "warn";
/** A window: lit when somebody is inside, dark when they are out. */
export function Light({ state }: { state: Light }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="flex-none">
      <rect
        x="1"
        y="1"
        width="12"
        height="12"
        className={state === "on" ? "fill-lamp" : state === "warn" ? "fill-stop-wash" : "fill-transparent"}
      />
      {state === "half" && <rect x="1" y="7" width="12" height="6" className="fill-lamp" />}
      <rect
        x="1"
        y="1"
        width="12"
        height="12"
        fill="none"
        strokeWidth="1.5"
        className={state === "warn" ? "stroke-stop" : "stroke-ink"}
      />
      {state === "warn" && <path d="M4 4l6 6M10 4l-6 6" className="stroke-stop" strokeWidth="1.5" />}
    </svg>
  );
}

const STATUS: Record<MemberStatusLabel, { label: string; light: Light }> = {
  active: { label: "Active", light: "on" },
  ending: { label: "Ending", light: "half" },
  payment_failed: { label: "Payment failed", light: "half" },
  not_in: { label: "Paid but not in", light: "warn" },
  removing: { label: "Being removed", light: "warn" },
  removed: { label: "Removed", light: "off" },
  blocked: { label: "Blocked", light: "off" },
  never_paid: { label: "Never paid", light: "off" },
};
/** `left`: they paid and were inside, but went away on their own. That is no fault to fix. */
export function Status({ value, left }: { value: MemberStatusLabel; left?: boolean }) {
  const s =
    left && value === "not_in" ? { label: "Left by themselves", light: "off" as const } : STATUS[value];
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
export function PaidTimeLine({ from, until, now }: { from: Date; until: Date | null; now: Date }) {
  const start = Math.min(from.getTime(), now.getTime()) - DAY;
  const end =
    Math.max((until ?? new Date(now.getTime() + 30 * DAY)).getTime(), now.getTime() + 2 * DAY) + DAY;
  const x = (t: number) => Math.round(((t - start) / (end - start)) * 1000);
  const [a, b, today] = [x(from.getTime()), until ? x(until.getTime()) : 1000, x(now.getTime())];
  return (
    <svg
      viewBox="0 0 1000 40"
      preserveAspectRatio="none"
      className="h-10 w-full"
      role="img"
      aria-label={
        until
          ? `Paid time from ${formatDate(from)} to ${formatDate(until)}`
          : `Free place from ${formatDate(from)}, with no end date`
      }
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
  );
}
