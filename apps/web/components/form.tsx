"use client";
import {
  createContext,
  type ReactNode,
  startTransition,
  useActionState,
  useContext,
  useEffect,
  useRef,
} from "react";
import type { ActionResult } from "@/lib/action-result.ts";

export type FormAction = (previous: ActionResult | null, form: FormData) => Promise<ActionResult>;

const Pending = createContext(false);

interface ActionFormProps {
  action: FormAction;
  children: ReactNode;
  /** Sent along with the form, for example which member it is about. */
  values?: Record<string, string>;
  className?: string;
  testId?: string;
  /** Clears the fields after success. Off for forms that edit something. */
  clearOnOk?: boolean;
  onDone?: (result: ActionResult) => void;
}

/**
 * A form that stays filled in when something is wrong, says what happened, and ignores a second
 * press while it is busy.
 */
export function ActionForm({
  action,
  children,
  values,
  className,
  testId,
  clearOnOk,
  onDone,
}: ActionFormProps) {
  const [state, run, pending] = useActionState(action, null);
  const form = useRef<HTMLFormElement>(null);
  const told = useRef<ActionResult | null>(null);
  useEffect(() => {
    if (!state || told.current === state) return;
    told.current = state;
    if (state.ok && clearOnOk) form.current?.reset();
    onDone?.(state);
  }, [state, clearOnOk, onDone]);

  return (
    <form
      ref={form}
      action={run}
      className={className}
      data-testid={testId}
      aria-busy={pending}
      onSubmit={(e) => {
        // React empties a form after its action. People should not have to type everything again.
        e.preventDefault();
        if (pending) return;
        const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
        startTransition(() => run(data));
      }}
    >
      {Object.entries(values ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <Pending.Provider value={pending}>{children}</Pending.Provider>
      <div aria-live="polite">
        {state?.message && !pending && (
          <p
            className={`mt-3 font-medium ${state.ok ? "" : "text-stop"}`}
            data-testid={state.ok ? "form-ok" : "form-error"}
          >
            {state.message}
          </p>
        )}
        {state?.link && !pending && (
          <p className="mt-3">
            <a
              className="btn btn-main"
              href={state.link}
              target="_blank"
              rel="noreferrer"
              data-testid="form-link"
            >
              Open the link
            </a>
          </p>
        )}
      </div>
    </form>
  );
}

interface SubmitProps {
  children: ReactNode;
  busy?: string;
  tone?: "main" | "plain" | "stop";
  small?: boolean;
  className?: string;
  testId?: string;
  name?: string;
  value?: string;
}

export function Submit({
  children,
  busy = "One moment…",
  tone = "main",
  small,
  className = "",
  testId,
  name,
  value,
}: SubmitProps) {
  const pending = useContext(Pending);
  return (
    <button
      type="submit"
      aria-disabled={pending}
      name={name}
      value={value}
      data-testid={testId}
      className={`btn btn-${tone} ${small ? "btn-small" : ""} ${className}`}
    >
      {pending ? busy : children}
    </button>
  );
}
