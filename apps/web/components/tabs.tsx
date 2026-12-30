"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

export interface TabItem {
  href: string;
  label: string;
  /** A shorter name for phones. */
  short?: string;
  badge?: number;
  testId: string;
}

/** So many tabs fit next to the "More" button on a phone. */
const FIRST = 3;

export function Tabs({ items, label }: { items: TabItem[]; label: string }) {
  const path = usePathname();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // The list belongs to the page it was opened on, so going somewhere else closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === path;
  // Longer addresses first, so "/members/…" lights up Members and not Overview.
  const current = [...items]
    .sort((a, b) => b.href.length - a.href.length)
    .find((t) => path === t.href || path.startsWith(`${t.href}/`))?.href;
  const rest = items.slice(FIRST);
  const waiting = rest.reduce((sum, t) => sum + (t.badge ?? 0), 0);
  const here = rest.find((t) => t.href === current);

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpenOn(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpenOn(null);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <nav aria-label={label} className="tabs">
      {items.map((t, i) => (
        <Link
          key={t.href}
          href={t.href}
          className={`tab ${i < FIRST ? "" : "max-lg:hidden"}`}
          aria-current={t.href === current ? "page" : undefined}
          data-testid={t.testId}
        >
          {t.short ? (
            <>
              <span className="max-sm:hidden">{t.label}</span>
              <span className="sm:hidden">{t.short}</span>
            </>
          ) : (
            t.label
          )}
          <Badge count={t.badge} />
        </Link>
      ))}
      <div ref={box} className="ml-auto lg:hidden">
        <button
          ref={button}
          type="button"
          className="tab"
          aria-expanded={open}
          aria-current={here ? "true" : undefined}
          onClick={() => setOpenOn(open ? null : path)}
          data-testid="tab-more"
        >
          More
          <Badge count={waiting} />
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            aria-hidden="true"
            className="fill-none stroke-current max-[22rem]:hidden"
          >
            <path d={open ? "M2 8l4-4 4 4" : "M2 4l4 4 4-4"} strokeWidth="2" />
          </svg>
        </button>
        {open && (
          <ul className="more-tabs">
            {rest.map((t) => (
              <li key={t.href}>
                <Link
                  href={t.href}
                  aria-current={t === here ? "page" : undefined}
                  onClick={() => setOpenOn(null)}
                  data-testid={`more-${t.testId}`}
                >
                  {t.label}
                  <Badge count={t.badge} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </nav>
  );
}

function Badge({ count }: { count?: number }) {
  if (!count) return null;
  return (
    <span className="rounded-full bg-stop-fill px-2 text-sm leading-6 text-white">
      {count}
      <span className="sr-only"> open</span>
    </span>
  );
}
