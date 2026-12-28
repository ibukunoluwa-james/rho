import { signOutMember } from "@/app/login/actions.ts";
import { PhoneCheck } from "@/components/member/phone-check.tsx";

/** The way in for a member: Discord's own sign-in, or a WhatsApp message that proves the number. */
export function MemberSignIn({
  platform,
  slug,
  discordHref,
  discordReady,
}: {
  platform: "discord" | "whatsapp";
  slug: string;
  discordHref: string;
  discordReady: boolean;
}) {
  if (platform === "whatsapp") return <PhoneCheck slug={slug} />;
  if (!discordReady)
    return (
      <p className="text-soft">
        Signing in with Discord is not set up here yet. Please contact the organiser.
      </p>
    );
  return (
    <>
      <a className="btn btn-main" href={discordHref} data-testid="continue-discord">
        Continue with Discord
      </a>
      <p className="mt-2 max-w-md text-[0.9375rem] text-soft">
        Discord asks if we may see your name and email address, and add you to this one server. We cannot read
        your messages.
      </p>
    </>
  );
}

export function SignedInAs({ name, back }: { name: string; back: string }) {
  return (
    <form action={signOutMember} className="flex flex-wrap items-center gap-x-3">
      <input type="hidden" name="next" value={back} />
      <span>
        Signed in as <strong data-testid="signed-in-as">{name}</strong>
      </span>
      <button type="submit" className="link min-h-11" data-testid="member-sign-out">
        Use a different account
      </button>
    </form>
  );
}
