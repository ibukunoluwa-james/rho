import { countByFilter, creatorMayAddMembers, listGapRuns, listTasks } from "@rho/engine";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { CopyLink } from "@/components/copy.tsx";
import { type TabItem, Tabs } from "@/components/tabs.tsx";
import { Notice } from "@/components/ui.tsx";
import { newStrangers } from "@/lib/checks.ts";
import { PLATFORM_NAME } from "@/lib/history.ts";
import { joinLink } from "@/lib/links.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { community } = await requireCommunity((await params).id);
  return { title: { default: community.name, template: `%s | ${community.name}` } };
}

export default async function CommunityLayout({ children, params }: Props & { children: ReactNode }) {
  const { creator, community: c } = await requireCommunity((await params).id);
  const ctx = await getCtx();
  const [counts, tasks, link, runs] = await Promise.all([
    countByFilter(ctx, creator.id, c.id),
    c.platform === "whatsapp" ? listTasks(ctx, creator.id, c.id) : [],
    joinLink(ctx, c),
    c.platform === "whatsapp" ? [] : listGapRuns(ctx, creator.id, c.id),
  ]);
  const base = `/dashboard/c/${c.id}`;
  const tabs: TabItem[] = [
    { href: base, label: "Overview", testId: "tab-overview" },
    // WhatsApp cannot be checked by anybody but the creator. Their list is the daily work, so it is
    // near the front, where phones show it.
    ...(c.platform === "whatsapp"
      ? [{ href: `${base}/tasks`, label: "To do", badge: tasks.length, testId: "tab-tasks" }]
      : []),
    { href: `${base}/members`, label: "Members", testId: "tab-members" },
    {
      href: `${base}/attention`,
      label: "Needs attention",
      short: "Attention",
      badge: counts.attention + newStrangers(runs).length,
      testId: "tab-attention",
    },
    ...(c.platform === "whatsapp"
      ? []
      : [{ href: `${base}/checks`, label: "Member checks", testId: "tab-checks" }]),
    { href: `${base}/plans`, label: "Plans", testId: "tab-plans" },
    { href: `${base}/import`, label: "Bring members", testId: "tab-import" },
    { href: `${base}/setup`, label: "Setup", testId: "tab-setup" },
    { href: `${base}/settings`, label: "Settings", testId: "tab-settings" },
  ];
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-2xl font-bold">{c.name}</p>
          <p className="text-soft">{PLATFORM_NAME[c.platform]}</p>
        </div>
        {link && c.status === "active" && (
          <CopyLink value={link} label="Copy join link" testId="copy-join-link" />
        )}
      </div>
      <div className="mb-8 mt-2 border-b border-line">
        <Tabs items={tabs} label={c.name} />
      </div>
      {c.status === "paused" && (
        <div className="mb-8">
          <Notice tone="stop" title="This community is paused" testId="paused-notice">
            Nobody can join, and nobody is added or removed. Open it again on the Setup page.
          </Notice>
        </div>
      )}
      {c.status === "active" && !creatorMayAddMembers(ctx, creator) && (
        <div className="mb-8">
          <Notice tone="stop" title="New people cannot join" testId="fee-notice">
            Your members keep their access.{" "}
            <Link className="font-semibold underline" href="/dashboard/account">
              Start your subscription
            </Link>{" "}
            and people can join again.
          </Notice>
        </div>
      )}
      {children}
    </>
  );
}
