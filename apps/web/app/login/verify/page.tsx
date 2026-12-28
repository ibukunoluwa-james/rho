import { Shell } from "@/components/shell.tsx";
import { first } from "@/lib/input.ts";

export const metadata = { title: "Sign in" };

/**
 * Opening the link does nothing yet. Mail scanners open links too, and would use it up before the
 * person gets to it.
 */
export default async function Verify({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const token = first((await searchParams).token);
  return (
    <Shell narrow>
      <h1 className="text-title mt-6 font-bold">One more tap</h1>
      <p className="mt-2 text-soft">Press the button to sign in on this device.</p>
      <form method="post" action="/api/auth/email" className="mt-6">
        <input type="hidden" name="token" value={token} />
        <button type="submit" className="btn btn-main min-h-12 px-6" data-testid="verify-signin">
          Sign in
        </button>
      </form>
    </Shell>
  );
}
