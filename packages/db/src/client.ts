import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.ts";

export type Db = NodePgDatabase<typeof schema>;
/** A transaction, or the database itself. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | Tx;

export function createDb(connectionString: string, opts: { max?: number } = {}): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10, idleTimeoutMillis: 30_000 });
  // Without these listeners a dropped connection would end the whole process. The pool only watches
  // idle ones, so each connection gets its own for while it is in use. The query itself still fails.
  pool.on("error", (err) => console.error("Database connection lost:", err.message));
  pool.on("connect", (client) => client.on("error", () => {}));
  const db = drizzle(pool, { schema });
  db.transaction = returnsItsConnection(pool);
  return { db, pool };
}

/**
 * Drizzle keeps a connection for ever when `begin` fails, which happens to whoever starts a transaction
 * while the database restarts. Enough of those and nobody gets a connection any more. Here the
 * connection always goes back, and the pool throws a broken one away.
 */
function returnsItsConnection(pool: pg.Pool): Db["transaction"] {
  const handles = new WeakMap<pg.PoolClient, Db>();
  return async (work, config) => {
    const client = await pool.connect();
    try {
      let own = handles.get(client);
      if (!own) {
        own = drizzle(client, { schema });
        handles.set(client, own);
      }
      return await own.transaction(work, config);
    } finally {
      client.release();
    }
  };
}
