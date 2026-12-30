import { CLAIM_PERIOD_DAYS, DAY } from "@rho/core";
import { hashSecret, hmac, schema as s } from "@rho/db";
import { normalizePhone } from "@rho/platforms";
import { and, count, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { ownCommunity, UserError } from "./communities.ts";
import { type Ctx, errorText, inTx } from "./context.ts";
import { cleanDetails, ensureMembership } from "./joining.ts";
import { grant } from "./members.ts";
import { toEmail } from "./messages.ts";
import { botLink } from "./notify.ts";
import { audit, type CommunityRow, type IdentityRow, recalculate } from "./store.ts";

/** Reads CSV as spreadsheets write it: quotes, commas or semicolons, any line ending. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "");
  const firstLine = src.slice(0, src.search(/\r|\n|$/));
  const sep = [",", ";", "\t"].reduce(
    (best, c) => (firstLine.split(c).length > firstLine.split(best).length ? c : best),
    ",",
  );
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) rows.push([...row, cell]);
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c !== ""));
}

const HEADERS: Record<string, string[]> = {
  email: ["email", "e-mail", "email address", "mail"],
  name: ["name", "full name", "member", "member name"],
  accountId: [
    "account_id",
    "account id",
    "user id",
    "user_id",
    "discord id",
    "discord_id",
    "telegram id",
    "telegram_id",
    "phone",
    "phone number",
  ],
  username: ["username", "user name", "handle", "discord", "telegram"],
  paidUntil: [
    "paid_until",
    "paid until",
    "paid-until",
    "expires",
    "expiry",
    "expiry date",
    "end date",
    "end_date",
    "ends",
    "valid until",
  ],
};

export interface ImportPreview {
  rows: {
    email: string | null;
    name: string | null;
    externalUserId: string | null;
    username: string | null;
    paidUntil: Date;
  }[];
  problems: { line: number; message: string }[];
  expired: number;
}

/** Accepts 2027-01-31, 31/01/2027 style dates only when they are not ambiguous, and ISO times. */
export function parseDate(value: string): Date | null {
  const iso =
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      value,
    );
  if (iso) {
    const [, y, mo, d, h, mi, sec, zone] = iso;
    // A plain date means "until the end of that day".
    if (h === undefined) return checked(Number(y), Number(mo), Number(d), 23, 59, 59);
    const base = checked(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(sec ?? 0));
    if (!base || !zone || zone === "Z") return base;
    const sign = zone.startsWith("-") ? 1 : -1;
    const digits = zone.slice(1).replace(":", "");
    return new Date(
      base.getTime() + sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * 60_000,
    );
  }
  const parts = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(value);
  if (parts) {
    const a = Number(parts[1]);
    const b = Number(parts[2]);
    const y = Number(parts[3]);
    if (a > 12) return checked(y, b, a, 23, 59, 59);
    if (b > 12) return checked(y, a, b, 23, 59, 59);
    if (a === b) return checked(y, a, b, 23, 59, 59);
  }
  return null;
}

function checked(y: number, mo: number, d: number, h: number, mi: number, sec: number): Date | null {
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  return date.getUTCMonth() === mo - 1 && date.getUTCDate() === d && h < 24 && mi < 60 ? date : null;
}

export function previewImport(csv: string, now: Date): ImportPreview {
  const table = parseCsv(csv);
  const header = table[0]?.map((h) => h.toLowerCase());
  if (!header || table.length < 2)
    throw new UserError("The file is empty. It needs a header row and one row per member.");
  if (table.length > 50_001) throw new UserError("The file has more than 50,000 rows. Please split it.");
  const col = (key: string) => header.findIndex((h) => HEADERS[key]?.includes(h));
  const at = {
    email: col("email"),
    name: col("name"),
    accountId: col("accountId"),
    username: col("username"),
    paidUntil: col("paidUntil"),
  };
  if (at.paidUntil < 0) throw new UserError('The file needs a "paid_until" column.');
  if (at.email < 0 && at.accountId < 0)
    throw new UserError('The file needs an "email" or an "account_id" column.');
  const out: ImportPreview = { rows: [], problems: [], expired: 0 };
  const seen = new Set<string>();
  for (const [i, r] of table.slice(1).entries()) {
    const line = i + 2;
    const cell = (index: number) => (index >= 0 ? (r[index] ?? "") : "");
    const email = cleanDetails({ email: cell(at.email) }).email ?? null;
    const accountId = /^\+?\d{3,25}$/.test(cell(at.accountId)) ? cell(at.accountId) : null;
    const paidUntil = parseDate(cell(at.paidUntil));
    const key = email ?? accountId ?? "";
    let problem: string | null = null;
    if (cell(at.email) && !email) problem = "The email address is not valid.";
    // Spreadsheets turn long IDs into 1.23457E+17, which cannot be undone.
    else if (/e\+\d+$/i.test(cell(at.accountId)))
      problem = "The account ID was shortened by a spreadsheet. Format that column as text and export again.";
    else if (!key) problem = "There is no email address or account ID.";
    else if (!paidUntil)
      problem = `"${cell(at.paidUntil).slice(0, 30)}" is not a clear date. Use 2027-01-31.`;
    else if (seen.has(key)) problem = "This member is in the file twice.";
    if (problem || !paidUntil) {
      out.problems.push({ line, message: problem ?? "" });
      continue;
    }
    seen.add(key);
    if (paidUntil <= now) out.expired++;
    out.rows.push({
      email,
      name: cleanDetails({ name: cell(at.name) }).name ?? null,
      externalUserId: accountId,
      username: cell(at.username).slice(0, 64) || null,
      paidUntil,
    });
  }
  return out;
}

/** The same link every time, so a reminder does not cancel the first email. */
export function claimToken(ctx: Ctx, rowId: string): string {
  return hmac("sha256", ctx.config.ENCRYPTION_KEYS.split(",").at(-1) ?? "", `claim:${rowId}`).slice(0, 43);
}

export async function startImport(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  csv: string,
): Promise<{ added: number; expired: number }> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const now = ctx.now();
  const preview = previewImport(csv, now);
  const current = preview.rows
    .filter((r) => r.paidUntil > now)
    .map((r) =>
      // Spreadsheets drop the plus sign of a phone number.
      c.platform === "whatsapp" && r.externalUserId
        ? { ...r, externalUserId: normalizePhone(`+${r.externalUserId.replace(/^\+/, "")}`) }
        : r,
    );
  if (current.length === 0) throw new UserError("Nobody in this file still has paid time.");
  let added = 0;
  // A corrected file can be uploaded again: it updates everybody who has not claimed their place yet.
  const byEmail = current.filter((r) => r.email);
  const byAccount = current.filter((r) => !r.email && r.externalUserId);
  const excluded = {
    name: sql`excluded.name`,
    username: sql`excluded.username`,
    externalUserId: sql`excluded.external_user_id`,
    paidUntil: sql`excluded.paid_until`,
  };
  const parts = [byEmail, byAccount].flatMap((list) =>
    Array.from({ length: Math.ceil(list.length / 500) }, (_, i) => list.slice(i * 500, (i + 1) * 500)),
  );
  for (const part of parts) {
    const rows = await ctx.db
      .insert(s.importRows)
      .values(part.map((r) => ({ communityId: c.id, createdAt: now, ...r })))
      .onConflictDoUpdate({
        ...(part[0]?.email
          ? { target: [s.importRows.communityId, s.importRows.email] }
          : {
              target: [s.importRows.communityId, s.importRows.externalUserId],
              targetWhere: isNull(s.importRows.email),
            }),
        set: excluded,
        setWhere: isNull(s.importRows.claimedAt),
      })
      .returning({ id: s.importRows.id });
    for (const r of rows)
      await ctx.db
        .update(s.importRows)
        .set({ claimTokenHash: hashSecret(claimToken(ctx, r.id)) })
        .where(eq(s.importRows.id, r.id));
    added += rows.length;
  }
  // Known accounts do not need to do anything: their time starts counting right away.
  if (c.status !== "setup" && (!c.claimEndsAt || c.claimEndsAt < now)) await startClaiming(ctx, c.id);
  await audit(ctx.db, now, {
    communityId: c.id,
    actor: "creator",
    action: "members_imported",
    detail: { added, expired: preview.expired },
  });
  return { added, expired: preview.expired };
}

/** Before a community is open no link works, so the days only start to count when it opens. */
export async function startClaiming(ctx: Ctx, communityId: string): Promise<void> {
  const now = ctx.now();
  await ctx.db
    .update(s.communities)
    .set({
      claimStartedAt: now,
      claimEndsAt: new Date(now.getTime() + CLAIM_PERIOD_DAYS * DAY),
      mode: "report_only",
    })
    .where(eq(s.communities.id, communityId));
}

/** Sends the first claim emails. Safe to run again: nobody gets the first email twice. */
export async function sendClaimEmails(ctx: Ctx, limit = 200): Promise<number> {
  const now = ctx.now();
  const rows = await ctx.db
    .select({ row: s.importRows, c: s.communities })
    .from(s.importRows)
    .innerJoin(s.communities, eq(s.communities.id, s.importRows.communityId))
    .leftJoin(s.notifications, eq(s.notifications.dedupeKey, sqlKey()))
    .where(
      and(
        isNull(s.importRows.claimedAt),
        isNull(s.notifications.id),
        eq(s.communities.status, "active"),
        gt(s.communities.claimEndsAt, now),
      ),
    )
    .limit(limit);
  let sent = 0;
  for (const { row, c } of rows) {
    const [first] = await ctx.db
      .insert(s.notifications)
      .values({
        dedupeKey: `claim_first:${row.id}`,
        kind: "claim_first",
        status: row.email ? "sent" : "skipped",
        channel: row.email ? "email" : null,
        createdAt: now,
        sentAt: now,
        data: { importRowId: row.id },
      })
      .onConflictDoNothing()
      .returning({ id: s.notifications.id });
    if (!first || !row.email) continue;
    try {
      await sendClaimEmail(ctx, c, row, false);
      sent++;
    } catch (err) {
      ctx.log.warn({ err: errorText(err) }, "Could not send a claim email, will try again");
      await ctx.db.delete(s.notifications).where(eq(s.notifications.id, first.id));
    }
  }
  return sent;
}

function sqlKey() {
  return sql`'claim_first:' || ${s.importRows.id}::text`;
}

export async function claimUrl(ctx: Ctx, c: CommunityRow, rowId: string): Promise<string> {
  const token = claimToken(ctx, rowId);
  if (c.platform === "telegram") {
    const link = await botLink(ctx, c, `claim_${token}`);
    if (link) return link;
  }
  return `${ctx.config.APP_URL}/claim/${token}`;
}

export async function sendClaimEmail(
  ctx: Ctx,
  c: CommunityRow,
  row: typeof s.importRows.$inferSelect,
  reminder: boolean,
): Promise<void> {
  if (!row.email || !c.claimEndsAt) return;
  const until = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  await ctx.mailer.send({
    to: row.email,
    ...toEmail(
      {
        subject: `${reminder ? "Reminder: claim" : "Claim"} your place in ${c.name}`,
        text: `Hi${row.name ? ` ${row.name}` : ""}, ${c.name} now looks after memberships with ${ctx.config.APP_NAME}.\n\nYour membership is paid until ${until.format(row.paidUntil)}. Please claim your place before ${until.format(c.claimEndsAt)}, so you keep your access. It takes a minute and costs nothing.${c.supportContact ? `\n\nQuestions? Contact ${c.supportContact}.` : ""}`,
        buttons: [{ label: "Claim your place", url: await claimUrl(ctx, c, row.id) }],
      },
      ctx.config.APP_NAME,
    ),
  });
}

export async function findClaim(ctx: Ctx, token: string) {
  const [row] = await ctx.db
    .select({ row: s.importRows, c: s.communities })
    .from(s.importRows)
    .innerJoin(s.communities, eq(s.communities.id, s.importRows.communityId))
    .where(eq(s.importRows.claimTokenHash, hashSecret(token)));
  return row ?? null;
}

export type ClaimOutcome =
  { status: "claimed"; communityId: string; slug: string } | { status: "used" | "expired" | "not_found" };

/** Connects the signed-in account to its row in the creator's list. */
export async function claimPlace(ctx: Ctx, token: string, identity: IdentityRow): Promise<ClaimOutcome> {
  const found = await findClaim(ctx, token);
  if (!found || found.c.platform !== identity.platform) return { status: "not_found" };
  return claimRow(ctx, found.c, found.row.id, identity);
}

/** The creator's list may name the account itself. Then signing in is enough, without the link. */
export async function claimKnownPlaces(ctx: Ctx, identity: IdentityRow): Promise<void> {
  const rows = await ctx.db
    .select({ id: s.importRows.id, c: s.communities })
    .from(s.importRows)
    .innerJoin(s.communities, eq(s.communities.id, s.importRows.communityId))
    .where(
      and(
        eq(s.importRows.externalUserId, identity.externalUserId),
        eq(s.communities.platform, identity.platform),
        isNull(s.importRows.claimedAt),
        gt(s.importRows.paidUntil, ctx.now()),
      ),
    );
  for (const r of rows) await claimRow(ctx, r.c, r.id, identity);
}

async function claimRow(
  ctx: Ctx,
  c: CommunityRow,
  rowId: string,
  identity: IdentityRow,
): Promise<ClaimOutcome> {
  return inTx(ctx, async (tx, after): Promise<ClaimOutcome> => {
    const now = ctx.now();
    const [row] = await tx.select().from(s.importRows).where(eq(s.importRows.id, rowId)).for("update");
    if (!row) return { status: "not_found" };
    const m = await ensureMembership(tx, c.id, identity);
    if (row.claimedAt)
      return row.membershipId === m.id
        ? { status: "claimed", communityId: c.id, slug: c.slug }
        : { status: "used" };
    if (row.paidUntil <= now) return { status: "expired" };
    await tx
      .update(s.importRows)
      .set({ claimedAt: now, membershipId: m.id })
      .where(eq(s.importRows.id, row.id));
    if (row.name || row.email) {
      const [member] = await tx.select().from(s.members).where(eq(s.members.id, m.memberId));
      const [other] = await tx
        .select({ id: s.memberships.id })
        .from(s.memberships)
        .where(and(eq(s.memberships.memberId, m.memberId), ne(s.memberships.id, m.id)))
        .limit(1);
      // The creator's name for them beats an account nickname, unless other creators know this person too.
      const name = other ? (member?.name ?? row.name) : (row.name ?? member?.name);
      if (member)
        await tx
          .update(s.members)
          .set({ name, email: member.email ?? row.email })
          .where(eq(s.members.id, member.id));
    }
    await grant(ctx, tx, m, now, row.paidUntil, "import", "Paid before the move");
    await audit(tx, now, {
      communityId: c.id,
      membershipId: m.id,
      actor: "member",
      action: "place_claimed",
      detail: { paidUntil: row.paidUntil.toISOString() },
    });
    await recalculate(ctx, tx, after, m.id);
    return { status: "claimed", communityId: c.id, slug: c.slug };
  });
}

const plain = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * People on the creator's own list who still have paid time, but whose account we do not know until
 * they claim their place. A member check cannot tell them from strangers. `likely` holds the
 * strangers whose name is also on the list, by account ID.
 */
export async function unknownFromList(
  ctx: Ctx,
  communityId: string,
  strangers: readonly { externalUserId: string; displayName?: string }[],
): Promise<{ waiting: number; likely: Record<string, string> }> {
  const rows = await ctx.db
    .select({ name: s.importRows.name, username: s.importRows.username, email: s.importRows.email })
    .from(s.importRows)
    .where(
      and(
        eq(s.importRows.communityId, communityId),
        isNull(s.importRows.claimedAt),
        isNull(s.importRows.externalUserId),
        gt(s.importRows.paidUntil, ctx.now()),
      ),
    );
  const names = new Map<string, string>();
  for (const r of rows)
    for (const n of [r.name, r.username, r.email?.split("@")[0]]) {
      const key = plain(n ?? "");
      // Two letters fit half the internet.
      if (key.length > 2 && !names.has(key)) names.set(key, r.name ?? r.email ?? key);
    }
  const likely: Record<string, string> = {};
  for (const p of strangers) {
    const found = names.get(plain(p.displayName ?? ""));
    if (found) likely[p.externalUserId] = found;
  }
  return { waiting: rows.length, likely };
}

export async function importProgress(
  ctx: Ctx,
  communityId: string,
): Promise<{ total: number; claimed: number }> {
  const [t] = await ctx.db
    .select({ total: count(), claimed: count(s.importRows.claimedAt) })
    .from(s.importRows)
    .where(eq(s.importRows.communityId, communityId));
  return { total: t?.total ?? 0, claimed: t?.claimed ?? 0 };
}
