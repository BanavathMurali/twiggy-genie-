import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { config } from "./config.js";

export type Row = Record<string, any>;
export type Query = (sql: string, params?: unknown[]) => Promise<Row[]>;
export interface Db {
  query: Query;
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Hosted Postgres when DATABASE_URL is set, otherwise embedded Postgres. Same SQL either way. */
async function connect(memory: boolean): Promise<Db> {
  if (config.databaseUrl && !memory) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 8 });
    pool.on("error", (e) => console.error("postgres pool:", e.message));
    return {
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const out = await fn(async (sql, params) => (await client.query(sql, params)).rows);
          await client.query("COMMIT");
          return out;
        } catch (e) {
          await client.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }
  if (!memory) mkdirSync(config.dataDir, { recursive: true });
  const lite = memory ? new PGlite() : new PGlite(config.dataDir);
  await lite.waitReady;
  return {
    query: async (sql, params) => (await lite.query<Row>(sql, params as any[])).rows,
    tx: (fn) => lite.transaction((t) => fn(async (sql, params) => (await t.query<Row>(sql, params as any[])).rows)) as Promise<any>,
    close: () => lite.close(),
  };
}

export async function openDb({ memory = false } = {}): Promise<Db> {
  const db = await connect(memory);
  const schema = readFileSync(join(root, "src/schema.sql"), "utf8").replace(/--.*$/gm, "");
  for (const statement of schema.split(";")) if (statement.trim()) await db.query(statement);
  await seed(db);
  return db;
}

async function seed(db: Db) {
  const [{ n }] = await db.query("SELECT count(*)::int AS n FROM dishes");
  if (n > 0) return;
  const read = (f: string) => readFileSync(join(root, "data", f), "utf8");
  await db.tx(async (q) => {
    await q(
      `INSERT INTO restaurants SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(
        id text, name text, city text, cuisine text, description text, lat float8, lng float8,
        rating float8, open_hours text, is_open boolean, price_band int) ON CONFLICT DO NOTHING`,
      [read("restaurants.json")],
    );
    await q(
      `INSERT INTO dishes SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(
        id text, restaurant_id text, name text, veg_type text, jain_friendly boolean, spice_level int,
        allergens jsonb, price int, prep_minutes int, rating float8) ON CONFLICT DO NOTHING`,
      [read("dishes.json")],
    );
  });
}
