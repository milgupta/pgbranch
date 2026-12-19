import pg from "pg";
import type { Config, Secrets } from "./config.ts";
import { PgBranchError } from "./errors.ts";

export type Client = pg.Client;

/** Oldest server version pgbranch supports (needs DROP DATABASE ... WITH (FORCE)). */
export const MIN_SERVER_VERSION_NUM = 130000;

export interface Context {
  config: Config;
  secrets: Secrets;
  /** Progress messages. The CLI sends these to stderr. */
  log: (message: string) => void;
  /** Clock, replaceable in tests. */
  now: () => Date;
}

export function createContext(
  config: Config,
  secrets: Secrets,
  options: { log?: (message: string) => void; now?: () => Date } = {},
): Context {
  return {
    config,
    secrets,
    log: options.log ?? (() => {}),
    now: options.now ?? (() => new Date()),
  };
}

/**
 * The same server and credentials as `baseUrl`, but a different database.
 *
 * node-postgres decodes the path of a connection URL with decodeURI(), which
 * leaves the escapes of reserved characters (%3B, %2F, ...) alone. So the
 * name is encoded with encodeURI(), its exact inverse; libpq-style parsers
 * read the result the same way. "?" and "#" would end the path and cannot be
 * expressed at all, which is why the config refuses them in database names.
 */
export function urlForDatabase(baseUrl: string, database: string): string {
  if (/[?#]/.test(database)) {
    throw new PgBranchError(
      `database name ${JSON.stringify(database)} contains "?" or "#", which cannot be put in a connection URL`,
    );
  }
  const url = new URL(baseUrl);
  url.pathname = `/${encodeURI(database)}`;
  return url.toString();
}

/** The database a connection URL points at, as node-postgres will read it. */
export function databaseOfUrl(connectionUrl: string): string {
  const path = new URL(connectionUrl).pathname.replace(/^\//, "");
  return path === "" ? "postgres" : decodeURI(path);
}

/** Replace the password in a connection URL with asterisks. */
export function maskUrl(connectionUrl: string): string {
  const url = new URL(connectionUrl);
  if (url.password !== "") url.password = "****";
  return url.toString();
}

/** The password in a connection URL, decoded, or undefined if there is none. */
export function passwordOfUrl(connectionUrl: string): string | undefined {
  const password = new URL(connectionUrl).password;
  return password === "" ? undefined : decodeURIComponent(password);
}

function describeTarget(connectionUrl: string): string {
  const url = new URL(connectionUrl);
  return `database "${databaseOfUrl(connectionUrl)}" on ${url.hostname}${url.port ? `:${url.port}` : ""}`;
}

/** Open a connection, run `fn`, and always close the connection again. */
export async function withClient<T>(
  connectionUrl: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: connectionUrl, application_name: "pgbranch" });
  // Without a listener, a connection dropped by the server crashes the process.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => {});
    const detail = err instanceof Error ? err.message : String(err);
    // Never include the URL itself: it carries the password.
    throw new PgBranchError(
      `Cannot connect to ${describeTarget(connectionUrl)}: ${detail}`,
      "PGBRANCH_CONNECT",
    );
  }
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Run `fn` on the maintenance connection (the database named in the admin
 * URL). That database must not be the source or the template: CREATE
 * DATABASE ... TEMPLATE needs them to have no connections at all.
 */
export async function withAdmin<T>(ctx: Context, fn: (client: Client) => Promise<T>): Promise<T> {
  const maintenance = databaseOfUrl(ctx.secrets.adminUrl);
  if (maintenance === ctx.config.source || maintenance === ctx.config.template) {
    throw new PgBranchError(
      `${ctx.config.adminUrlEnv} points at "${maintenance}", which is the ${maintenance === ctx.config.source ? "source" : "template"} database. ` +
        `Point it at a maintenance database instead (usually "postgres"): a database cannot be copied while pgbranch itself is connected to it.`,
      "PGBRANCH_ENV",
    );
  }
  return withClient(ctx.secrets.adminUrl, async (client) => {
    const res = await client.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
    const version = Number(res.rows[0]?.v);
    if (!(version >= MIN_SERVER_VERSION_NUM)) {
      throw new PgBranchError(
        `pgbranch needs PostgreSQL 13 or newer; this server reports version number ${res.rows[0]?.v}`,
      );
    }
    return fn(client);
  });
}

/** Postgres error code of a thrown value, if it is a server error. */
export function pgErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}
