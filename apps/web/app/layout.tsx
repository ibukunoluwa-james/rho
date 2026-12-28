import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { connection } from "next/server";
import type { ReactNode } from "react";
import "./globals.css";

/*
 * Atkinson Hyperlegible Next (SIL Open Font License, see fonts/OFL.txt). Drawn so that similar
 * letters and digits cannot be mixed up, which matters on pages full of names, codes and dates.
 */
const latin = localFont({
  src: "./fonts/atkinson-next-latin.woff2",
  weight: "200 800",
  variable: "--font-latin",
  display: "swap",
});
const latinExt = localFont({
  src: "./fonts/atkinson-next-latin-ext.woff2",
  weight: "200 800",
  variable: "--font-latin-ext",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+20A0-20AB, U+20AD-20C4, U+2C60-2C7F, U+A720-A7FF",
    },
  ],
});

const name = process.env.APP_NAME ?? "Rho";
export const metadata: Metadata = {
  title: { default: `${name}: paid communities that look after themselves`, template: `%s | ${name}` },
  description:
    "Members pay and are let into your Discord, Telegram or WhatsApp community. When their paid time ends, they are taken out.",
};
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#eaeff4" },
    { media: "(prefers-color-scheme: dark)", color: "#111a26" },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Every page gets its own script nonce, so none can be built ahead of time.
  await connection();
  return (
    <html lang="en" className={`${latin.variable} ${latinExt.variable}`}>
      <body>
        <a
          href="#main"
          className="btn btn-main sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50"
        >
          Skip to content
        </a>
        {children}
      </body>
    </html>
  );
}
