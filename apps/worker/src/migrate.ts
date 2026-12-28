import { runMigrations } from "@rho/db/migrate";

/** Brings the database up to date. Run it before a new version starts. */
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL.");
await runMigrations(url, process.env.MIGRATIONS_DIR);
console.log("The database is up to date.");
