"use client";
import { useEffect, useRef, useState } from "react";
import { Submit } from "@/components/form.tsx";

export interface PlanPrice {
  id: string;
  /** "$12" */
  price: string;
  /** "Monthly, $12 every month. Renews on its own until you turn it off." */
  text: string;
}

/** The pay button, with what it costs. On a phone the chosen plan is long out of sight by then. */
export function PayButton({ plans, chosen }: { plans: readonly PlanPrice[]; chosen: string | null }) {
  const [id, setId] = useState(chosen);
  const here = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const form = here.current?.closest("form");
    if (!form) return;
    const read = () => setId(String(new FormData(form).get("plan") ?? "") || null);
    // A browser may bring back an earlier choice before this runs.
    read();
    form.addEventListener("change", read);
    return () => form.removeEventListener("change", read);
  }, []);
  const plan = plans.find((p) => p.id === id);
  return (
    <div ref={here}>
      <p className="mb-3" data-testid="chosen-plan">
        {plan ? plan.text : <span className="text-soft">Choose a plan above to see what you pay.</span>}
      </p>
      <Submit busy="Opening the payment page…" testId="join-pay">
        {plan ? `Continue to pay ${plan.price}` : "Continue to payment"}
      </Submit>
    </div>
  );
}
