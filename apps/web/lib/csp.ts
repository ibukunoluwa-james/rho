/** Where a form on our pages may lead: payment pages and sign-in pages. */
const FORM_TARGETS = [
  "https://checkout.stripe.com",
  "https://connect.stripe.com",
  "https://billing.stripe.com",
  "https://checkout.paystack.com",
  "https://discord.com",
];

export function contentSecurityPolicy(nonce: string, env: Record<string, string | undefined>): string {
  const isDev = env.NODE_ENV === "development";
  const isLocal = isDev || env.DEMO_MODE === "true" || env.DEMO_MODE === "1";
  // The local stand-ins for Stripe, Paystack and Discord run on this computer.
  const forms = [...FORM_TARGETS, ...(isLocal ? ["http://localhost:*", "http://127.0.0.1:*"] : [])];
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' ${isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "img-src 'self' data: https://cdn.discordapp.com",
    "font-src 'self'",
    `connect-src 'self'${isDev ? " ws:" : ""}`,
    "object-src 'none'",
    "base-uri 'none'",
    `form-action 'self' ${forms.join(" ")}`,
    "frame-ancestors 'none'",
    ...(env.APP_URL?.startsWith("https://") ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}
