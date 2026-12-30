import {
  canCheckPhones,
  countByFilter,
  getSetup,
  importProgress,
  listCommunities,
  listGapRuns,
  listWindows,
} from "@rho/engine";
import Link from "next/link";
import { Building } from "@/components/building.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Field, Fold, PageTitle } from "@/components/ui.tsx";
import { strangersInside } from "@/lib/checks.ts";
import { PLATFORM_NAME } from "@/lib/history.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCreator } from "@/lib/session.ts";
import { createCommunityAction } from "./actions.ts";

const STATUS_TEXT = { setup: "Not open yet", active: "Open", paused: "Paused", archived: "Closed" } as const;
const CHOICES = [
  { value: "discord", name: "Discord", hint: "Members are added and removed for you." },
  { value: "telegram", name: "Telegram", hint: "Members tap once to join, and are removed for you." },
  { value: "whatsapp", name: "WhatsApp", hint: "You get a list of people to let in and remove by hand." },
] as const;

export default async function Dashboard() {
  const creator = await requireCreator();
  const ctx = await getCtx();
  const communities = await Promise.all(
    (await listCommunities(ctx, creator.id)).map(async (c) => {
      const [n, windows, runs, listed, setup] = await Promise.all([
        countByFilter(ctx, creator.id, c.id),
        listWindows(ctx, creator.id, c.id, 160),
        c.platform === "whatsapp" ? [] : listGapRuns(ctx, creator.id, c.id),
        importProgress(ctx, c.id),
        c.status === "setup" ? getSetup(ctx, creator.id, c.id) : null,
      ]);
      const strangers = strangersInside(runs);
      return { c, n, windows, listed, setup, todo: n.attention + strangers };
    }),
  );
  // Where somebody has to act comes first, then what is not open yet. The rest keeps its order.
  const rank = (x: (typeof communities)[number]) => (x.setup ? 1 : x.todo > 0 ? 0 : 2);
  communities.sort((a, b) => rank(a) - rank(b));
  return (
    <>
      <PageTitle
        lead={
          communities.length === 0
            ? "Make your first community below. You can open it to members once it is set up."
            : undefined
        }
      >
        My communities
      </PageTitle>
      {communities.length > 0 && (
        <ul className="grid gap-5 md:grid-cols-2">
          {communities.map(({ c, n, windows, listed, setup, todo }) => (
            <li
              key={c.id}
              className="night relative flex flex-col gap-5 rounded-room p-5 has-[a:hover]:outline-2 has-[a:hover]:outline-link sm:p-6"
              data-testid="community"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <h2 className="break-words text-xl font-bold">
                    <Link
                      href={c.status === "setup" ? `/dashboard/c/${c.id}/setup` : `/dashboard/c/${c.id}`}
                      className="after:absolute after:inset-0"
                      data-testid={`community-${c.slug}`}
                    >
                      {c.name}
                    </Link>
                  </h2>
                  <p className="text-soft">
                    {PLATFORM_NAME[c.platform]}, {STATUS_TEXT[c.status].toLowerCase()}
                  </p>
                </div>
                <p className="flex-none text-right">
                  <span className="text-title font-bold leading-none">{n.active}</span>{" "}
                  <span className="text-soft">inside</span>
                </p>
              </div>
              <div className="flex-1">
                {windows.length > 0 ? (
                  <Building windows={windows} />
                ) : (
                  <p className="text-soft">
                    {c.status === "setup"
                      ? "Finish the setup to let people in."
                      : listed.total > 0
                        ? "Nobody from your list has claimed their place yet."
                        : "Nobody has joined yet. Share your join link."}
                  </p>
                )}
              </div>
              {listed.total > listed.claimed && (
                <p>
                  {listed.claimed} of {listed.total} on your list claimed their place
                </p>
              )}
              <p className={setup ? "font-semibold" : todo > 0 ? "font-semibold text-stop" : "text-soft"}>
                {setup
                  ? `${setup.steps.filter((x) => x.done).length} of ${setup.steps.length} setup steps done`
                  : todo > 0
                    ? `${todo} ${todo === 1 ? "needs" : "need"} your attention`
                    : "Nothing for you to do"}
              </p>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-10 max-w-2xl">
        {communities.length === 0 ? (
          <NewCommunity whatsApp={canCheckPhones(ctx)} />
        ) : (
          <Fold title="Add another community" testId="add-community">
            <NewCommunity whatsApp={canCheckPhones(ctx)} />
          </Fold>
        )}
      </div>
    </>
  );
}

function NewCommunity({ whatsApp }: { whatsApp: boolean }) {
  return (
    <ActionForm action={createCommunityAction} className="space-y-5" testId="create-community">
      <Field label="Name" name="name" hint="Members see this name when they join.">
        {({ id, describedBy }) => (
          <input
            id={id}
            name="name"
            required
            minLength={2}
            maxLength={80}
            aria-describedby={describedBy}
            className="field"
            data-testid="community-name"
            autoComplete="off"
          />
        )}
      </Field>
      <fieldset>
        <legend className="mb-2 font-semibold">Where is it?</legend>
        <div className="room divide-y divide-line">
          {CHOICES.map((p) => (
            <label key={p.value} className="flex gap-3 p-4 has-checked:bg-glow has-disabled:text-soft">
              <input
                type="radio"
                name="platform"
                value={p.value}
                required
                disabled={p.value === "whatsapp" && !whatsApp}
                className="choice"
                data-testid={`platform-${p.value}`}
              />
              <span>
                <span className="block font-bold">{p.name}</span>
                <span className="text-soft">
                  {p.value === "whatsapp" && !whatsApp ? "Not available here yet." : p.hint}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <Submit testId="create-community-submit">Create community</Submit>
    </ActionForm>
  );
}
