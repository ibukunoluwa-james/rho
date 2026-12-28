import { randomInt } from "node:crypto";
import { hashSecret, schema as s } from "@rho/db";
import { buildVerifyLink, extractVerifyCode, type InboundMessage } from "@rho/platforms";
import { and, eq, gt } from "drizzle-orm";
import type { Ctx } from "./context.ts";
import { issueToken, useToken } from "./creators.ts";
import { saveIdentity } from "./joining.ts";
import type { IdentityRow } from "./store.ts";

/* Letters and digits that are not mistaken for each other. */
const ALPHABET = "ACDEFGHJKMNPQRTUVWXY34679";
const CODE_MINUTES = 15;

/**
 * The member proves their number by sending us a ready-made message. WhatsApp tells us which number
 * it came from, so nobody can sign up with somebody else's phone.
 */
export async function startPhoneCheck(
  ctx: Ctx,
  browserKey: string,
): Promise<{ code: string; link: string } | null> {
  if (!ctx.config.WHATSAPP_BUSINESS_NUMBER || !ctx.whatsappCloud) return null;
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  // Only the browser that asked for the code can use the result.
  await issueToken(ctx, "whatsapp_verify", "code", { browser: hashSecret(browserKey) }, CODE_MINUTES, code);
  return { code, link: buildVerifyLink(ctx.config.WHATSAPP_BUSINESS_NUMBER, code) };
}

export async function handleWhatsAppMessage(ctx: Ctx, m: InboundMessage): Promise<void> {
  if (!m.from) return;
  await ctx.db
    .update(s.identities)
    .set({ lastInboundAt: ctx.now(), canMessage: true })
    .where(and(eq(s.identities.platform, "whatsapp"), eq(s.identities.externalUserId, m.from)));
  const code = extractVerifyCode(m.text);
  const used = code ? await useToken(ctx, "whatsapp_verify", code) : null;
  if (!code || !used) return;
  const { identity } = await saveIdentity(ctx, {
    platform: "whatsapp",
    externalUserId: m.from,
    displayName: m.profileName,
    username: null,
    canMessage: true,
  });
  await ctx.db.update(s.identities).set({ lastInboundAt: ctx.now() }).where(eq(s.identities.id, identity.id));
  await ctx.db
    .update(s.oneTimeTokens)
    .set({ data: { ...used.data, identityId: identity.id } })
    .where(eq(s.oneTimeTokens.tokenHash, hashSecret(`whatsapp_verify:${code}`)));
}

/** The join page asks this every few seconds. Returns the account once the message has arrived. */
export async function finishPhoneCheck(
  ctx: Ctx,
  browserKey: string,
  code: string,
): Promise<IdentityRow | null> {
  const [row] = await ctx.db
    .select()
    .from(s.oneTimeTokens)
    .where(
      and(
        eq(s.oneTimeTokens.tokenHash, hashSecret(`whatsapp_verify:${code}`)),
        gt(s.oneTimeTokens.expiresAt, ctx.now()),
      ),
    );
  const identityId = row?.data.identityId;
  if (typeof identityId !== "string" || row?.data.browser !== hashSecret(browserKey)) return null;
  const [identity] = await ctx.db.select().from(s.identities).where(eq(s.identities.id, identityId));
  return identity ?? null;
}
