import type { Client } from "./db.ts";
import { PgBranchError } from "./errors.ts";
import { quoteIdent, quoteLiteral } from "./identifiers.ts";

/**
 * Database-level settings: what `ALTER DATABASE ... SET name = value` stores.
 * CREATE DATABASE ... TEMPLATE does not copy them, so pgbranch does.
 */
export interface DatabaseSetting {
  /** As Postgres stores it, e.g. `search_path` or `TimeZone`. */
  name: string;
  value: string;
}

/** The settings stored for a database and all roles, not the per-role ones. */
export async function readDatabaseSettings(admin: Client, database: string): Promise<DatabaseSetting[]> {
  const res = await admin.query<{ entry: string }>(
    `SELECT entry
       FROM pg_db_role_setting s
       JOIN pg_database d ON d.oid = s.setdatabase
      CROSS JOIN LATERAL unnest(s.setconfig) WITH ORDINALITY AS u (entry, position)
      WHERE d.datname = $1 AND s.setrole = 0
      ORDER BY position`,
    [database],
  );
  return res.rows.map(({ entry }) => {
    const eq = entry.indexOf("=");
    return { name: entry.slice(0, eq), value: entry.slice(eq + 1) };
  });
}

/**
 * Split the source's settings into those listed in `copySettings` and the
 * names of the rest. Setting names are case-insensitive in Postgres.
 */
export function selectSettings(
  settings: DatabaseSetting[],
  wanted: readonly string[],
): { selected: DatabaseSetting[]; skipped: string[]; missing: string[] } {
  const wantedKeys = new Set(wanted.map((name) => name.toLowerCase()));
  const present = new Set(settings.map((s) => s.name.toLowerCase()));
  return {
    selected: settings.filter((s) => wantedKeys.has(s.name.toLowerCase())),
    skipped: settings.filter((s) => !wantedKeys.has(s.name.toLowerCase())).map((s) => s.name),
    missing: wanted.filter((name) => !present.has(name.toLowerCase())),
  };
}

/**
 * Settings whose value is a list of quoted names. Written as one string
 * literal, the whole list would be taken for a single name.
 */
const LIST_SETTINGS = ["search_path", "temp_tablespaces", "session_preload_libraries", "local_preload_libraries"];

/** Store `settings` on a database that pgbranch has just created. */
export async function applyDatabaseSettings(
  admin: Client,
  database: string,
  settings: readonly DatabaseSetting[],
): Promise<void> {
  for (const { name, value } of settings) {
    const alter = `ALTER DATABASE ${quoteIdent(database, "database name")} SET ${quoteIdent(name, "setting name")}`;
    try {
      if (LIST_SETTINGS.includes(name.toLowerCase())) {
        // set_config() takes the list in the form Postgres stores it.
        await admin.query("BEGIN");
        await admin.query("SELECT pg_catalog.set_config($1, $2, true)", [name, value]);
        await admin.query(`${alter} FROM CURRENT`);
        await admin.query("COMMIT");
      } else {
        // Not through set_config(): it would check the value against the
        // admin database, where e.g. a text search configuration of the
        // source does not exist.
        await admin.query(`${alter} TO ${quoteLiteral(value)}`);
      }
    } catch (err) {
      await admin.query("ROLLBACK").catch(() => {});
      // The value is left out on purpose: custom settings can hold secrets.
      throw new PgBranchError(
        `Could not copy the database setting "${name}" to "${database}": ${err instanceof Error ? err.message : String(err)}`,
        "PGBRANCH_SETTING",
      );
    }
  }
}
