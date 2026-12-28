"use client";
import { type ReactNode, useCallback, useId, useRef, useState } from "react";
import { ActionForm, type FormAction, Submit } from "@/components/form.tsx";
import type { ActionResult } from "@/lib/action-result.ts";

interface ConfirmProps {
  trigger: string;
  title: string;
  confirm: string;
  action: FormAction;
  values: Record<string, string>;
  /** Says what will happen, and holds any extra fields. */
  children: ReactNode;
  tone?: "stop" | "main";
  triggerTone?: "plain" | "main" | "stop";
  small?: boolean;
  testId: string;
}

/** Asks once more before something that cannot simply be undone. */
export function Confirm({
  trigger,
  title,
  confirm,
  action,
  values,
  children,
  tone = "stop",
  triggerTone = "plain",
  small,
  testId,
}: ConfirmProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [done, setDone] = useState<string | null>(null);
  const onDone = useCallback((result: ActionResult) => {
    if (!result.ok) return;
    dialog.current?.close();
    setDone(result.message ?? "Done.");
  }, []);
  return (
    <>
      <button
        type="button"
        className={`btn btn-${triggerTone} ${small ? "btn-small" : ""}`}
        data-testid={testId}
        onClick={() => {
          setDone(null);
          dialog.current?.showModal();
        }}
      >
        {trigger}
      </button>
      <span aria-live="polite" className={done ? "ml-3 font-medium" : "sr-only"}>
        {done}
      </span>
      <dialog ref={dialog} className="sheet" aria-labelledby={titleId}>
        <h2 id={titleId} className="text-xl font-bold">
          {title}
        </h2>
        <ActionForm action={action} values={values} onDone={onDone}>
          <div className="mt-3 space-y-4">{children}</div>
          <div className="mt-6 flex flex-wrap gap-3">
            <Submit tone={tone} testId={`${testId}-confirm`}>
              {confirm}
            </Submit>
            <button type="button" className="btn btn-plain" onClick={() => dialog.current?.close()}>
              Go back
            </button>
          </div>
        </ActionForm>
      </dialog>
    </>
  );
}
