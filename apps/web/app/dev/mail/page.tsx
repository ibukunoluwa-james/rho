import { listDevMail } from "@rho/engine";
import { notFound } from "next/navigation";
import { Shell } from "@/components/shell.tsx";
import { Empty, PageTitle, When } from "@/components/ui.tsx";
import { getCtx } from "@/lib/runtime.ts";

export const metadata = { title: "Test mailbox", robots: { index: false } };

/** Splits a message into words and links, so the links in it can be pressed. */
function parts(text: string): { key: number; value: string; isLink: boolean }[] {
  return text
    .split(/(https?:\/\/\S+)/)
    .map((value, key) => ({ key, value, isLink: /^https?:\/\//.test(value) }));
}

export default async function DevMail() {
  const { config, ...rest } = await getCtx();
  if (config.NODE_ENV === "production" && !config.DEMO_MODE) notFound();
  const mail = await listDevMail({ config, ...rest });
  return (
    <Shell narrow>
      <PageTitle lead="Emails that would have been sent. This page only exists on a test server.">
        Test mailbox
      </PageTitle>
      {mail.length === 0 && (
        <Empty title="No messages yet">Ask for a sign-in link, and it shows up here.</Empty>
      )}
      <ul className="space-y-4">
        {mail.map((m) => (
          <li key={m.id} className="room p-4" data-testid="mail">
            <p className="font-bold" data-testid="mail-subject">
              {m.subject}
            </p>
            <p className="text-soft">
              To <span data-testid="mail-to">{m.to}</span>, <When at={m.at} />
            </p>
            <p className="mt-3 whitespace-pre-line break-words">
              {parts(m.text).map((p) =>
                p.isLink ? (
                  <a key={p.key} className="link" href={p.value} data-testid="mail-link">
                    {p.value}
                  </a>
                ) : (
                  <span key={p.key}>{p.value}</span>
                ),
              )}
            </p>
          </li>
        ))}
      </ul>
    </Shell>
  );
}
