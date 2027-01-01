import { type Statement, compileRules, statementValues } from "./anonymise.ts";
import {
  type AuditReport,
  auditBlocksSnapshot,
  describeBlockers,
  runAudit,
} from "./audit.ts";
import { needsSalt, requireSalt } from "./config.ts";
import {
  type Client,
  type Context,
  pgErrorCode,
  urlForDatabase,
  withAdmin,
  withClient,
} from "./db.ts";
import { rebuildMaterializedViews, resetStatistics } from "./derived.ts";
import { PgBranchError } from "./errors.ts";
import { checkOwnership, dropOwnedDatabase } from "./guard.ts";
import { type TableRef, derivedDatabaseName, formatTableRef, qualifiedTable, quoteIdent, tableKey } from "./identifiers.ts";
import { type Marker, getDatabase, setMarker } from "./metadata.ts";
import { applyDatabaseSettings, readDatabaseSettings, selectSettings } from "./settings.ts";

export interface SnapshotOptions {
  /** Terminate other sessions on the source database before copying it. */
  forceDisconnect?: boolean;
  /** VACUUM FULL the rewritten tables so branches do not inherit the bloat. Default true. */
  vacuum?: boolean;
}

export interface SnapshotResult {
  template: string;
  /** True if an earlier template was replaced. */
  replaced: boolean;
  statements: number;
  sizeBytes: number;
  audit: AuditReport;
}

/** SQLSTATE object_in_use: "source database ... is being accessed by other users". */
const OBJECT_IN_USE = "55006";

/** Name of the database a new template is built in before it is swapped into place. */
export function buildDatabaseName(template: string): string {
  return derivedDatabaseName(template, "_pgbranch_new");
}

/** Name the previous template is parked under for the instant between swap and drop. */
export function retiredDatabaseName(template: string): string {
  return derivedDatabaseName(template, "_pgbranch_old");
}

/** Text hashed into the advisory lock key that serialises snapshots of one template. */
export function snapshotLockKey(template: string): string {
  return `pgbranch:snapshot:${template}`;
}

/** Run a statement through the extended protocol, which cannot carry more than one command. */
async function runSingle(client: Client, text: string, values: string[]) {
  const query = { text, values, queryMode: "extended" };
  return client.query(query);
}

function pgMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sessions on database $1 that belong to someone. Autovacuum workers are left
 * out: they come and go by themselves, and CREATE DATABASE cancels them.
 */
const OTHER_SESSIONS =
  "FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND backend_type <> 'autovacuum worker'";

async function countOtherSessions(admin: Client, database: string): Promise<number> {
  const res = await admin.query<{ n: string }>(
    `SELECT count(*)::text AS n ${OTHER_SESSIONS}`,
    [database],
  );
  return Number(res.rows[0]?.n ?? 0);
}

/** CREATE DATABASE build TEMPLATE source, with a useful error when the source is busy. */
async function copySource(
  admin: Client,
  ctx: Context,
  build: string,
  forceDisconnect: boolean,
): Promise<void> {
  const { source } = ctx.config;
  const create = `CREATE DATABASE ${quoteIdent(build, "database name")} TEMPLATE ${quoteIdent(source, "database name")}`;
  const attempts = forceDisconnect ? 5 : 1;
  for (let attempt = 1; ; attempt++) {
    if (forceDisconnect) {
      const killed = await admin.query(
        `SELECT pg_terminate_backend(pid) ${OTHER_SESSIONS}`,
        [source],
      );
      if ((killed.rowCount ?? 0) > 0) {
        ctx.log(`Disconnected ${killed.rowCount} session(s) from "${source}" (--force-disconnect)`);
      }
    }
    try {
      await admin.query(create);
      return;
    } catch (err) {
      if (pgErrorCode(err) !== OBJECT_IN_USE) throw err;
      if (attempt < attempts) continue; // clients reconnected in the meantime; try again
      const sessions = await countOtherSessions(admin, source).catch(() => 0);
      if (forceDisconnect) {
        throw new PgBranchError(
          `Could not copy "${source}": clients kept reconnecting to it during ${attempts} attempts ` +
            `(${sessions} session(s) connected now). Stop the application or its connection pooler for the duration of the snapshot.`,
          "PGBRANCH_SOURCE_BUSY",
        );
      }
      throw new PgBranchError(
        `Could not copy "${source}": the source database is being accessed by other users ` +
          `(${sessions} other session(s) connected). ` +
          `CREATE DATABASE ... TEMPLATE needs the source to have no other connections while it is copied.\n` +
          `Either run the snapshot against an idle copy (for example a restored backup), or re-run with ` +
          `--force-disconnect to terminate those sessions first. --force-disconnect interrupts whoever is connected to "${source}".`,
        "PGBRANCH_SOURCE_BUSY",
      );
    }
  }
}

/** Fail if a table that a rule emptied has rows again by the time all rules have run. */
async function assertStillEmpty(db: Client, table: TableRef): Promise<void> {
  const res = await db.query<{ filled: boolean }>(
    `SELECT EXISTS (SELECT FROM ${qualifiedTable(table)}) AS filled`,
  );
  if (res.rows[0]?.filled !== true) return;
  throw new PgBranchError(
    `${formatTableRef(table)} is not empty although a "truncate" rule emptied it: a later rule set off a trigger that ` +
      `writes to it, possibly the values the rule replaced.\n` +
      `Move its "truncate" rule to the end of "rules", or set "disableTriggers": true so that triggers do not fire.`,
    "PGBRANCH_RULE_FAILED",
  );
}

/** Apply the compiled rules inside the build database, all in one transaction. */
async function anonymise(
  ctx: Context,
  build: string,
  statements: readonly Statement[],
  salt: string | undefined,
  vacuum: boolean,
): Promise<void> {
  await withClient(urlForDatabase(ctx.secrets.adminUrl, build), async (db) => {
    await db.query("BEGIN");
    try {
      if (ctx.config.disableTriggers) {
        await db.query("SET LOCAL session_replication_role = replica");
      }
      // Where row-level security applies to this role, an UPDATE skips the rows
      // it may not see and still succeeds. Make Postgres raise an error instead.
      await db.query("SET LOCAL row_security = off");
      for (const statement of statements) {
        try {
          const res = await runSingle(db, statement.sql, statementValues(statement, salt));
          ctx.log(
            `  ${statement.description}${res.rowCount != null && !statement.sql.startsWith("TRUNCATE") ? ` — ${res.rowCount} row(s)` : ""}`,
          );
        } catch (err) {
          const hint = /row-level security/.test(pgMessage(err))
            ? "\nRow-level security hides rows from the admin role, so the rule would leave them as they are. " +
              "Use a role that is a superuser or has BYPASSRLS."
            : "";
          throw new PgBranchError(
            `Anonymisation rule "${statement.description}" failed: ${pgMessage(err)}${hint}`,
            "PGBRANCH_RULE_FAILED",
          );
        }
      }
      for (const statement of statements) {
        if (statement.sql.startsWith("TRUNCATE")) await assertStillEmpty(db, statement.table);
      }
      // Materialized views keep the rows their owner may see, as in the source.
      await db.query("SET LOCAL row_security TO DEFAULT");
      // Without rules the copy is meant to equal the source, derived data included.
      if (statements.length > 0) await rebuildMaterializedViews(db, ctx.config.materializedViews, ctx.log);
      await db.query("COMMIT");
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      throw err;
    }

    if (vacuum) {
      // The UPDATEs left a dead copy of every rewritten row behind. Reclaim
      // the space now, once, instead of copying it into every branch.
      const seen = new Set<string>();
      for (const statement of statements) {
        if (statement.sql.startsWith("TRUNCATE")) continue;
        const key = tableKey(statement.table);
        if (seen.has(key)) continue;
        seen.add(key);
        await db.query(`VACUUM (FULL) ${qualifiedTable(statement.table)}`);
      }
    }
    if (statements.length > 0) await resetStatistics(db, ctx.log);
  });
}

/**
 * Build (or rebuild) the anonymised template database.
 *
 * The copy is made and anonymised under a temporary name; only once every
 * rule has succeeded is it renamed over the previous template, in a single
 * transaction. If anything fails, the previous template is left exactly as
 * it was and the half-built copy is dropped.
 */
export async function snapshot(ctx: Context, options: SnapshotOptions = {}): Promise<SnapshotResult> {
  const { config } = ctx;
  const statements = compileRules(config.rules);
  const salt = needsSalt(config) ? requireSalt(config, ctx.secrets) : undefined;
  const build = buildDatabaseName(config.template);
  const retired = retiredDatabaseName(config.template);

  return withAdmin(ctx, async (admin) => {
    // Two snapshots of the same template at once would trip over each other's
    // temporary databases. The lock is held by this session and released when
    // it ends, however it ends.
    const lock = await admin.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
      [snapshotLockKey(config.template)],
    );
    if (lock.rows[0]?.ok !== true) {
      throw new PgBranchError(
        `Another "pgbranch snapshot" of "${config.template}" is already running. Wait for it to finish.`,
        "PGBRANCH_BUSY",
      );
    }

    // --- Preflight: nothing below has side effects until the copy starts. ---
    if ((await getDatabase(admin, config.source)) === null) {
      throw new PgBranchError(`Source database "${config.source}" does not exist.`, "PGBRANCH_NOT_FOUND");
    }
    const existing = await getDatabase(admin, config.template);
    if (existing !== null) {
      checkOwnership(config, config.template, existing, "template", "replace");
    }
    for (const leftover of [build, retired]) {
      if ((await getDatabase(admin, leftover)) !== null) {
        ctx.log(`Removing "${leftover}", left behind by an interrupted snapshot`);
        await dropOwnedDatabase(admin, config, leftover, "build");
      }
    }

    ctx.log(`Checking the columns of "${config.source}" against the rules`);
    const audit = await runAudit(ctx);
    if (auditBlocksSnapshot(audit)) {
      throw new PgBranchError(
        `Snapshot refused; nothing was changed.\n\n${describeBlockers(audit)}`,
        "PGBRANCH_AUDIT",
      );
    }

    const settings = selectSettings(await readDatabaseSettings(admin, config.source), config.copySettings);
    if (settings.missing.length > 0) {
      throw new PgBranchError(
        `Snapshot refused; nothing was changed.\n\ncopySettings lists settings that "${config.source}" does not have: ` +
          `${settings.missing.join(", ")}. Only settings stored with ALTER DATABASE ... SET can be copied.`,
        "PGBRANCH_SETTING",
      );
    }
    if (settings.skipped.length > 0) {
      ctx.log(
        `Note: "${config.source}" has database-level settings that branches will not have: ${settings.skipped.join(", ")}. ` +
          `List the ones your application needs in "copySettings".`,
      );
    }

    // --- Build under a temporary name. ---
    ctx.log(`Copying "${config.source}" to "${build}"`);
    await copySource(admin, ctx, build, options.forceDisconnect === true);
    const marker: Marker = {
      v: 1,
      kind: "build",
      prefix: config.prefix,
      from: config.source,
      createdAt: ctx.now().toISOString(),
    };
    try {
      await setMarker(admin, build, marker);
    } catch (err) {
      throw new PgBranchError(
        `Created "${build}" but could not tag it as pgbranch's (${pgMessage(err)}). ` +
          `pgbranch will not touch an untagged database: drop "${build}" by hand, then retry.`,
      );
    }

    try {
      ctx.log(`Anonymising "${build}" (${statements.length} rule(s))`);
      await anonymise(ctx, build, statements, salt, options.vacuum !== false);
      await applyDatabaseSettings(admin, build, settings.selected);

      // --- Swap: one transaction, so there is never a moment without a
      // complete template, and never a half-anonymised one under the real name.
      await admin.query("BEGIN");
      try {
        if (existing !== null) {
          await admin.query(
            `ALTER DATABASE ${quoteIdent(config.template, "database name")} RENAME TO ${quoteIdent(retired, "database name")}`,
          );
          await setMarker(admin, retired, { ...existing.marker!, kind: "build" });
        }
        await admin.query(
          `ALTER DATABASE ${quoteIdent(build, "database name")} RENAME TO ${quoteIdent(config.template, "database name")}`,
        );
        await setMarker(admin, config.template, { ...marker, kind: "template" });
        await admin.query(
          `ALTER DATABASE ${quoteIdent(config.template, "database name")} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
        );
        await admin.query("COMMIT");
      } catch (err) {
        await admin.query("ROLLBACK").catch(() => {});
        throw err;
      }
    } catch (err) {
      // The previous template (if any) is untouched. Remove the failed build.
      await dropOwnedDatabase(admin, config, build, "build").catch((dropErr) => {
        ctx.log(`Could not remove "${build}": ${pgMessage(dropErr)}`);
      });
      throw err;
    }

    if (existing !== null) {
      await dropOwnedDatabase(admin, config, retired, "build");
    }

    const size = await admin.query<{ size: string }>(
      "SELECT pg_database_size(oid)::text AS size FROM pg_database WHERE datname = $1",
      [config.template],
    );
    ctx.log(`Template "${config.template}" is ready`);
    return {
      template: config.template,
      replaced: existing !== null,
      statements: statements.length,
      sizeBytes: Number(size.rows[0]?.size ?? 0),
      audit,
    };
  });
}
