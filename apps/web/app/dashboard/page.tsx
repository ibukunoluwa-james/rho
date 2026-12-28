import { countByFilter, listCommunities } from "@rho/engine";
import Link from "next/link";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Field, Light, PageTitle } from "@/components/ui.tsx";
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
    (await listCommunities(ctx, creator.id)).map(async (c) => ({
      c,
      n: await countByFilter(ctx, creator.id, c.id),
    })),
  );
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
        <ul className="room divide-y divide-line">
          {communities.map(({ c, n }) => (
            <li
              key={c.id}
              className="relative grid items-center gap-x-6 gap-y-1 p-4 hover:bg-glow sm:grid-cols-[1fr_auto_auto] sm:p-5"
              data-testid="community"
            >
              <div>
                <Link
                  href={c.status === "setup" ? `/dashboard/c/${c.id}/setup` : `/dashboard/c/${c.id}`}
                  className="text-xl font-bold after:absolute after:inset-0"
                  data-testid={`community-${c.slug}`}
                >
                  {c.name}
                </Link>
                <p className="text-soft">
                  {PLATFORM_NAME[c.platform]}, {STATUS_TEXT[c.status].toLowerCase()}
                </p>
              </div>
              <p className="flex items-center gap-2 font-semibold">
                <Light state={n.active > 0 ? "on" : "off"} />
                {n.active} active
              </p>
              <p className={n.attention > 0 ? "font-semibold text-stop" : "text-soft"}>
                {n.attention > 0 ? `${n.attention} need attention` : "Nothing to do"}
              </p>
            </li>
          ))}
        </ul>
      )}

      <section className="mt-12 max-w-2xl" aria-labelledby="new-community">
        <h2 id="new-community" className="text-xl font-bold">
          {communities.length === 0 ? "Your first community" : "Add another community"}
        </h2>
        <ActionForm action={createCommunityAction} className="mt-4 space-y-5" testId="create-community">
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
                <label key={p.value} className="flex gap-3 p-4 has-checked:bg-glow">
                  <input
                    type="radio"
                    name="platform"
                    value={p.value}
                    required
                    className="choice"
                    data-testid={`platform-${p.value}`}
                  />
                  <span>
                    <span className="block font-bold">{p.name}</span>
                    <span className="text-soft">{p.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <Submit testId="create-community-submit">Create community</Submit>
        </ActionForm>
      </section>
    </>
  );
}
