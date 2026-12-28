/** npm run load [members]: how long it takes to remove many members whose time ends in the same minute. */
import { removeManyAtOnce } from "../test/e2e/load.ts";
import { discordCommunity, startStack } from "../test/e2e/stack.ts";

const size = Number(process.argv[2] ?? 2000);
const st = await startStack();
try {
  const c = await discordCommunity(st);
  const { seconds, failed } = await removeManyAtOnce(st, c, size, console.log);
  console.log(
    `${size} removals took ${seconds.toFixed(0)} seconds (${(size / seconds).toFixed(1)} each second). Failed: ${failed}.`,
  );
} finally {
  await st.close();
}
process.exit(0);
