"use client";

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const code = typeof error === "object" && error !== null && "digest" in error ? String(error.digest) : null;
  return (
    <main id="main" className="mx-auto w-full max-w-2xl px-4 py-16">
      <h1 className="text-title font-bold">This page could not be loaded</h1>
      <p className="mt-3">
        Something failed on our side. Nothing you did was lost. Memberships and removals keep running.
      </p>
      <p className="mt-6 flex flex-wrap gap-3">
        <button type="button" className="btn btn-main" onClick={() => retry()}>
          Try again
        </button>
        <a className="btn btn-plain" href="/">
          Go to the start page
        </a>
      </p>
      {code && <p className="mt-6 text-soft">If you ask for help, give this code: {code}</p>}
    </main>
  );
}
