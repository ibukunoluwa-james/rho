"use client";
import { useRouter } from "next/navigation";
import { startTransition, useActionState, useEffect, useState } from "react";
import { type PhoneState, startPhoneAction } from "@/app/join/actions.ts";

/** After this long the code has run out, so there is nothing left to wait for. */
const GIVE_UP_MS = 15 * 60_000;

/** Proves a phone number: the visitor sends us a ready-made WhatsApp message, and we see who sent it. */
export function PhoneCheck({ slug }: { slug: string }) {
  const [state, start, pending] = useActionState<PhoneState | null, FormData>(startPhoneAction, null);
  const router = useRouter();
  const [phase, setPhase] = useState<"waiting" | "done" | "late">("waiting");
  const code = state?.code;

  useEffect(() => {
    if (!code) return;
    setPhase("waiting");
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const look = async () => {
      try {
        const res = await fetch(`/api/join/${encodeURIComponent(slug)}/phone`, {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code }),
        });
        const body: unknown = res.ok ? await res.json() : null;
        if (stopped) return;
        if (typeof body === "object" && body !== null && "done" in body && body.done === true) {
          setPhase("done");
          router.refresh();
          return;
        }
      } catch {
        // Offline for a moment. The next look will do.
      }
      if (stopped) return;
      if (Date.now() - started > GIVE_UP_MS) setPhase("late");
      else timer = setTimeout(look, 2_000);
    };
    timer = setTimeout(look, 2_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [code, slug, router]);

  const begin = () => startTransition(() => start(new FormData()));
  if (!state?.waLink || !code || phase === "late")
    return (
      <div data-testid="phone-check">
        <p>
          We check your WhatsApp number, so the right person gets in. You send us one message that is already
          written. It costs nothing.
        </p>
        <button
          type="button"
          className="btn btn-main mt-4"
          aria-disabled={pending}
          onClick={() => !pending && begin()}
          data-testid="phone-start"
        >
          {pending ? "One moment…" : "Check my number"}
        </button>
        <p aria-live="polite" className="mt-3 font-medium text-stop">
          {phase === "late"
            ? "The code has run out. Press the button to get a new one."
            : state && !state.ok
              ? state.message
              : ""}
        </p>
      </div>
    );
  return (
    <div data-testid="phone-check">
      <p>Open WhatsApp and send the message without changing it. Then come back to this page.</p>
      <a
        className="btn btn-main mt-4"
        href={state.waLink}
        target="_blank"
        rel="noreferrer"
        data-testid="phone-open"
      >
        Open WhatsApp
      </a>
      <p className="mt-4">
        Your code is{" "}
        <strong className="tracking-wider" data-testid="phone-code">
          {code}
        </strong>
        .
      </p>
      <p aria-live="polite" className="mt-2 text-soft">
        {phase === "done"
          ? "Your number is confirmed."
          : "Waiting for your message. This page moves on by itself."}
      </p>
    </div>
  );
}
