import { resolve } from "node:path";
import type { NextConfig } from "next";

const repoRoot = resolve(import.meta.dirname, "../..");
const isHttps = (process.env.APP_URL ?? "").startsWith("https://");

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  ...(isHttps ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }] : []),
];
/** These addresses hold one-time secrets, so nothing may pass them on. */
const secretPaths = ["/login/:path*", "/claim/:path*", "/api/auth/:path*"];

const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot },
  poweredByHeader: false,
  reactStrictMode: true,
  transpilePackages: ["@rho/core", "@rho/db", "@rho/engine", "@rho/payments", "@rho/platforms"],
  serverExternalPackages: [
    "pg",
    "pg-boss",
    "discord.js",
    "@discordjs/rest",
    "grammy",
    "nodemailer",
    "pino",
    "stripe",
  ],
  // The repo uses the native TypeScript 7, which Next cannot call. `npm run typecheck` covers this app.
  typescript: { ignoreBuildErrors: true },
  experimental: {
    // Member lists of 50,000 rows are a few megabytes.
    serverActions: { bodySizeLimit: "8mb" },
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      ...secretPaths.map((source) => ({
        source,
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      })),
    ];
  },
};
export default config;
