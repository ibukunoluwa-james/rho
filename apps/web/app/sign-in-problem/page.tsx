import Link from "next/link";
import { Shell } from "@/components/shell.tsx";
import { first } from "@/lib/input.ts";

export const metadata = { title: "Sign-in did not finish" };

export default async function SignInProblem({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const why = first((await searchParams).why);
  const text =
    why === "off"
      ? "Signing in with Discord is not set up on this server. Please contact the organiser."
      : why === "busy"
        ? "There were many sign-ins from your network. Please wait a few minutes, then try again."
        : "The sign-in took longer than ten minutes, was already used, or was started in a different browser. Go back to the link you came from and start again.";
  return (
    <Shell narrow>
      <h1 className="text-title mt-10 font-bold">The sign-in did not finish</h1>
      <p className="mt-3" data-testid="signin-problem">
        {text}
      </p>
      <p className="mt-6">
        <Link className="btn btn-main" href="/me">
          See my memberships
        </Link>
      </p>
    </Shell>
  );
}
