import { DAY } from "@rho/core";
import { listTasks } from "@rho/engine";
import Link from "next/link";
import { completeTaskAction } from "@/app/dashboard/actions.ts";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Empty, PageTitle, Section, When } from "@/components/ui.tsx";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "To do" };

/** Used with one thumb, next to WhatsApp. Large targets, the phone number easy to compare. */
export default async function Tasks({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id, "/tasks");
  const ctx = await getCtx();
  const tasks = await listTasks(ctx, creator.id, c.id);
  const late = ctx.now().getTime() - DAY;
  const groups = [
    {
      kind: "approve",
      title: "Let in",
      lead: "They paid. Approve their request in WhatsApp, or add them to the group. Then press Done.",
    },
    {
      kind: "remove",
      title: "Remove",
      lead: "Their access is over. Remove them from the group in WhatsApp. Then press Done.",
    },
  ] as const;
  return (
    <div className="max-w-2xl">
      <PageTitle lead="WhatsApp lets only group admins do this. Everybody stays on this list until you press Done.">
        To do in WhatsApp
      </PageTitle>
      {tasks.length === 0 && (
        <Empty title="All done">
          New people to let in or remove show up here. We also send you the list every day.
        </Empty>
      )}
      {groups.map((g) => {
        const list = tasks.filter((t) => t.kind === g.kind);
        if (list.length === 0) return null;
        return (
          <Section key={g.kind} title={`${g.title} (${list.length})`} lead={g.lead}>
            <ul className="room divide-y divide-line" data-testid={`tasks-${g.kind}`}>
              {list.map((t) => (
                <li key={t.id} className="flex items-center gap-3 p-4" data-testid="task">
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/dashboard/c/${c.id}/members/${t.membershipId}`}
                      className="block break-words text-lg font-bold hover:underline"
                    >
                      {t.name ?? "No name"}
                    </Link>
                    <a
                      className="link inline-block py-1 text-lg tabular-nums"
                      href={`https://wa.me/${t.phone.replace(/\D/g, "")}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t.phone}
                      <span className="sr-only"> (opens WhatsApp)</span>
                    </a>
                    <p
                      className={`text-[0.9375rem] ${t.dueAt.getTime() < late ? "font-semibold text-stop" : "text-soft"}`}
                    >
                      {t.dueAt.getTime() < late ? "Overdue since " : "Since "}
                      <When at={t.dueAt} />
                    </p>
                  </div>
                  <ActionForm action={completeTaskAction} values={{ community: c.id, task: t.id }}>
                    <Submit className="min-h-14 min-w-20" busy="…" testId="task-done">
                      Done
                      <span className="sr-only">
                        : {g.title} {t.name ?? t.phone}
                      </span>
                    </Submit>
                  </ActionForm>
                </li>
              ))}
            </ul>
          </Section>
        );
      })}
    </div>
  );
}
