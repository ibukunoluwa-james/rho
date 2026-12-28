"use client";
import { startTransition, useActionState, useRef } from "react";
import { type ImportState, previewImportAction, startImportAction } from "@/app/dashboard/actions.ts";

/** Two steps with one file: look at what we understood, then start. */
export function ImportForm({ communityId }: { communityId: string }) {
  const form = useRef<HTMLFormElement>(null);
  const [look, runLook, looking] = useActionState<ImportState | null, FormData>(
    async (before, data) => (data.has("again") ? null : previewImportAction(before, data)),
    null,
  );
  const [saved, runSave, saving] = useActionState(startImportAction, null);
  const busy = looking || saving;
  const send = (run: (data: FormData) => void) => {
    if (busy || !form.current?.reportValidity()) return;
    const data = new FormData(form.current);
    startTransition(() => run(data));
  };
  const reset = () => {
    const data = new FormData();
    data.set("again", "1");
    startTransition(() => runLook(data));
  };
  const p = look?.preview;
  return (
    <form
      ref={form}
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        send(p ? runSave : runLook);
      }}
      data-testid="import-form"
    >
      <input type="hidden" name="community" value={communityId} />
      <label htmlFor="import-file" className="mb-1 block font-semibold">
        CSV file
      </label>
      {/* A new file needs a new look. */}
      <input
        id="import-file"
        name="file"
        type="file"
        accept=".csv,text/csv,text/plain"
        required
        onChange={reset}
        className="field"
        data-testid="import-file"
      />
      {!p && (
        <button type="submit" className="btn btn-main mt-4" aria-disabled={busy} data-testid="import-preview">
          {looking ? "Reading…" : "Check the file"}
        </button>
      )}
      <div aria-live="polite">
        {look && !look.ok && !looking && (
          <p className="mt-3 font-medium text-stop" data-testid="import-error">
            {look.message}
          </p>
        )}
        {p && !saved?.ok && (
          <div className="room mt-5 p-5" data-testid="import-result">
            <p className="text-lg font-bold">
              {p.ready} {p.ready === 1 ? "member" : "members"} ready to add
            </p>
            {p.expired > 0 && <p className="mt-1">{p.expired} have no paid time left and will be skipped.</p>}
            {p.sample.length > 0 && (
              <ul className="mt-3 text-soft">
                {p.sample.map((s) => (
                  <li key={`${s.who}-${s.until}`} className="break-words">
                    {s.who}, paid until {s.until}
                  </li>
                ))}
                {p.ready > p.sample.length && <li>and {p.ready - p.sample.length} more</li>}
              </ul>
            )}
            {p.problemCount > 0 && (
              <div className="mt-4">
                <p className="font-bold text-stop">
                  {p.problemCount} {p.problemCount === 1 ? "line has a problem" : "lines have problems"} and
                  will be skipped
                </p>
                <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto" data-testid="import-problems">
                  {p.problems.map((x) => (
                    <li key={x.line}>
                      Line {x.line}: {x.message}
                    </li>
                  ))}
                  {p.problemCount > p.problems.length && (
                    <li>and {p.problemCount - p.problems.length} more</li>
                  )}
                </ul>
              </div>
            )}
            {p.ready > 0 && (
              <button
                type="submit"
                className="btn btn-main mt-5"
                aria-disabled={busy}
                data-testid="import-start"
              >
                {saving ? "Adding…" : `Add ${p.ready} ${p.ready === 1 ? "member" : "members"}`}
              </button>
            )}
          </div>
        )}
        {saved?.message && !saving && (
          <p
            className={`mt-4 font-semibold ${saved.ok ? "" : "text-stop"}`}
            data-testid={saved.ok ? "import-done" : "import-error"}
          >
            {saved.message}
          </p>
        )}
      </div>
    </form>
  );
}
