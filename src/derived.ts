/**
 * Places outside the tables where Postgres keeps copies of their values.
 *
 * CREATE DATABASE ... TEMPLATE copies files, so a copy of the source also has
 * the contents of its materialized views and the planner statistics that
 * ANALYZE sampled from its rows. The rules rewrite neither.
 */
import type { MaterializedViews } from "./config.ts";
import { type Client, pgErrorCode } from "./db.ts";
import { PgBranchError } from "./errors.ts";
import { type TableRef, formatTableRef, qualifiedTable } from "./identifiers.ts";

/** SQLSTATE insufficient_privilege. */
const INSUFFICIENT_PRIVILEGE = "42501";

/** Order items so that each comes after everything it depends on. */
export function dependencyOrder(items: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[] {
  const wanted = new Set(items);
  const visited = new Set<string>();
  const out: string[] = [];
  const visit = (item: string): void => {
    if (visited.has(item)) return;
    visited.add(item);
    for (const dependency of edges.get(item) ?? []) visit(dependency);
    if (wanted.has(item)) out.push(item);
  };
  for (const item of items) visit(item);
  return out;
}

/** The materialized views that hold data, each after the ones it reads (directly or through views). */
async function populatedMaterializedViews(db: Client): Promise<TableRef[]> {
  const views = await db.query<{ oid: string; schema: string; table: string }>(
    `SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS "table"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'm' AND c.relispopulated
      ORDER BY n.nspname, c.relname`,
  );
  if (views.rows.length === 0) return [];
  const reads = await db.query<{ reader: string; read: string }>(
    `SELECT DISTINCT r.ev_class::text AS reader, d.refobjid::text AS read
       FROM pg_rewrite r
       JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
       JOIN pg_class c ON d.refclassid = 'pg_class'::regclass AND c.oid = d.refobjid
      WHERE c.relkind IN ('v', 'm') AND d.refobjid <> r.ev_class`,
  );
  const edges = new Map<string, string[]>();
  for (const { reader, read } of reads.rows) edges.set(reader, [...(edges.get(reader) ?? []), read]);
  const byOid = new Map(views.rows.map((v) => [v.oid, { schema: v.schema, table: v.table }]));
  return dependencyOrder([...byOid.keys()], edges).map((oid) => byOid.get(oid)!);
}

/**
 * Rebuild the materialized views from the anonymised tables. Runs in the
 * rules' transaction, so a view that cannot be rebuilt fails the snapshot.
 */
export async function rebuildMaterializedViews(
  db: Client,
  mode: MaterializedViews,
  log: (message: string) => void,
): Promise<void> {
  const views = await populatedMaterializedViews(db);
  // Empty them all first. A view can read another one through a function,
  // which leaves no recorded dependency; if the order is then wrong, Postgres
  // reports an unpopulated view instead of passing the old contents on.
  for (const view of views) {
    await db.query(`REFRESH MATERIALIZED VIEW ${qualifiedTable(view)} WITH NO DATA`);
  }
  for (const view of views) {
    if (mode === "refresh") {
      try {
        await db.query(`REFRESH MATERIALIZED VIEW ${qualifiedTable(view)}`);
      } catch (err) {
        throw new PgBranchError(
          `Could not refresh the materialized view ${formatTableRef(view)} from the anonymised data: ` +
            `${err instanceof Error ? err.message : String(err)}\n` +
            `Set "materializedViews": "empty" to leave materialized views without data in the template.`,
          "PGBRANCH_MATVIEW",
        );
      }
    }
    log(`  ${mode === "refresh" ? "refresh" : "empty"} materialized view ${formatTableRef(view)}`);
  }
}

/**
 * Replace the planner statistics inherited from the source.
 *
 * They contain sampled column values, readable through pg_stats. ANALYZE
 * overwrites them for a table with rows, but leaves them alone for an empty
 * one, so a truncated table would keep showing what used to be in it.
 */
export async function resetStatistics(db: Client, log: (message: string) => void): Promise<void> {
  // 16384 is the first OID given to an object that is not part of Postgres itself.
  const version = await db.query<{ num: number }>("SELECT current_setting('server_version_num')::int AS num");
  const major = Math.floor(version.rows[0]!.num / 10000);
  // Before Postgres 15 the row of extended statistics is created along with the
  // statistics object, and ANALYZE fails if it is missing. So blank it instead.
  const clearExtended =
    major >= 15
      ? "DELETE FROM pg_statistic_ext_data WHERE stxoid >= 16384"
      : "UPDATE pg_statistic_ext_data SET stxdndistinct = NULL, stxddependencies = NULL, stxdmcv = NULL" +
        `${major >= 14 ? ", stxdexpr = NULL" : ""} WHERE stxoid >= 16384`;
  await db.query("BEGIN");
  try {
    await db.query("DELETE FROM pg_statistic WHERE starelid >= 16384");
    await db.query(clearExtended);
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    if (pgErrorCode(err) !== INSUFFICIENT_PRIVILEGE) throw err;
    log(
      "Warning: only a superuser can delete planner statistics. For tables that are now empty, pg_stats in the " +
        "branches may still show values sampled from the source.",
    );
  }
  await db.query("ANALYZE");
}
