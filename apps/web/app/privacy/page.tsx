import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { appName, Shell } from "@/components/shell.tsx";
import { PageTitle, Section } from "@/components/ui.tsx";

export const metadata: Metadata = { title: "Privacy" };
// The names and addresses below come from the settings of the running service, not of the build.
export const dynamic = "force-dynamic";

/** What we really store, in plain words. Change it together with packages/db/src/schema.ts. */
export default function Privacy() {
  const name = appName();
  const operator = process.env.OPERATOR_NAME?.trim();
  const contact = process.env.SUPPORT_EMAIL?.trim();
  return (
    <Shell narrow>
      <PageTitle lead={`What ${name} stores about you, who sees it, and how you get rid of it.`}>
        Privacy
      </PageTitle>
      <Section title="If you joined a community">
        <List
          items={[
            "Your name, email address and country, as you typed them.",
            "Your account on Discord, Telegram or WhatsApp: the username, and the account ID or phone number. On Discord also the permission to add you to servers, encrypted.",
            "What you paid, when, and for which plan. We never see your card number. That stays with Stripe, Paystack or Telegram.",
            "When you were let in and taken out, and the messages we sent you.",
          ]}
        />
        <p className="mt-4">
          The organiser of the community sees all of this for their own community. Organisers of other
          communities do not. Your payment goes to the organiser, through the payment provider they chose.
        </p>
      </Section>
      <Section title="If you run a community">
        <List
          items={[
            "Your email address. You sign in with a link, so there is no password.",
            "Your communities, plans and members, and the lists you upload.",
            "The connection to your payment account and your bot. Keys are encrypted.",
          ]}
        />
      </Section>
      <Section title="What we use it for">
        <p>
          To take the payment, let the right person in, warn them before their time ends, and take them out.
          There are no ads and no trackers, and we do not sell data. The only cookies keep you signed in and
          guard the forms.
        </p>
      </Section>
      <Section title="Your copy, and the end of it">
        <p>
          Members can{" "}
          <Link className="link" href="/me">
            download or delete their data
          </Link>{" "}
          at any time. Deleting removes your name, email address, country, account ID and sign-ins. The
          amounts and dates of payments stay, because organisers have to keep them for tax. If an organiser
          blocked you, the account ID stays too, or the block would stop working.
        </p>
      </Section>
      {(operator || contact) && (
        <Section title="Who is responsible">
          <p>
            {operator && `This service is run by ${operator}. `}
            {contact && (
              <>
                Questions about your data go to{" "}
                <a className="link" href={`mailto:${contact}`}>
                  {contact}
                </a>
                .
              </>
            )}
          </p>
        </Section>
      )}
    </Shell>
  );
}

function List({ items }: { items: ReactNode[] }) {
  return (
    <ul className="list-disc space-y-1.5 pl-5">
      {items.map((x, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
        <li key={i}>{x}</li>
      ))}
    </ul>
  );
}
