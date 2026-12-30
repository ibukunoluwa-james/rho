import Link from "next/link";
import type { ReactNode } from "react";
import { Brand } from "@/components/ui.tsx";

export const appName = (): string => process.env.APP_NAME ?? "Rho";

export function Shell({
  children,
  nav,
  home = "/",
  narrow,
  hero,
}: {
  children: ReactNode;
  nav?: ReactNode;
  home?: string;
  narrow?: boolean;
  /** Goes from edge to edge at the top, in the night, together with the header. */
  hero?: ReactNode;
}) {
  const width = narrow ? "max-w-2xl" : "max-w-6xl";
  const header = (
    <header className={`mx-auto flex w-full ${width} items-center justify-between gap-4 px-4 py-3`}>
      <Brand name={appName()} href={home} />
      {nav && <div className="flex items-center gap-1">{nav}</div>}
    </header>
  );
  return (
    <div className="flex min-h-dvh flex-col">
      {hero ? (
        <div className="night">
          {header}
          <div className={`mx-auto w-full ${width} px-4`}>{hero}</div>
        </div>
      ) : (
        header
      )}
      <main
        id="main"
        tabIndex={-1}
        className={`mx-auto w-full ${width} flex-1 px-4 pb-20 pt-4 focus:outline-none`}
      >
        {children}
      </main>
      <footer className={`mx-auto flex w-full ${width} flex-wrap gap-x-6 gap-y-1 px-4 pb-8 text-soft`}>
        <Link className="inline-flex min-h-11 items-center hover:underline" href="/privacy">
          Privacy
        </Link>
        {process.env.TERMS_URL && (
          <a className="inline-flex min-h-11 items-center hover:underline" href={process.env.TERMS_URL}>
            Terms
          </a>
        )}
        {process.env.SUPPORT_EMAIL && (
          <a
            className="inline-flex min-h-11 items-center hover:underline"
            href={`mailto:${process.env.SUPPORT_EMAIL}`}
          >
            Contact
          </a>
        )}
      </footer>
    </div>
  );
}

export function NavLink({ href, children, testId }: { href: string; children: ReactNode; testId?: string }) {
  return (
    <Link
      href={href}
      className="inline-flex min-h-11 items-center whitespace-nowrap px-2 font-semibold hover:underline sm:px-3"
      data-testid={testId}
    >
      {children}
    </Link>
  );
}
