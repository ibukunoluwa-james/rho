"use client";
import "./globals.css";

export default function GlobalError({ retry }: { retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <title>Something failed</title>
        <main className="mx-auto w-full max-w-2xl px-4 py-16">
          <h1 className="text-title font-bold">This page could not be loaded</h1>
          <p className="mt-3">Something failed on our side. Please try again in a minute.</p>
          <button type="button" className="btn btn-main mt-6" onClick={() => retry()}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
