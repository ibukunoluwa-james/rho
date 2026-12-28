/** Runs once before the database tests: starts Postgres and prepares the template they copy. */
import { prepareTemplate } from "../packages/db/src/testing.ts";
import { startPg } from "./pg.ts";

export default async function setup(): Promise<void> {
  if (!process.env.TEST_DATABASE_ADMIN_URL) await startPg();
  await prepareTemplate();
}
