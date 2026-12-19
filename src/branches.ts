import type { Config } from "./config.ts";
import { type Client, type Context, pgErrorCode, urlForDatabase, withAdmin } from "./db.ts";
import { PgBranchError } from "./errors.ts";
import { checkOwnership, dropOwnedDatabase } from "./guard.ts";
import { branchDatabaseName, MAX_IDENTIFIER_BYTES, quoteIdent } from "./identifiers.ts";
import { type DatabaseInfo, getDatabase, setMarker } from "./metadata.ts";

/** SQLSTATE duplicate_database. */
const DUPLICATE_DATABASE = "42P04";
/** SQLSTATE object_in_use. */
const OBJECT_IN_USE = "55006";

/**
 * Map what the user typed to a database name. `pr-123` becomes
 * `<prefix>pr_123`; a name that already is a branch database name (as printed
 * by `pgbranch list`) is used as it stands, so both forms work everywhere.
 */
export function resolveBranchDatabase(config: Config, input: string): string {
  if (
    input.startsWith(config.prefix) &&
    input.length > config.prefix.length &&
    /^[a-z0-9_]+$/.test(input) &&
    Buffer.byteLength(input, "utf8") <= MAX_IDENTIFIER_BYTES
  ) {
    return input;
  }
  return branchDatabaseName(config.prefix, input);
}

/** Connection URL for a branch database. */
export function branchUrl(ctx: Context, database: string): string {
  return urlForDatabase(ctx.secrets.branchBaseUrl ?? ctx.secrets.adminUrl, database);
}

export interface CreateOptions {
  /** Succeed without doing anything if the branch already exists. */
  ifNotExists?: boolean;
  /** Drop and recreate the branch if it already exists. */
  reset?: boolean;
}

export interface CreateResult {
  database: string;
  url: string;
  /** False if the branch already existed and was left alone (--if-not-exists). */
  created: boolean;
  /** True if an existing branch was dropped and recreated (--reset). */
  reset: boolean;
}

/** The template must exist and must be one that `pgbranch snapshot` built. */
async function requireTemplate(admin: Client, config: Config): Promise<void> {
  const template = await getDatabase(admin, config.template);
  if (template === null) {
    throw new PgBranchError(
      `Template database "${config.template}" does not exist yet. Run "pgbranch snapshot" first.`,
      "PGBRANCH_NO_TEMPLATE",
    );
  }
  if (template.marker === null || template.marker.kind !== "template") {
    throw new PgBranchError(
      `Database "${config.template}" exists but was not built by "pgbranch snapshot", so it may not be anonymised. ` +
        `Refusing to create branches from it.`,
      "PGBRANCH_NO_TEMPLATE",
    );
  }
}

/** Create the database for a branch by copying the anonymised template. */
export async function createBranch(
  ctx: Context,
  name: string,
  options: CreateOptions = {},
): Promise<CreateResult> {
  const { config } = ctx;
  if (options.ifNotExists && options.reset) {
    throw new PgBranchError("--if-not-exists and --reset cannot be used together");
  }
  const database = resolveBranchDatabase(config, name);
  const result = (created: boolean, reset: boolean): CreateResult => ({
    database,
    url: branchUrl(ctx, database),
    created,
    reset,
  });

  return withAdmin(ctx, async (admin) => {
    await requireTemplate(admin, config);

    let didReset = false;
    const existing = await getDatabase(admin, database);
    if (existing !== null) {
      // Whatever we do next, the existing database must be one of ours.
      checkOwnership(config, database, existing, "branch", options.reset ? "reset" : "reuse");
      if (options.ifNotExists) {
        ctx.log(`Branch database "${database}" already exists; leaving it as it is`);
        return result(false, false);
      }
      if (!options.reset) {
        throw new PgBranchError(
          `Branch database "${database}" already exists. Use --if-not-exists to keep it or --reset to recreate it from the template.`,
          "PGBRANCH_EXISTS",
        );
      }
      ctx.log(`Dropping "${database}" to recreate it (--reset)`);
      await dropOwnedDatabase(admin, config, database, "branch");
      didReset = true;
    }

    ctx.log(`Creating "${database}" from template "${config.template}"`);
    try {
      await admin.query(
        `CREATE DATABASE ${quoteIdent(database, "database name")} TEMPLATE ${quoteIdent(config.template, "database name")}`,
      );
    } catch (err) {
      if (pgErrorCode(err) === DUPLICATE_DATABASE) {
        // Someone else created it between our check and our CREATE.
        const raced = await getDatabase(admin, database);
        checkOwnership(config, database, raced, "branch", "reuse");
        if (options.ifNotExists) return result(false, false);
        throw new PgBranchError(
          `Branch database "${database}" was created by someone else at the same moment. Re-run with --if-not-exists or --reset.`,
          "PGBRANCH_EXISTS",
        );
      }
      if (pgErrorCode(err) === OBJECT_IN_USE) {
        throw new PgBranchError(
          `Could not copy the template "${config.template}": it is in use, most likely because "pgbranch snapshot" is replacing it right now. Try again in a moment.`,
          "PGBRANCH_TEMPLATE_BUSY",
        );
      }
      throw err;
    }

    try {
      await setMarker(admin, database, {
        v: 1,
        kind: "branch",
        prefix: config.prefix,
        label: name,
        from: config.template,
        createdAt: ctx.now().toISOString(),
      });
    } catch (err) {
      throw new PgBranchError(
        `Created "${database}" but could not tag it as pgbranch's (${err instanceof Error ? err.message : String(err)}). ` +
          `pgbranch will not touch an untagged database: drop "${database}" by hand, then retry.`,
      );
    }
    return result(true, didReset);
  });
}

/** The connection URL of an existing branch. */
export async function getBranchUrl(ctx: Context, name: string): Promise<{ database: string; url: string }> {
  const database = resolveBranchDatabase(ctx.config, name);
  return withAdmin(ctx, async (admin) => {
    const info: DatabaseInfo | null = await getDatabase(admin, database);
    checkOwnership(ctx.config, database, info, "branch", "print the URL of");
    return { database, url: branchUrl(ctx, database) };
  });
}
