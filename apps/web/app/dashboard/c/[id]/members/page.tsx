import {
  countByFilter,
  listMembers,
  listUnclaimed,
  MEMBER_FILTERS,
  type MemberFilter,
  type MemberListItem,
} from "@rho/engine";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Day, Empty, Status } from "@/components/ui.tsx";
import { people } from "@/lib/checks.ts";
import { first, pageNumber } from "@/lib/input.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Members" };

const LABELS: Record<MemberFilter, string> = {
  all: "All",
  active: "Inside",
  ending: "Ending soon",
  payment_failed: "Payment failed",
  not_in: "Paid but not in",
  left: "Left, still paid",
  removed: "Removed",
  attention: "Has a problem",
};
const ORDER: Partial<Record<MemberFilter, string>> = {
  ending: "Whose access ends first is on top.",
  payment_failed: "Whose access ends first is on top.",
  removed: "Last removed first.",
};
const PAGE_SIZE = 50;

/** The same three facts under every name, on phones and on wide screens. */
/** After a failed payment the date that counts is the one their access ends. */
const renews = (m: MemberListItem) => m.autoRenew && m.status !== "payment_failed";
function ending(m: MemberListItem) {
  if (m.status === "removed") return m.removedAt;
  return renews(m) ? m.paidThrough : m.removeAt;
}

export default async function Members({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { creator, community: c } = await requireCommunity((await params).id, "/members");
  const q = await searchParams;
  const filter = MEMBER_FILTERS.find((f) => f === first(q.filter)) ?? "all";
  const search = first(q.q).slice(0, 100);
  const page = pageNumber(q.page);
  const ctx = await getCtx();
  const [{ items, total }, counts, waiting, found] = await Promise.all([
    listMembers(ctx, creator.id, c.id, { filter, search, page, pageSize: PAGE_SIZE }),
    countByFilter(ctx, creator.id, c.id),
    listUnclaimed(ctx, creator.id, c.id, { pageSize: 1 }),
    search ? listUnclaimed(ctx, creator.id, c.id, { search, pageSize: 1 }) : null,
  ]);
  const list = `/dashboard/c/${c.id}/import`;
  const base = `/dashboard/c/${c.id}/members`;
  const to = (change: { filter?: string; page?: number }) => {
    const p = new URLSearchParams();
    const f = change.filter ?? filter;
    if (f !== "all") p.set("filter", f);
    if (search) p.set("q", search);
    if (change.page && change.page > 1) p.set("page", String(change.page));
    return p.size > 0 ? `${base}?${p}` : base;
  };
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // An old address, or people who are gone by now. The last page is better than "no members".
  if (page > pages) redirect(to({ page: pages }));
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-title font-bold">Members</h1>
        <a
          className="btn btn-plain btn-small"
          href={`/api/communities/${c.id}/members`}
          download
          data-testid="export-csv"
        >
          Download as CSV
        </a>
      </div>

      <search>
        <form action={base} className="mt-4 flex max-w-xl gap-2">
          {filter !== "all" && <input type="hidden" name="filter" value={filter} />}
          <label htmlFor="search" className="sr-only">
            Search by name, email, username or account ID
          </label>
          <input
            id="search"
            name="q"
            type="search"
            defaultValue={search}
            placeholder="Name, email, username or ID"
            className="field"
            data-testid="member-search"
          />
          <button type="submit" className="btn btn-plain" data-testid="member-search-go">
            Search
          </button>
        </form>
      </search>

      <nav aria-label="Show" className="mt-4 flex flex-wrap gap-2">
        {MEMBER_FILTERS.map((f) => (
          <Link
            key={f}
            href={to({ filter: f })}
            aria-current={f === filter ? "true" : undefined}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line bg-room px-3 font-medium hover:border-ink aria-[current=true]:border-ink aria-[current=true]:bg-ink aria-[current=true]:text-wall data-[none=true]:not-aria-[current=true]:border-dashed data-[none=true]:not-aria-[current=true]:bg-transparent data-[none=true]:not-aria-[current=true]:font-normal data-[none=true]:not-aria-[current=true]:text-soft"
            data-none={counts[f] === 0}
            data-testid={`filter-${f}`}
          >
            {LABELS[f]} <span className="tabular-nums opacity-80">{counts[f]}</span>
          </Link>
        ))}
      </nav>
      {(found ?? waiting).total > 0 && (
        <p className="mt-4" data-testid="unclaimed-note">
          {found
            ? `${people(found.total)} on your uploaded list ${found.total === 1 ? "matches" : "match"}, and did not claim their place yet. `
            : `${people(waiting.total)} on your uploaded list did not claim their place yet. `}
          <Link
            className="link"
            href={found ? `${list}?q=${encodeURIComponent(search)}#unclaimed` : `${list}#unclaimed`}
          >
            See them
          </Link>
        </p>
      )}

      <div className="mt-6">
        {items.length === 0 ? (
          <Empty
            title={
              search
                ? `No member matches “${search}”`
                : filter === "all"
                  ? "No members yet"
                  : "Nobody here right now"
            }
          >
            {search ? (
              <Link className="link" href={base}>
                Show everybody
              </Link>
            ) : filter !== "all" ? null : c.status === "setup" ? (
              <>
                You get your join link when the community is open.{" "}
                <Link className="link" href={`/dashboard/c/${c.id}/setup`}>
                  Finish the setup
                </Link>
              </>
            ) : (
              "Share your join link. Everybody who pays shows up here."
            )}
          </Empty>
        ) : (
          <>
            <p className="mb-2 text-[0.9375rem] text-soft">{ORDER[filter] ?? "Newest first."}</p>
            <div className="room overflow-hidden">
              <table className="w-full text-left" data-testid="member-table">
                <thead className="hidden border-b border-line text-[0.9375rem] text-soft md:table-header-group">
                  <tr>
                    <th scope="col" className="px-4 py-3 font-semibold">
                      Member
                    </th>
                    <th scope="col" className="px-4 py-3 font-semibold">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-3 font-semibold">
                      Plan
                    </th>
                    <th scope="col" className="px-4 py-3 font-semibold">
                      {filter === "removed" ? "Removed (UTC)" : "Renews or ends (UTC)"}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {items.map((m) => (
                    <tr
                      key={m.id}
                      className="relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-4 py-2.5 hover:bg-glow md:table-row md:p-0"
                      data-testid="member-row"
                    >
                      <td className="md:px-4 md:py-3">
                        <Link
                          href={`${base}/${m.id}`}
                          className="break-words font-semibold after:absolute after:inset-0"
                          data-testid="member-link"
                        >
                          {m.name ?? m.username ?? m.externalUserId}
                        </Link>
                        <span className="block break-words text-[0.9375rem] text-soft">
                          {m.email ?? (m.username ? `@${m.username}` : m.externalUserId)}
                        </span>
                      </td>
                      <td className="md:px-4 md:py-3">
                        <Status value={m.status} />
                        {m.accessError && (
                          <span className="block max-w-sm text-[0.9375rem] text-stop">{m.accessError}</span>
                        )}
                      </td>
                      <td className="hidden md:table-cell md:px-4 md:py-3">{m.planName ?? "No plan"}</td>
                      <td className="col-span-2 text-[0.9375rem] md:px-4 md:py-3 md:text-base">
                        <span className="text-soft md:hidden">{m.planName ?? "No plan"}, </span>
                        <span className="text-soft md:hidden">
                          {m.status === "removed"
                            ? "removed "
                            : renews(m)
                              ? "renews "
                              : ending(m)
                                ? "ends "
                                : ""}
                        </span>
                        {ending(m) ? <Day at={ending(m)} /> : "No end date"}
                        {m.status !== "removed" && renews(m) && (
                          <span className="hidden text-soft md:inline">, renews</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {pages > 1 && (
        <nav aria-label="Pages" className="mt-6 flex items-center gap-4">
          {page > 1 && (
            <Link className="btn btn-plain" href={to({ page: page - 1 })} data-testid="page-previous">
              Previous
            </Link>
          )}
          <span>
            Page {page} of {pages}
          </span>
          {page < pages && (
            <Link className="btn btn-plain" href={to({ page: page + 1 })} data-testid="page-next">
              Next
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
