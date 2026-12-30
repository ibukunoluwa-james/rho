"use client";
import Link from "next/link";
import { useId, useRef, useState } from "react";
import { ActionForm, type FormAction, Submit } from "@/components/form.tsx";

interface Stranger {
  externalUserId: string;
  membershipId: string | null;
  displayName?: string;
}
type Choice = "keep" | "remove";
const CHOICES: { value: Choice; label: string }[] = [
  { value: "keep", label: "Let stay for free" },
  { value: "remove", label: "Remove" },
];
const NAMED = 10;
const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);
const nameOf = (p: Stranger) => p.displayName ?? `the account ${p.externalUserId}`;

/** Who stays and who goes. Nobody is chosen for you, and the last question says the names. */
export function CheckList({
  strangers,
  place,
  members,
  action,
  values,
  fromList,
}: {
  strangers: Stranger[];
  /** "server" or "group". */
  place: string;
  /** Address of the member pages. */
  members: string;
  action: FormAction;
  values: Record<string, string>;
  /** People on the creator's own list whose account we do not know yet. */
  fromList: { waiting: number; likely: Record<string, string>; claiming: boolean };
}) {
  const [chosen, setChosen] = useState<ReadonlyMap<string, Choice>>(new Map());
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const of = (c: Choice) => strangers.filter((p) => chosen.get(p.externalUserId) === c);
  const [staying, going] = [of("keep"), of("remove")];
  const rest = strangers.length - staying.length - going.length;
  const all = (c: Choice | null) =>
    setChosen(new Map(c ? strangers.map((p) => [p.externalUserId, c] as const) : []));
  const ask = going.length > 0 ? `Remove ${people(going.length)}` : `Let ${people(staying.length)} stay`;
  return (
    <ActionForm
      action={action}
      values={values}
      testId="approve-form"
      onDone={() => {
        dialog.current?.close();
        all(null);
      }}
    >
      {[...chosen].map(([id, c]) => (
        <input key={id} type="hidden" name={c} value={id} />
      ))}
      {strangers.length > 2 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-plain btn-small" onClick={() => all("keep")}>
            Let all stay
          </button>
          {/* They may be people who paid somewhere else, so each one deserves a look. */}
          {!(fromList.claiming && fromList.waiting > 0) && (
            <button
              type="button"
              className="btn btn-plain btn-small"
              onClick={() => all("remove")}
              data-testid="remove-all"
            >
              Remove all
            </button>
          )}
        </div>
      )}
      <ul className="room max-h-[60vh] divide-y divide-line overflow-y-auto">
        {strangers.map((p) => (
          <li key={p.externalUserId} className="px-4 py-2.5" data-testid="stranger">
            <fieldset className="flex flex-wrap items-center gap-x-6">
              <legend className="sr-only">{nameOf(p)}</legend>
              <div className="min-w-0 flex-1 basis-56">
                <p className="break-words font-semibold">{p.displayName ?? "Unknown name"}</p>
                <p className="break-words text-[0.9375rem] text-soft">
                  {p.membershipId ? (
                    <Link className="link" href={`${members}/${p.membershipId}`}>
                      Was a member before
                    </Link>
                  ) : (
                    `Account ID ${p.externalUserId}`
                  )}
                </p>
                {fromList.likely[p.externalUserId] && (
                  <p className="break-words font-medium" data-testid="likely">
                    Perhaps {fromList.likely[p.externalUserId]} from your list
                  </p>
                )}
              </div>
              {CHOICES.map((c) => (
                <label key={c.value} className="flex min-h-11 items-center gap-2 font-medium">
                  <input
                    type="radio"
                    // Read from the hidden fields above. This name only ties the two buttons together.
                    name={`choice-${p.externalUserId}`}
                    checked={chosen.get(p.externalUserId) === c.value}
                    onChange={() => setChosen(new Map(chosen).set(p.externalUserId, c.value))}
                    className="choice mt-0"
                    data-testid={`choose-${c.value}`}
                  />
                  {c.label}
                </label>
              ))}
            </fieldset>
          </li>
        ))}
      </ul>
      {chosen.size > 0 ? (
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            className={`btn ${going.length > 0 ? "btn-stop" : "btn-main"}`}
            onClick={() => dialog.current?.showModal()}
            data-testid="check-approve"
          >
            {ask}
          </button>
          <button type="button" className="btn btn-plain" onClick={() => all(null)} data-testid="check-clear">
            Clear {chosen.size === 1 ? "my choice" : "my choices"}
          </button>
        </div>
      ) : (
        <p className="mt-4 text-soft">Choose for one person or more. Nothing happens to the others.</p>
      )}
      <dialog ref={dialog} className="sheet" aria-labelledby={titleId}>
        <h2 id={titleId} className="text-xl font-bold">
          {going.length > 0 ? `${ask} from the ${place}?` : `${ask} for free?`}
        </h2>
        {going.length > 0 && (
          <>
            <Names list={going} testId="going" />
            <p className="mt-3">They lose access now.</p>
            {fromList.waiting > 0 && (
              <p className="mt-3" data-testid="going-warning">
                {people(fromList.waiting)} from your own list did not claim a place yet. Please make sure that
                nobody here is one of them.
              </p>
            )}
          </>
        )}
        {staying.length > 0 && (
          <>
            {going.length > 0 && <p className="mt-3">These stay, for free and with no end date:</p>}
            <Names list={staying} testId="staying" />
            {going.length === 0 && <p className="mt-3">Their free place has no end date.</p>}
          </>
        )}
        {rest > 0 && (
          <p className="mt-3 text-soft">
            {people(rest)} without a choice {rest === 1 ? "stays" : "stay"} inside as before.
          </p>
        )}
        <div className="mt-6 flex flex-wrap gap-3">
          <Submit
            tone={going.length > 0 ? "stop" : "main"}
            busy={going.length > 0 ? "Removing…" : "One moment…"}
            testId="check-approve-confirm"
          >
            {going.length > 0 ? `${ask} now` : "Let them stay"}
          </Submit>
          <button type="button" className="btn btn-plain" onClick={() => dialog.current?.close()}>
            Go back
          </button>
        </div>
      </dialog>
    </ActionForm>
  );
}

function Names({ list, testId }: { list: Stranger[]; testId: string }) {
  const more = list.length - NAMED;
  return (
    <ul className="mt-3 font-semibold" data-testid={testId}>
      {list.slice(0, NAMED).map((p) => (
        <li key={p.externalUserId} className="break-words">
          {nameOf(p)}
        </li>
      ))}
      {more > 0 && <li>and {more} more</li>}
    </ul>
  );
}
