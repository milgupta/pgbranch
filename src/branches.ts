import type { Config } from "./config.ts";
import { type Client, type Context, pgErrorCode, urlForDatabase, withAdmin } from "./db.ts";
import { PgBranchError } from "./errors.ts";
import { checkOwnership, dropOwnedDatabase } from "./guard.ts";
import { branchDatabaseName, MAX_IDENTIFIER_BYTES, quoteIdent } from "./identifiers.ts";
import { type DatabaseInfo, decodeMarker, getDatabase, setMarker } from "./metadata.ts";
import { applyDatabaseSettings, readDatabaseSettings } from "./settings.ts";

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
    try {
      // The template only has settings that "pgbranch snapshot" put there.
      await applyDatabaseSettings(admin, database, await readDatabaseSettings(admin, config.template));
    } catch (err) {
      // Don't leave a branch behind that behaves differently from the source.
      await dropOwnedDatabase(admin, config, database, "branch").catch((dropErr) => {
        ctx.log(`Could not remove "${database}": ${dropErr instanceof Error ? dropErr.message : String(dropErr)}`);
      });
      throw err;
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

export interface BranchInfo {
  database: string;
  /** The name the branch was created with, e.g. `pr-123`. */
  label: string;
  createdAt: Date;
  ageMs: number;
  sizeBytes: number;
  /** The template it was copied from. */
  from: string;
}

export interface BranchList {
  branches: BranchInfo[];
  /**
   * Databases whose name starts with the prefix but that pgbranch does not
   * own. They are reported so nobody wonders why they are never pruned.
   */
  unmanaged: string[];
}

async function listWith(admin: Client, ctx: Context): Promise<BranchList> {
  const { config } = ctx;
  const now = ctx.now().getTime();
  const list: BranchList = { branches: [], unmanaged: [] };
  const res = await admin.query<{
    datname: string;
    datistemplate: boolean;
    comment: string | null;
    size: string | null;
  }>(
    `SELECT d.datname, d.datistemplate, shobj_description(d.oid, 'pg_database') AS comment,
            pg_database_size(d.oid)::text AS size
       FROM pg_database d
      WHERE starts_with(d.datname, $1)
      ORDER BY d.datname`,
    [config.prefix],
  );
  for (const row of res.rows) {
    const marker = decodeMarker(row.comment);
    if (
      marker === null ||
      marker.kind !== "branch" ||
      marker.prefix !== config.prefix ||
      row.datistemplate ||
      row.datname === config.source ||
      row.datname === config.template
    ) {
      list.unmanaged.push(row.datname);
      continue;
    }
    const createdAt = new Date(marker.createdAt);
    list.branches.push({
      database: row.datname,
      label: marker.label ?? row.datname.slice(config.prefix.length),
      createdAt,
      ageMs: Math.max(0, now - createdAt.getTime()),
      sizeBytes: Number(row.size ?? 0),
      from: marker.from,
    });
  }
  return list;
}

/** All branch databases pgbranch owns under the configured prefix. */
export async function listBranches(ctx: Context): Promise<BranchList> {
  return withAdmin(ctx, (admin) => listWith(admin, ctx));
}

export interface DeleteResult {
  database: string;
  /** False if it did not exist and --if-exists was given. */
  deleted: boolean;
}

/** Drop a branch database. Sessions connected to that branch are terminated. */
export async function deleteBranch(
  ctx: Context,
  name: string,
  options: { ifExists?: boolean } = {},
): Promise<DeleteResult> {
  const database = resolveBranchDatabase(ctx.config, name);
  return withAdmin(ctx, async (admin) => {
    if (options.ifExists && (await getDatabase(admin, database)) === null) {
      ctx.log(`Branch database "${database}" does not exist; nothing to delete`);
      return { database, deleted: false };
    }
    await dropOwnedDatabase(admin, ctx.config, database, "branch");
    ctx.log(`Dropped "${database}"`);
    return { database, deleted: true };
  });
}

export interface PruneResult {
  /** Branches older than the cutoff (dropped, unless dryRun). */
  pruned: BranchInfo[];
  /** Branches that should have been dropped but could not be. */
  failed: { branch: BranchInfo; error: string }[];
  kept: BranchInfo[];
  dryRun: boolean;
}

/** Drop every owned branch whose age exceeds `olderThanMs`. */
export async function pruneBranches(
  ctx: Context,
  options: { olderThanMs: number; dryRun?: boolean },
): Promise<PruneResult> {
  if (!(options.olderThanMs > 0)) {
    throw new PgBranchError("prune needs a positive age (for example --older-than 7d)");
  }
  const dryRun = options.dryRun === true;
  return withAdmin(ctx, async (admin) => {
    const { branches } = await listWith(admin, ctx);
    const result: PruneResult = { pruned: [], failed: [], kept: [], dryRun };
    for (const branch of branches) {
      if (branch.ageMs <= options.olderThanMs) {
        result.kept.push(branch);
        continue;
      }
      if (dryRun) {
        result.pruned.push(branch);
        continue;
      }
      try {
        // Re-verified per database by the guard, immediately before the drop.
        await dropOwnedDatabase(admin, ctx.config, branch.database, "branch");
        ctx.log(`Dropped "${branch.database}"`);
        result.pruned.push(branch);
      } catch (err) {
        result.failed.push({ branch, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return result;
  });
}
