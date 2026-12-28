import Link from "next/link";

export default function NotFound() {
  return (
    <div className="max-w-2xl">
      <h1 className="text-title font-bold">We could not find that</h1>
      <p className="mt-3">
        It may have been deleted, or it belongs to a different account. Check which email address you signed
        in with.
      </p>
      <Link className="btn btn-main mt-6" href="/dashboard">
        Go to my communities
      </Link>
    </div>
  );
}
