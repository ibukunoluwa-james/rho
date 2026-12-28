import { Shell } from "@/components/shell.tsx";

export default function JoinNotFound() {
  return (
    <Shell narrow>
      <h1 className="text-title mt-6 font-bold">We cannot find this community</h1>
      <p className="mt-2">
        The link may be old or missing a letter. Ask the person who sent it for a new one.
      </p>
      <a className="btn btn-plain mt-6" href="/me">
        See my memberships
      </a>
    </Shell>
  );
}
