import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createBranch } from "../../src/branches.ts";
import { snapshot } from "../../src/snapshot.ts";
import { databaseExists, dropTestDatabases, sql, testConfig, testContext, uniqueNames } from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";

const names = uniqueNames();
const RULES = [
  { column: "public.users.email", strategy: "email" },
  { column: "public.users.city", strategy: "constant", value: "Nowhere" },
  { table: "public.sessions", strategy: "truncate", cascade: true },
];
let server: TestServer;
let adminUrl: string;

const ctx = (overrides: Record<string, unknown> = {}, log?: (m: string) => void) =>
  testContext(adminUrl, testConfig(names, { rules: RULES, ...overrides }), log ? { log } : {});
const source = (text: string) => sql(adminUrl, names.source, text);

/** Every real value in the source contains "real"; look for it wherever a branch user could. */
async function leaks(database: string): Promise<string[]> {
  const stats = await sql(
    adminUrl,
    database,
    `SELECT tablename || '.' || attname AS place FROM pg_stats
      WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
        AND concat(most_common_vals::text, histogram_bounds::text) LIKE '%real%'
     UNION ALL
     SELECT statistics_name FROM pg_stats_ext WHERE most_common_vals::text LIKE '%real%'`,
  );
  return stats.map((r) => String(r.place)).sort();
}

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  await sql(adminUrl, "postgres", `CREATE DATABASE "${names.source}" TEMPLATE template0`);
  for (const text of [
    `CREATE TABLE users (id integer PRIMARY KEY, email text NOT NULL, city text, flag boolean DEFAULT true)`,
    `INSERT INTO users (id, email, city) SELECT i, 'real' || i || '@corp.test', 'real city ' || i % 3 FROM generate_series(1, 300) i`,
    `CREATE INDEX ON users (lower(email))`,
    `CREATE STATISTICS users_mcv (mcv) ON city, flag FROM users`,
    `CREATE TABLE sessions (id integer PRIMARY KEY, token text, agent text, os text DEFAULT 'x')`,
    `INSERT INTO sessions SELECT i, 'real-token-' || i, 'real agent ' || i % 3 FROM generate_series(1, 300) i`,
    `CREATE STATISTICS sessions_mcv (mcv) ON agent, os FROM sessions`,
    `CREATE TABLE session_events (session_id integer REFERENCES sessions, detail text)`,
    `INSERT INTO session_events SELECT i, 'real-detail-' || i FROM generate_series(1, 300) i`,
    // Named so that alphabetical order is the wrong order: a_top reads m_middle (a plain view) reads "Z base".
    `CREATE SCHEMA "App Data"`,
    `CREATE MATERIALIZED VIEW "App Data"."Z base" AS SELECT id, email FROM users`,
    `CREATE UNIQUE INDEX ON "App Data"."Z base" (email)`,
    `CREATE VIEW m_middle AS SELECT * FROM "App Data"."Z base"`,
    `CREATE MATERIALIZED VIEW a_top AS SELECT * FROM m_middle`,
    `CREATE MATERIALIZED VIEW never_filled AS SELECT * FROM users WITH NO DATA`,
    `ANALYZE`,
  ]) {
    await source(text);
  }
});

after(async () => {
  await dropTestDatabases(adminUrl, names);
  await server.stop();
});

describe("values Postgres keeps outside the tables", () => {
  it("the source really has them in every place the tests look at", async () => {
    assert.deepEqual(await leaks(names.source), [
      "Z base.email", "a_top.email", "session_events.detail", "sessions.agent", "sessions.token", "sessions_mcv",
      "users.city", "users.email", "users_lower_idx.lower", "users_mcv",
    ]);
  });

  for (const vacuum of [true, false]) {
    it(`none reach a branch (vacuum: ${vacuum})`, async () => {
      await snapshot(ctx(), { vacuum });
      const { database } = await createBranch(ctx(), `pr-${vacuum}`);
      assert.deepEqual(await leaks(database), []);

      const compare = `SELECT count(*)::int AS n FROM users u JOIN "App Data"."Z base" z USING (id, email) JOIN a_top USING (id, email)`;
      assert.deepEqual(await sql(adminUrl, database, compare), [{ n: 300 }], "both views match the anonymised table");
      const populated = `SELECT relname, relispopulated AS filled FROM pg_class WHERE relkind = 'm' ORDER BY relname COLLATE "C"`;
      assert.deepEqual(await sql(adminUrl, database, populated), [
        { relname: "Z base", filled: true },
        { relname: "a_top", filled: true },
        { relname: "never_filled", filled: false },
      ]);
      const fresh = await sql(adminUrl, database, "SELECT count(*)::int AS n FROM pg_stats WHERE tablename = 'users'");
      assert.deepEqual(fresh, [{ n: 4 }], "the planner still has statistics, from the new values");
    });
  }

  it("leaves materialized views without data when asked to", async () => {
    const context = ctx({ materializedViews: "empty" });
    await snapshot(context);
    const { database } = await createBranch(context, "pr-empty");
    await assert.rejects(sql(adminUrl, database, "SELECT * FROM a_top"), /has not been populated/);
    assert.deepEqual(await leaks(database), []);
  });

  it("changes nothing when there are no rules", async () => {
    const context = ctx({ rules: [], safety: { patterns: [] } });
    await snapshot(context);
    const { database } = await createBranch(context, "pr-none");
    assert.deepEqual(await leaks(database), await leaks(names.source));
  });

  it("fails, and keeps the old template, when a view cannot be rebuilt", async () => {
    await snapshot(ctx());
    // The rules give every row the same city, which this view cannot cope with.
    await source(`CREATE MATERIALIZED VIEW per_city AS SELECT DISTINCT ON (city) id, city FROM users`);
    await source(`CREATE MATERIALIZED VIEW broken AS SELECT 1 / (count(DISTINCT city) - 1) AS x FROM users`);
    await assert.rejects(snapshot(ctx()), /materialized view public\.broken.*division by zero[\s\S]*"materializedViews": "empty"/);
    assert.equal(await databaseExists(adminUrl, names.template), true);
    await source(`DROP MATERIALIZED VIEW broken`);
  });

  it("does not pass on real values when a view reads another through a function", async () => {
    // Postgres records no dependency here, and "a_first" sorts before what it reads.
    await source(`CREATE FUNCTION peek() RETURNS SETOF text LANGUAGE plpgsql AS 'BEGIN RETURN QUERY SELECT city FROM public.per_city; END'`);
    await source(`CREATE MATERIALIZED VIEW a_first AS SELECT * FROM peek() AS city`);
    await assert.rejects(snapshot(ctx()), /materialized view public\.a_first/);
    await source(`DROP MATERIALIZED VIEW a_first`);
  });
});
