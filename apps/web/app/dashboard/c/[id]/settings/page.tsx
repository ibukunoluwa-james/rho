import { listExemptions } from "@rho/engine";
import { addExemptionAction, removeExemptionAction, saveSettingsAction } from "@/app/dashboard/actions.ts";
import { Confirm } from "@/components/confirm.tsx";
import { ActionForm, Submit } from "@/components/form.tsx";
import { Day, Empty, Field, PageTitle, Section } from "@/components/ui.tsx";
import { PLACE_NAME } from "@/lib/history.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCommunity } from "@/lib/session.ts";

export const metadata = { title: "Settings" };

const KIND = { staff: "Staff", guest: "Guest", bot: "Bot", gift: "Gift" } as const;
const FIND_ID = {
  discord:
    "In Discord, turn on Developer Mode under Advanced, then right-click the person and choose Copy User ID.",
  telegram: "The person’s Telegram user ID, a number.",
  whatsapp: "The phone number with country code, like +2348012345678.",
} as const;

export default async function Settings({ params }: { params: Promise<{ id: string }> }) {
  const { creator, community: c } = await requireCommunity((await params).id, "/settings");
  const exemptions = await listExemptions(await getCtx(), creator.id, c.id);
  const place = PLACE_NAME[c.platform];
  return (
    <>
      <PageTitle>Settings</PageTitle>
      <ActionForm
        action={saveSettingsAction}
        values={{ community: c.id }}
        className="max-w-2xl space-y-6"
        testId="settings-form"
      >
        <Field label="Name" name="name">
          {({ id }) => (
            <input
              id={id}
              name="name"
              required
              minLength={2}
              maxLength={80}
              defaultValue={c.name}
              className="field"
              data-testid="settings-name"
            />
          )}
        </Field>
        <Field label="Description" name="description" hint="Shown on your join page.">
          {({ id, describedBy }) => (
            <textarea
              id={id}
              name="description"
              rows={3}
              maxLength={2000}
              defaultValue={c.description ?? ""}
              aria-describedby={describedBy}
              className="field"
              data-testid="settings-description"
            />
          )}
        </Field>
        <Field
          label="Terms"
          name="terms"
          hint="Shown on your join page, below our own points about payments and access. Say what members get, how refunds work, and what gets somebody removed."
        >
          {({ id, describedBy }) => (
            <textarea
              id={id}
              name="terms"
              rows={6}
              maxLength={10_000}
              defaultValue={c.termsText ?? ""}
              aria-describedby={describedBy}
              className="field"
              data-testid="settings-terms"
            />
          )}
        </Field>
        <Field
          label="Contact for members"
          name="support"
          hint="An email address, a username or a link. Shown when something goes wrong."
        >
          {({ id, describedBy }) => (
            <input
              id={id}
              name="support"
              maxLength={200}
              defaultValue={c.supportContact ?? ""}
              aria-describedby={describedBy}
              className="field"
              data-testid="settings-support"
            />
          )}
        </Field>
        <Field
          label="Extra time after a failed payment"
          name="windowDays"
          hint="Access continues this long while we try the payment again. For members whose plan renews."
        >
          {({ id, describedBy }) => (
            <select
              id={id}
              name="windowDays"
              defaultValue={Math.round(c.renewalWindowHours / 24)}
              aria-describedby={describedBy}
              className="field max-w-48"
              data-testid="settings-window"
            >
              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? "1 day" : `${d} days`}
                </option>
              ))}
            </select>
          )}
        </Field>
        {c.platform === "discord" && (
          <fieldset>
            <legend className="mb-2 font-semibold">When access ends</legend>
            <div className="room divide-y divide-line">
              {(
                [
                  ["kick", "Remove them from the server", "For servers that are only for paying members."],
                  [
                    "role",
                    "Only take away the paid role",
                    "For servers with free channels. They stay, but lose the paid ones.",
                  ],
                ] as const
              ).map(([value, label, hint]) => (
                <label key={value} className="flex gap-3 p-4 has-checked:bg-glow">
                  <input
                    type="radio"
                    name="removalStyle"
                    value={value}
                    defaultChecked={c.removalStyle === value}
                    className="choice"
                    data-testid={`removal-${value}`}
                  />
                  <span>
                    <span className="block font-bold">{label}</span>
                    <span className="text-soft">{hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        <Submit testId="settings-save">Save settings</Submit>
      </ActionForm>

      <Section
        title="Staff and guests"
        lead={`These accounts can be in the ${place} without paying. Member checks leave them alone.`}
      >
        {exemptions.length === 0 ? (
          <Empty title="Nobody yet">
            {c.platform === "whatsapp"
              ? "Add people who help you run the group."
              : "Admins of the platform are never removed. Add everybody else who should stay for free, such as moderators and other bots."}
          </Empty>
        ) : (
          <ul className="room max-w-2xl divide-y divide-line" data-testid="exemptions">
            {exemptions.map((e) => (
              <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div className="min-w-0 break-words">
                  <p className="font-semibold">{e.label ?? e.externalUserId}</p>
                  <p className="text-[0.9375rem] text-soft">
                    {KIND[e.kind]}, {e.externalUserId}
                    {e.endsAt && (
                      <>
                        , until <Day at={e.endsAt} /> (UTC)
                      </>
                    )}
                  </p>
                </div>
                <Confirm
                  trigger="End"
                  title={`End the free place of ${e.label ?? e.externalUserId}?`}
                  confirm="End it"
                  action={removeExemptionAction}
                  values={{ community: c.id, account: e.externalUserId }}
                  small
                  testId="exemption-remove"
                >
                  <p>If they have no paid time, they can be removed from the {place}.</p>
                </Confirm>
              </li>
            ))}
          </ul>
        )}
        <h3 className="mt-8 text-lg font-bold">Add somebody</h3>
        <ActionForm
          action={addExemptionAction}
          values={{ community: c.id }}
          className="mt-3 grid max-w-2xl gap-4 sm:grid-cols-2"
          testId="exemption-form"
          clearOnOk
        >
          <Field
            label={c.platform === "whatsapp" ? "Phone number" : "Account ID"}
            name="account"
            hint={FIND_ID[c.platform]}
            scope="ex"
          >
            {({ id, describedBy }) => (
              <input
                id={id}
                name="account"
                required
                inputMode="numeric"
                pattern="\+?[0-9]{3,25}"
                title="Only digits"
                aria-describedby={describedBy}
                className="field"
                data-testid="exemption-account"
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Name" name="label" hint="So you recognise them here." scope="ex">
            {({ id, describedBy }) => (
              <input
                id={id}
                name="label"
                maxLength={80}
                aria-describedby={describedBy}
                className="field"
                data-testid="exemption-label"
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Why" name="kind" scope="ex">
            {({ id }) => (
              <select id={id} name="kind" defaultValue="staff" className="field" data-testid="exemption-kind">
                {Object.entries(KIND).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Until (optional)" name="endsAt" hint="End of that day, UTC." scope="ex">
            {({ id, describedBy }) => (
              <input
                id={id}
                name="endsAt"
                type="date"
                aria-describedby={describedBy}
                className="field"
                data-testid="exemption-until"
              />
            )}
          </Field>
          <div className="sm:col-span-2">
            <Submit tone="plain" testId="exemption-add">
              Add to the list
            </Submit>
          </div>
        </ActionForm>
      </Section>
    </>
  );
}
