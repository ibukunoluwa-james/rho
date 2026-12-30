"use client";
import {
  createContext,
  type ReactNode,
  startTransition,
  useActionState,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ActionResult } from "@/lib/action-result.ts";

export type FormAction = (previous: ActionResult | null, form: FormData) => Promise<ActionResult>;

const Pending = createContext(false);
const WrongField = createContext<{ field: string; message: string; id: string } | null>(null);

/** The place under a field where its own mistake is explained. */
export function Wrong({ name }: { name: string }) {
  const wrong = useContext(WrongField);
  const here = wrong?.field === name;
  return (
    <p
      id={here ? wrong.id : undefined}
      hidden={!here}
      data-wrong={name}
      className="mt-1 font-medium text-stop"
      data-testid={here ? "form-error" : undefined}
    >
      {here && wrong.message}
    </p>
  );
}

interface Problem {
  field?: string;
  message: string;
}

/** The first field that is empty or wrong. `data-missing` on it says what to do, if "fill this in" does not fit. */
function firstMistake(form: HTMLFormElement): Problem | null {
  for (const el of form.elements) {
    if (
      !(
        el instanceof HTMLInputElement ||
        el instanceof HTMLSelectElement ||
        el instanceof HTMLTextAreaElement
      )
    )
      continue;
    if (el.validity.valid) continue;
    const message = el.validity.valueMissing
      ? (el.dataset.missing ?? "Please fill this in.")
      : el.type === "email"
        ? "Please enter an email address, like ada@example.com."
        : el.validationMessage;
    return { field: el.name, message };
  }
  return null;
}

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
  const wrongId = useId();
  const [wrong, setWrong] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // Our own words, under the field, in place of the browser's bubbles. They are in the browser's
  // language and float away from the button. Without scripts the bubbles still work.
  useEffect(() => {
    if (form.current) form.current.noValidate = true;
  }, []);
  useLayoutEffect(() => {
    setProblem(state?.ok === false ? { field: state.field, message: state.message ?? "" } : null);
  }, [state]);
  // Before the page is painted, so the message does not jump from the end of the form to the field.
  useLayoutEffect(() => {
    const field = problem?.field;
    const found = field ? form.current?.elements.namedItem(field) : null;
    const input = found instanceof RadioNodeList ? found[0] : found;
    const spot = field && form.current?.querySelector(`[data-wrong="${CSS.escape(field)}"]`);
    if (!field || !spot || !(input instanceof HTMLElement)) return setWrong(null);
    setWrong(field);
    const before = input.getAttribute("aria-describedby");
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", before ? `${wrongId} ${before}` : wrongId);
    input.focus();
    return () => {
      input.removeAttribute("aria-invalid");
      if (before) input.setAttribute("aria-describedby", before);
      else input.removeAttribute("aria-describedby");
    };
  }, [problem, wrongId]);
  const shown = problem ?? (state?.ok ? state : null);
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
        const missing = firstMistake(e.currentTarget);
        setProblem(missing);
        if (missing) return;
        const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
        startTransition(() => run(data));
      }}
      onChange={(e) => {
        const field = e.target as unknown as HTMLInputElement;
        // Put right, so the message has done its work.
        if (problem?.field && field.name === problem.field && field.validity?.valid) setProblem(null);
      }}
    >
      {Object.entries(values ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <Pending.Provider value={pending}>
        <WrongField.Provider
          value={wrong && problem ? { field: wrong, message: problem.message, id: wrongId } : null}
        >
          {children}
        </WrongField.Provider>
      </Pending.Provider>
      <div aria-live="polite">
        {shown?.message && !pending && !wrong && (
          <p
            className={`mt-3 font-medium ${problem ? "text-stop" : ""}`}
            data-testid={problem ? "form-error" : "form-ok"}
          >
            {shown.message}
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
