import type { ReactNode } from "react";
import { signOutCreator } from "@/app/login/actions.ts";
import { NavLink, Shell } from "@/components/shell.tsx";
import { currentCreator } from "@/lib/session.ts";

export const metadata = {
  title: { default: "My communities", template: "%s | My communities" },
  robots: { index: false },
};

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const creator = await currentCreator();
  const nav = creator && (
    <>
      <NavLink href="/dashboard" testId="nav-communities">
        Communities
      </NavLink>
      <NavLink href="/dashboard/account" testId="nav-account">
        Account
      </NavLink>
      <form action={signOutCreator}>
        <button
          type="submit"
          className="min-h-11 whitespace-nowrap px-2 font-semibold sm:px-3 hover:underline"
          data-testid="sign-out"
        >
          Sign out
        </button>
      </form>
    </>
  );
  return (
    <Shell home="/dashboard" nav={nav}>
      {children}
    </Shell>
  );
}
