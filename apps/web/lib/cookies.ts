export type CookieKind = "creator" | "member" | "browser";

export interface CookieOptions {
  httpOnly: true;
  sameSite: "lax";
  secure: boolean;
  path: "/";
  maxAge: number;
}

/** `__Host-` makes browsers refuse the cookie from another subdomain or over plain http. */
export function cookieName(kind: CookieKind, secure: boolean): string {
  return `${secure ? "__Host-" : ""}rho_${kind}`;
}

export function cookieOptions(secure: boolean, days: number): CookieOptions {
  return { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: Math.round(days * 86_400) };
}

export function isSecureSite(appUrl: string): boolean {
  return appUrl.startsWith("https://");
}
