"use client";
import { useSyncExternalStore } from "react";
import { leftUntil } from "@/lib/activity.ts";

const never = () => () => {};
const format = (at: Date, timeZone?: string) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  }).format(at);

const formatDay = (at: Date, timeZone?: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone }).format(at);

/** Only the day, on the same clock as `LocalTime`, so the two never name different days. */
export function LocalDay({ at }: { at: Date }) {
  const text = useSyncExternalStore(
    never,
    () => formatDay(at),
    () => `${formatDay(at, "UTC")} (UTC)`,
  );
  return (
    <time dateTime={at.toISOString()} className="whitespace-nowrap">
      {text}
    </time>
  );
}

/**
 * A moment that matters to a member, on the clock of their own device. Members live all over the
 * world, and few of them count in UTC. Without scripts it stays in UTC and says so.
 */
export function LocalTime({ at, now }: { at: Date; now?: Date }) {
  const text = useSyncExternalStore(
    never,
    () => `${format(at)}, your time`,
    () => `${format(at, "UTC")} UTC`,
  );
  return (
    <time dateTime={at.toISOString()}>
      {now && at > now && `${leftUntil(at, now)}, on `}
      {text}
    </time>
  );
}
