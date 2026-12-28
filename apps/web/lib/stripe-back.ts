import "server-only";
import { isId } from "@/lib/input.ts";

/** The community the creator was setting up, and the page they left for Stripe. */
export function stripeOrigin(request: Request): { communityId?: string; page: string } {
  const community = new URL(request.url).searchParams.get("community") ?? "";
  return isId(community)
    ? { communityId: community, page: `/dashboard/c/${community}/setup` }
    : { page: "/dashboard/account" };
}
