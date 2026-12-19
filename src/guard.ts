import { type Config, RESERVED_DATABASES } from "./config.ts";
import type { Client } from "./db.ts";
import { NotOwnedError, PgBranchError } from "./errors.ts";
import { quoteIdent } from "./identifiers.ts";
import { type DatabaseInfo, type DatabaseKind, getDatabase } from "./metadata.ts";

/**
 * The single ownership rule. pgbranch may drop, rename or reconfigure a
 * database only if ALL of these hold:
 *
 *  - it is not postgres, template0 or template1;
 *  - it is not the configured source database;
 *  - its comment carries a pgbranch marker of the expected kind, written with
 *    the same branch prefix as the current config;
 *  - for a branch: its name starts with the branch prefix, it is not the
 *    template, and it is not flagged as a template database.
 *
 * Everything destructive in pgbranch goes through this function.
 */
export function checkOwnership(
  config: Config,
  name: string,
  info: DatabaseInfo | null,
  expected: DatabaseKind,
  action: string,
): DatabaseInfo {
  const refuse = (why: string): never => {
    throw new NotOwnedError(`Refusing to ${action} database "${name}": ${why}.`);
  };

  if (RESERVED_DATABASES.includes(name)) refuse("it is a Postgres system database");
  if (name === config.source) refuse("it is the configured source database");
  if (expected === "branch") {
    if (name === config.template) refuse("it is the configured template database");
    if (!name.startsWith(config.prefix)) {
      refuse(`its name does not start with the branch prefix "${config.prefix}"`);
    }
  }
  if (info === null) {
    throw new PgBranchError(`Database "${name}" does not exist.`, "PGBRANCH_NOT_FOUND");
  }
  if (info.name !== name) refuse("internal error: looked up a different database");

  const marker = info.marker;
  if (marker === null) {
    return refuse(
      "it was not created by pgbranch (its comment carries no pgbranch marker). " +
        "pgbranch only ever touches databases it created itself",
    );
  }
  if (marker.kind !== expected) {
    refuse(`pgbranch created it as a ${marker.kind} database, not a ${expected} database`);
  }
  if (marker.prefix !== config.prefix) {
    refuse(
      `it was created by a pgbranch setup with prefix "${marker.prefix}", not "${config.prefix}"`,
    );
  }
  if (expected === "branch" && info.isTemplate) {
    refuse("it is flagged as a template database");
  }
  return info;
}

/** Look the database up and apply {@link checkOwnership}. */
export async function assertOwned(
  client: Client,
  config: Config,
  name: string,
  expected: DatabaseKind,
  action: string,
): Promise<DatabaseInfo> {
  return checkOwnership(config, name, await getDatabase(client, name), expected, action);
}

/**
 * Drop a database after verifying that pgbranch owns it. This is the only
 * place in the code base that issues DROP DATABASE.
 *
 * WITH (FORCE) terminates sessions connected to this one database only.
 */
export async function dropOwnedDatabase(
  client: Client,
  config: Config,
  name: string,
  expected: DatabaseKind,
): Promise<void> {
  const info = await assertOwned(client, config, name, expected, "drop");
  if (info.isTemplate) {
    // Only reachable for pgbranch's own template; a template database cannot be dropped.
    await client.query(`ALTER DATABASE ${quoteIdent(name, "database name")} WITH IS_TEMPLATE false`);
  }
  await client.query(`DROP DATABASE ${quoteIdent(name, "database name")} WITH (FORCE)`);
}
