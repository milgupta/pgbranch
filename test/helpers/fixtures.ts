import { randomBytes } from "node:crypto";
import pg from "pg";
import { type Config, validateConfig } from "../../src/config.ts";
import { type Context, createContext, urlForDatabase } from "../../src/db.ts";

export const TEST_SALT = "integration-test-salt-0123456789";

export type Row = Record<string, unknown>;

/** Run one query against `database` on the test server and return its rows. */
export async function sql(
  adminUrl: string,
  database: string,
  text: string,
  params: unknown[] = [],
): Promise<Row[]> {
  const client = new pg.Client({ connectionString: urlForDatabase(adminUrl, database) });
  client.on("error", () => {});
  await client.connect();
  try {
    const res = await client.query(text, params);
    return res.rows as Row[];
  } finally {
    await client.end();
  }
}

export async function databaseExists(adminUrl: string, name: string): Promise<boolean> {
  const rows = await sql(adminUrl, "postgres", "SELECT 1 FROM pg_database WHERE datname = $1", [name]);
  return rows.length === 1;
}

export async function databaseComment(adminUrl: string, name: string): Promise<string | null> {
  const rows = await sql(
    adminUrl,
    "postgres",
    "SELECT shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1",
    [name],
  );
  return (rows[0]?.c as string | null | undefined) ?? null;
}

/**
 * Names unique to one test file, so files can run in parallel against a
 * shared server (as they do in CI).
 */
export interface Names {
  id: string;
  source: string;
  template: string;
  prefix: string;
}

export function uniqueNames(): Names {
  const id = randomBytes(4).toString("hex");
  return { id, source: `pgbt_${id}_src`, template: `pgbt_${id}_tpl`, prefix: `t${id}_` };
}

export function testConfig(names: Names, overrides: Record<string, unknown> = {}): Config {
  return validateConfig({
    source: names.source,
    template: names.template,
    prefix: names.prefix,
    ...overrides,
  });
}

export function testContext(
  adminUrl: string,
  config: Config,
  options: { now?: () => Date; log?: (message: string) => void } = {},
): Context {
  return createContext(config, { adminUrl, salt: TEST_SALT }, options);
}

export const USER_COUNT = 40;

/** Create a source database with a small but realistic schema and data. */
export async function createSourceDatabase(adminUrl: string, name: string): Promise<void> {
  await sql(adminUrl, "postgres", `CREATE DATABASE "${name}" TEMPLATE template0`);
  const client = new pg.Client({ connectionString: urlForDatabase(adminUrl, name) });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE users (
        id             integer PRIMARY KEY,
        email          text NOT NULL UNIQUE,
        full_name      text,
        phone          text,
        password_hash  text NOT NULL,
        ssn            text,
        city           text,
        notes          text,
        email_verified boolean NOT NULL DEFAULT false,
        login_count    integer NOT NULL DEFAULT 0
      );
      CREATE TABLE orders (
        id             integer PRIMARY KEY,
        user_id        integer NOT NULL REFERENCES users (id),
        customer_email text NOT NULL,
        card_number    text,
        total          numeric(10, 2) NOT NULL
      );
      CREATE TABLE sessions (
        id      integer PRIMARY KEY,
        user_id integer NOT NULL REFERENCES users (id),
        token   text NOT NULL
      );
      CREATE TABLE products (
        id   integer PRIMARY KEY,
        name text NOT NULL
      );

      INSERT INTO users (id, email, full_name, phone, password_hash, ssn, city, notes, email_verified, login_count)
      SELECT i,
             'person' || i || '@real-customer.test',
             'Real Person ' || i,
             '+44 20 7946 ' || lpad(i::text, 4, '0'),
             'bcrypt$' || md5(i::text),
             lpad(i::text, 3, '0') || '-45-' || lpad((i * 7)::text, 4, '0'),
             'City ' || i,
             CASE WHEN i % 4 = 0 THEN NULL ELSE 'note about person ' || i END,
             i % 2 = 0,
             i
        FROM generate_series(1, ${USER_COUNT}) AS i;

      INSERT INTO orders (id, user_id, customer_email, card_number, total)
      SELECT i, 1 + (i % ${USER_COUNT}), 'person' || (1 + (i % ${USER_COUNT})) || '@real-customer.test',
             '4111 1111 1111 ' || lpad(i::text, 4, '0'), i * 1.5
        FROM generate_series(1, 100) AS i;

      INSERT INTO sessions (id, user_id, token)
      SELECT i, 1 + (i % ${USER_COUNT}), 'tok_' || md5('session' || i)
        FROM generate_series(1, 25) AS i;

      INSERT INTO products (id, name) VALUES (1, 'Widget'), (2, 'Gadget');
    `);
  } finally {
    await client.end();
  }
}

/** Rules that cover every sensitive column of the fixture schema. */
export const FIXTURE_RULES: Record<string, unknown>[] = [
  { column: "public.users.email", strategy: "email" },
  { column: "public.users.full_name", strategy: "name" },
  { column: "public.users.phone", strategy: "phone" },
  { column: "public.users.password_hash", strategy: "constant", value: "x" },
  { column: "public.users.ssn", strategy: "mask", keepLast: 4 },
  { column: "public.users.city", strategy: "shuffle" },
  { column: "public.users.notes", strategy: "null" },
  { column: "public.orders.customer_email", strategy: "email" },
  { column: "public.orders.card_number", strategy: "hash" },
  { column: "public.orders.total", strategy: "sql", expression: "round(total)" },
  { table: "public.sessions", strategy: "truncate" },
];

export const FIXTURE_SAFETY = { allow: ["public.users.email_verified"] };

/** A stable fingerprint of all user data in a database, to prove it did not change. */
export async function fingerprint(adminUrl: string, database: string): Promise<string> {
  const rows = await sql(
    adminUrl,
    database,
    `SELECT md5(
       (SELECT string_agg(u::text, '|' ORDER BY id) FROM users u) ||
       (SELECT string_agg(o::text, '|' ORDER BY id) FROM orders o) ||
       (SELECT string_agg(s::text, '|' ORDER BY id) FROM sessions s) ||
       (SELECT string_agg(p::text, '|' ORDER BY id) FROM products p)
     ) AS fp`,
  );
  return String(rows[0]!.fp);
}

/** Drop every database a test file created (they all contain its unique id). */
export async function dropTestDatabases(adminUrl: string, names: Names): Promise<void> {
  const rows = await sql(
    adminUrl,
    "postgres",
    "SELECT datname, datistemplate FROM pg_database WHERE strpos(datname, $1) > 0",
    [names.id],
  );
  for (const row of rows) {
    const name = String(row.datname).replaceAll('"', '""');
    if (row.datistemplate === true) {
      await sql(adminUrl, "postgres", `ALTER DATABASE "${name}" WITH IS_TEMPLATE false`);
    }
    await sql(adminUrl, "postgres", `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
}
