import { importProgress, listUnclaimed } from "@rho/engine";
import Link from "next/link";
import { CopyLink } from "@/components/copy.tsx";
import { ImportForm } from "@/components/import-form.tsx";
import { Day, Notice, PageTitle, Section, When } from "@/components/ui.tsx";
import { first, pageNumber } from "@/lib/input.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Bring members" };

const COLUMNS = [
  { name: "paid_until", text: "The last day they paid for, like 2027-01-31. Needed." },
  { name: "email", text: "So we can send them their link. Needed, unless there is an account_id." },
  { name: "name", text: "Helps you recognise people." },
];
const ACCOUNT_ID = {
  discord:
    "Their Discord user ID, the long number. Without it, they look like strangers in member checks until they claim their place.",
  telegram:
    "Their Telegram user ID, a number. Without it, they look like strangers in member checks until they claim their place.",
  whatsapp: "Their phone number with country code, like +2348012345678.",
} as const;

const PAGE_SIZE = 50;

export default async function ImportPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { creator, community: c } = await requireCommunity((await params).id, "/import");
  const ctx = await getCtx();
  const q = await searchParams;
  const search = first(q.q).slice(0, 100);
  const page = pageNumber(q.page);
  const [{ total, claimed }, waiting] = await Promise.all([
    importProgress(ctx, c.id),
    listUnclaimed(ctx, creator.id, c.id, { search, page, pageSize: PAGE_SIZE }),
  ]);
  const pages = Math.ceil(waiting.total / PAGE_SIZE);
  const to = (n: number) =>
    `?${new URLSearchParams({ ...(search ? { q: search } : {}), page: String(n) })}#unclaimed`;
  const running = c.claimEndsAt !== null && c.claimEndsAt > ctx.now();
  return (
    <>
      <PageTitle lead="For people who already pay you somewhere else. They keep access until the date they paid for, then choose a plan here.">
        Bring your members
      </PageTitle>

      {total > 0 && (
        <div className="mb-10 max-w-2xl" data-testid="import-progress">
          <h2 className="text-xl font-bold">
            {claimed} of {total} claimed their place
          </h2>
          <progress className="bar mt-3" value={claimed} max={total} aria-label="Places claimed" />
          <p className="mt-2 text-soft">
            {c.status === "setup" ? (
              "They get their links by email when you open the community. The 14 days to claim start then."
            ) : running && c.claimEndsAt ? (
              <>
                Open until <When at={c.claimEndsAt} />. Until then, member checks remove nobody.
              </>
            ) : (
              "The time to claim is over. Look at the Member checks page to see who is left."
            )}
          </p>
          {c.status === "paused" && total > claimed && (
            <div className="mt-4">
              <Notice title="Links are not sent now">
                The emails go on when you open your community again.
              </Notice>
            </div>
          )}
        </div>
      )}

      {total > claimed && (
        <section id="unclaimed" className="mb-10 scroll-mt-6">
          <Section
            title="Not claimed yet"
            lead={
              c.status === "setup"
                ? "Their links work as soon as your community is open."
                : "You can also send somebody their link yourself. Each link works for one person only."
            }
          >
            <search>
              <form className="mb-4 flex max-w-xl gap-2" action="#unclaimed">
                <label htmlFor="q" className="sr-only">
                  Search by name, email or account ID
                </label>
                <input
                  id="q"
                  name="q"
                  type="search"
                  defaultValue={search}
                  placeholder="Name, email or ID"
                  className="field"
                  data-testid="unclaimed-search"
                />
                <button type="submit" className="btn btn-plain">
                  Search
                </button>
              </form>
            </search>
            {waiting.items.length === 0 ? (
              <p>
                Nobody here matches.{" "}
                <Link className="link" href="?#unclaimed">
                  Show everybody
                </Link>
              </p>
            ) : (
              <ul className="room divide-y divide-line" data-testid="unclaimed">
                {waiting.items.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                    <div className="min-w-0 break-words">
                      <p className="font-semibold">{r.name ?? r.email ?? r.username ?? r.externalUserId}</p>
                      <p className="text-[0.9375rem] text-soft">
                        {r.email ?? "No email, so please send the link yourself"}. Paid until{" "}
                        <Day at={r.paidUntil} /> (UTC)
                      </p>
                    </div>
                    {c.status !== "setup" && (
                      <CopyLink value={r.url} label="Copy link" testId="copy-claim-link" />
                    )}
                  </li>
                ))}
              </ul>
            )}
            {pages > 1 && (
              <nav aria-label="Pages" className="mt-4 flex items-center gap-4">
                {page > 1 && (
                  <Link className="btn btn-plain" href={to(page - 1)}>
                    Previous
                  </Link>
                )}
                <span>
                  Page {page} of {pages}
                </span>
                {page < pages && (
                  <Link className="btn btn-plain" href={to(page + 1)} data-testid="unclaimed-next">
                    Next
                  </Link>
                )}
              </nav>
            )}
          </Section>
        </section>
      )}

      <Section title={total > 0 ? "Add more people" : "Upload your list"}>
        <div className="max-w-2xl">
          <p>Save your list as a CSV file from any spreadsheet. The first row holds these names:</p>
          <dl className="my-4 divide-y divide-line border-y border-line">
            {[...COLUMNS, { name: "account_id", text: ACCOUNT_ID[c.platform] }].map((x) => (
              <div key={x.name} className="grid gap-x-4 py-2.5 sm:grid-cols-[8rem_1fr]">
                <dt className="font-bold">{x.name}</dt>
                <dd>{x.text}</dd>
              </div>
            ))}
          </dl>
          <ImportForm communityId={c.id} />
        </div>
      </Section>

      <Section title="What happens then">
        <ol className="max-w-2xl list-decimal space-y-2 pl-5">
          <li>
            Everybody with an email address gets a personal link to claim their place. It is free and takes a
            minute.
          </li>
          <li>They have 14 days. We remind them on days 3, 7 and 12.</li>
          <li>At the end you see who did not claim, and decide about them yourself.</li>
          {c.platform === "telegram" && (
            <li>
              Telegram does not show bots who is in an old group. The safest way is a new private group for
              claimed members, and closing the old one.
            </li>
          )}
        </ol>
      </Section>
    </>
  );
}
