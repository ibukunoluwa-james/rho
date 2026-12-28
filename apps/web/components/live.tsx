"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";

/** Looks at an address every few seconds and redraws the page when its answer changes. */
export function LiveStatus({
  url,
  version,
  fastMs = 2_000,
}: {
  url: string;
  version: string;
  fastMs?: number;
}) {
  const router = useRouter();
  const seen = useRef(version);
  useEffect(() => {
    seen.current = version;
  }, [version]);
  useEffect(() => {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const look = async () => {
      if (document.visibilityState === "visible") {
        try {
          const res = await fetch(url, { cache: "no-store", headers: { accept: "application/json" } });
          const body: unknown = res.ok ? await res.json() : null;
          const next =
            typeof body === "object" && body !== null && "version" in body
              ? String(body.version)
              : seen.current;
          if (!stopped && next !== seen.current) {
            seen.current = next;
            router.refresh();
          }
        } catch {
          // Offline for a moment. The next look will do.
        }
      }
      // After five minutes something is slow, so look less often.
      if (!stopped) timer = setTimeout(look, Date.now() - started < 300_000 ? fastMs : 15_000);
    };
    timer = setTimeout(look, fastMs);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [url, router, fastMs]);
  return null;
}

/** Redraws the page while something runs in the background. */
export function RefreshEvery({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, seconds * 1000);
    return () => clearInterval(timer);
  }, [seconds, router]);
  return null;
}
