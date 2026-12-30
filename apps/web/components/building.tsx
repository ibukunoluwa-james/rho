import type { MemberStatusLabel, MemberWindow } from "@rho/engine";
import Link from "next/link";
import type { ReactNode } from "react";

type Pane = "on" | "half" | "fail" | "off" | "left" | "warn" | "stranger";
const PANE: Record<MemberStatusLabel, Pane> = {
  active: "on",
  ending: "half",
  payment_failed: "fail",
  not_in: "warn",
  left: "left",
  removing: "warn",
  removed: "off",
  blocked: "off",
  never_paid: "off",
};
const SAYS: Record<MemberStatusLabel, string> = {
  active: "inside",
  ending: "ends soon",
  payment_failed: "payment failed",
  not_in: "paid but not in",
  left: "left by themselves, still paid",
  removing: "being removed",
  removed: "removed",
  blocked: "blocked",
  never_paid: "never paid",
};

/** More links than this make a page slow, and the windows are too small to hit anyway. */
const MAX_LINKS = 300;
const size = (n: number) => (n <= 40 ? "xl" : n <= 160 ? "l" : n <= 600 ? "m" : "s");

/**
 * The community as a building at night: one window for each member, always in the same spot. It only
 * repeats what the counts next to it say, so it is hidden from screen readers and from the Tab key.
 */
export function Building({
  windows,
  strangers = 0,
  base,
}: {
  windows: readonly MemberWindow[];
  strangers?: number;
  /** Address of the community. Without it the windows are only a picture. */
  base?: string;
}) {
  const total = windows.length + strangers;
  const links = base !== undefined && total <= MAX_LINKS;
  return (
    <div className="building" data-size={size(total)} data-testid="building" aria-hidden="true">
      {windows.map((w) => {
        const pane = PANE[w.status];
        return links ? (
          <Link
            key={w.id}
            href={`${base}/members/${w.id}`}
            prefetch={false}
            tabIndex={-1}
            className="pane"
            data-pane={pane}
            title={`${w.name}: ${SAYS[w.status]}`}
          />
        ) : (
          <i key={w.id} className="pane" data-pane={pane} />
        );
      })}
      {Array.from({ length: strangers }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: these windows are all alike
        <i key={i} className="pane" data-pane="stranger" title="Inside without paying" />
      ))}
    </div>
  );
}

/** Decoration for places where nobody's data belongs. The same picture on every visit. */
export function ExampleBuilding() {
  const dark = new Set([4, 13, 22, 27, 38, 41, 52, 59, 66, 77]);
  const half = new Set([17, 34, 71]);
  return (
    <div className="building building-example" aria-hidden="true">
      {Array.from({ length: 84 }, (_, i) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: the list never changes
          key={i}
          className="pane"
          data-pane={dark.has(i) ? "off" : half.has(i) ? "half" : "on"}
        />
      ))}
    </div>
  );
}

/** The night around a building. Everything inside uses the dark colors, whatever the device prefers. */
export function Night({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`night rounded-room ${className}`}>{children}</div>;
}

/** A member's own window, seen from close by. Changes slowly, so somebody waiting sees it light up. */
export function OwnWindow({ state }: { state: "on" | "half" | "off" | "warn" }) {
  return (
    <svg viewBox="0 0 96 124" className="own-window" data-state={state} aria-hidden="true">
      <rect x="6" y="4" width="84" height="108" className="own-frame" />
      <rect x="12" y="10" width="34" height="44" className="own-glass own-upper" />
      <rect x="50" y="10" width="34" height="44" className="own-glass own-upper" />
      <rect x="12" y="58" width="34" height="48" className="own-glass" />
      <rect x="50" y="58" width="34" height="48" className="own-glass" />
      <rect x="0" y="112" width="96" height="8" className="own-frame" />
    </svg>
  );
}

/** The top of the pages a member sees: the community, and whether their own light is on. */
export function MemberHead({
  state,
  children,
}: {
  state: "on" | "half" | "off" | "warn";
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[1fr_auto] items-end gap-x-6 pt-6 sm:gap-x-12 sm:pt-10">
      <div className="min-w-0 pb-8 sm:pb-12">{children}</div>
      <OwnWindow state={state} />
    </div>
  );
}
