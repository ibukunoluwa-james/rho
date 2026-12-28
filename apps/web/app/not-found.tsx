import Link from "next/link";
import { Shell } from "@/components/shell.tsx";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <Shell narrow>
      <h1 className="text-title mt-10 font-bold">There is nothing at this address</h1>
      <p className="mt-3">
        The link may be old, or part of it may be missing. If somebody gave you a join link, ask them to send
        it again.
      </p>
      <p className="mt-6 flex flex-wrap gap-3">
        <Link className="btn btn-main" href="/me">
          See my memberships
        </Link>
        <Link className="btn btn-plain" href="/dashboard">
          Go to my communities
        </Link>
      </p>
    </Shell>
  );
}
