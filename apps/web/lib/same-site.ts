/**
 * For forms that are sent to a route handler. Next checks its own server actions, but not these.
 * Browsers fill in Sec-Fetch-Site themselves, and a page cannot change it.
 */
export function isSameSitePost(headers: Pick<Headers, "get">, appUrl: string): boolean {
  const site = headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  return headers.get("origin") === new URL(appUrl).origin;
}
