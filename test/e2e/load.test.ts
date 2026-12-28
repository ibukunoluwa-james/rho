import { afterAll, beforeAll, expect, it } from "vitest";
import { removeManyAtOnce } from "./load.ts";
import { type DiscordCommunity, discordCommunity, type Stack, startStack } from "./stack.ts";

const SIZE = Number(process.env.LOAD_SIZE ?? 300);
let st: Stack;
let c: DiscordCommunity;
beforeAll(async () => {
  st = await startStack();
  c = await discordCommunity(st);
});
afterAll(() => st.close());

/** `npm run load` does this with 2,000 members and prints how long it takes. */
it(`removes ${SIZE} members whose time ends in the same minute, and leaves the others alone`, async () => {
  const result = await removeManyAtOnce(st, c, SIZE);
  expect(result.failed).toBe(0);
}, 240_000);
