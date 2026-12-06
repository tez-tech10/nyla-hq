import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "./config.js";

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
});

/**
 * Workspace isolation. Every business table has a workspace_id and a row-level security
 * policy keyed on the Postgres setting `app.workspace`. Code that runs for an agent wraps its
 * work in withWorkspace(id, fn); every query inside then runs in a transaction with that
 * setting, so the database itself hides other creators' rows. Background jobs (sync, timers)
 * run without a workspace, which the policy treats as admin ('*').
 */
const workspaceContext = new AsyncLocalStorage<string>();

export function withWorkspace<T>(workspace: string, fn: () => Promise<T>): Promise<T> {
  if (!workspace || workspace === "*") throw new Error("withWorkspace needs a real workspace id");
  return workspaceContext.run(workspace, fn);
}

/** Runs fn outside any workspace (admin). Only for tools that manage workspaces themselves. */
export function asAdmin<T>(fn: () => Promise<T>): Promise<T> {
  return workspaceContext.exit(fn);
}

export function currentWorkspace(): string | undefined {
  return workspaceContext.getStore();
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const ws = workspaceContext.getStore();
  if (!ws) return (await pool.query<T>(sql, params)).rows;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Superusers (Railway's default role) bypass row-level security: drop to the restricted role.
    await client.query("SET LOCAL ROLE hq_ws_role");
    await client.query("SELECT set_config('app.workspace', $1, true)", [ws]);
    const result = await client.query<T>(sql, params);
    await client.query("COMMIT");
    return result.rows;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

function migrationsDir(): string {
  const candidates = [process.env.MIGRATIONS_DIR, "/app/migrations", resolve(process.cwd(), "migrations")].filter(
    Boolean,
  ) as string[];
  const hit = candidates.find((p) => existsSync(p));
  if (!hit) throw new Error("migrations directory not found");
  return hit;
}

/** Applies every *.sql file in order, once, inside a transaction each. */
export async function migrate(log: (msg: string) => void): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const dir = migrationsDir();
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const done = new Set((await pool.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));

  for (const file of files) {
    if (done.has(file)) continue;
    const sql = readFileSync(resolve(dir, file), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      await client.query("COMMIT");
      log(`migration applied: ${file}`);
    } catch (err) {
      await client.query("ROLLBACK");
      throw new Error(`migration ${file} failed: ${(err as Error).message}`);
    } finally {
      client.release();
    }
  }
}
