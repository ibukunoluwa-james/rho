import Link from "next/link";
import type { ReactNode } from "react";
import { Brand } from "@/components/ui.tsx";

export const appName = (): string => process.env.APP_NAME ?? "Rho";

export function Shell({
  children,
  nav,
  home = "/",
  narrow,
}: {
  children: ReactNode;
  nav?: ReactNode;
  home?: string;
  narrow?: boolean;
}) {
  const width = narrow ? "max-w-2xl" : "max-w-6xl";
  return (
    <div className="flex min-h-dvh flex-col">
      <header className={`mx-auto flex w-full ${width} items-center justify-between gap-4 px-4 py-3`}>
        <Brand name={appName()} href={home} />
        {nav && <div className="flex items-center gap-1">{nav}</div>}
      </header>
      <main
        id="main"
        tabIndex={-1}
        className={`mx-auto w-full ${width} flex-1 px-4 pb-20 pt-4 focus:outline-none`}
      >
        {children}
      </main>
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
