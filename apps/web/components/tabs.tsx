"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

export interface TabItem {
  href: string;
  label: string;
  badge?: number;
  testId: string;
}

export function Tabs({ items, label }: { items: TabItem[]; label: string }) {
  const path = usePathname();
  const nav = useRef<HTMLElement>(null);
  // Longer addresses first, so "/members/…" lights up Members and not Overview.
  const current = [...items]
    .sort((a, b) => b.href.length - a.href.length)
    .find((t) => path === t.href || path.startsWith(`${t.href}/`))?.href;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again when another tab opens
  useEffect(() => {
    const on = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
    // Phones show only a few tabs. Bring the open one into view without moving the page.
    if (on && nav.current)
      nav.current.scrollLeft = on.offsetLeft - nav.current.clientWidth / 2 + on.offsetWidth / 2;
  }, [current]);
  return (
    <nav ref={nav} aria-label={label} className="tabs relative">
      {items.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          className="tab"
          aria-current={t.href === current ? "page" : undefined}
          data-testid={t.testId}
        >
          {t.label}
          {t.badge ? (
            <span className="rounded-full bg-stop-fill px-2 text-sm leading-6 text-white">
              {t.badge}
              <span className="sr-only"> open</span>
            </span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}
