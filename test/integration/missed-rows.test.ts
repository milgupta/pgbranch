import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createBranch } from "../../src/branches.ts";
import { snapshot } from "../../src/snapshot.ts";
import { databaseExists, dropTestDatabases, sql, testConfig, testContext, uniqueNames } from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";

const names = uniqueNames();
const role = `role_${names.id}`;
let server: TestServer;
let adminUrl: string;
/** A role without superuser rights that owns the source, as on most hosted Postgres services. */
let ownerUrl: string;

const ctx = (url: string, overrides: Record<string, unknown> = {}) =>
  testContext(url, testConfig(names, { rules: [{ column: "public.users.email", strategy: "email" }], ...overrides }));
const source = (text: string) => sql(ownerUrl, names.source, text);

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  const password = `pw-${names.id}`;
  await sql(adminUrl, "postgres", `CREATE ROLE "${role}" LOGIN CREATEDB PASSWORD '${password}'`);
  await sql(adminUrl, "postgres", `CREATE DATABASE "${names.source}" OWNER "${role}" TEMPLATE template0`);
  const url = new URL(adminUrl);
  url.username = role;
  url.password = password;
  ownerUrl = url.toString();
});

beforeEach(async () => {
  await sql(adminUrl, names.source, `DROP SCHEMA public CASCADE`);
  await sql(adminUrl, names.source, `CREATE SCHEMA public AUTHORIZATION "${role}"`);
  await source(`CREATE TABLE users (id integer PRIMARY KEY, tenant text, email text)`);
  await source(`INSERT INTO users SELECT i, 'tenant ' || i % 2, 'real' || i || '@corp.test' FROM generate_series(1, 10) i`);
});

after(async () => {
  await dropTestDatabases(adminUrl, names);
  await sql(adminUrl, "postgres", `DROP ROLE IF EXISTS "${role}"`);
  await server.stop();
});

const realEmails = async (database: string, text = "SELECT count(*)::int AS n FROM users WHERE email LIKE 'real%'") =>
  (await sql(adminUrl, database, text))[0]!.n;

describe("row-level security", () => {
  beforeEach(async () => {
    await source(`ALTER TABLE users ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY`);
    await source(`CREATE POLICY by_tenant ON users USING (tenant = 'tenant 1')`);
  });

  it("refuses the snapshot when policies hide rows from a rule", async () => {
    await assert.rejects(snapshot(ctx(ownerUrl)), (err: Error) => {
      assert.match(err.message, /"email public\.users\.email" failed: .*row-level security/);
      assert.match(err.message, /BYPASSRLS/);
      return true;
    });
    assert.equal(await databaseExists(adminUrl, names.template), false);
  });

  it("works for a role that policies do not apply to, and leaves the policies in the branch", async () => {
    await snapshot(ctx(adminUrl));
    const { database } = await createBranch(ctx(adminUrl), "superuser");
    assert.equal(await realEmails(database), 0);
    assert.deepEqual(await sql(ownerUrl, database, "SELECT count(*)::int AS n FROM users"), [{ n: 5 }]);
    await dropTemplate();
  });

  it("does not get in the way of the owner when it is not forced", async () => {
    await source(`ALTER TABLE users NO FORCE ROW LEVEL SECURITY`);
    await snapshot(ctx(ownerUrl));
    const { database } = await createBranch(ctx(ownerUrl), "owner");
    assert.equal(await realEmails(database), 0);
    await dropTemplate();
  });

  it("still lets policies filter what a materialized view reads", async () => {
    await source(`CREATE TABLE notes (id integer PRIMARY KEY, tenant text)`);
    await source(`INSERT INTO notes VALUES (1, 'tenant 1'), (2, 'tenant 2')`);
    await source(`ALTER TABLE notes ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY`);
    await source(`CREATE POLICY by_tenant ON notes USING (tenant = 'tenant 1')`);
    await source(`CREATE MATERIALIZED VIEW visible AS SELECT id FROM notes`);
    await source(`ALTER TABLE users DISABLE ROW LEVEL SECURITY`);
    await snapshot(ctx(ownerUrl));
    const { database } = await createBranch(ctx(ownerUrl), "view");
    assert.deepEqual(await sql(adminUrl, database, "SELECT id FROM visible"), [{ id: 1 }]);
    await dropTemplate();
  });
});

describe("a trigger that logs old values", () => {
  const UPDATE = { column: "public.users.email", strategy: "email" };
  const TRUNCATE = { table: "public.users_log", strategy: "truncate" };
  const logged = "SELECT count(*)::int AS n FROM users_log";

  beforeEach(async () => {
    await source(`CREATE TABLE users_log (old_email text)`);
    await source(
      `CREATE FUNCTION log_user() RETURNS trigger LANGUAGE plpgsql AS
       'BEGIN INSERT INTO public.users_log VALUES (OLD.email); RETURN NEW; END'`,
    );
    await source(`CREATE TRIGGER log_user AFTER UPDATE ON users FOR EACH ROW EXECUTE FUNCTION log_user()`);
  });

  it("fails the snapshot when it fills a table that a rule has emptied", async () => {
    await assert.rejects(
      snapshot(ctx(ownerUrl, { rules: [TRUNCATE, UPDATE] })),
      /public\.users_log is not empty[\s\S]*trigger[\s\S]*"disableTriggers"/,
    );
    assert.equal(await databaseExists(adminUrl, names.template), false);
  });

  it("is fine when the table is emptied last, or triggers are disabled", async () => {
    for (const [name, url, overrides] of [
      ["last", ownerUrl, { rules: [UPDATE, TRUNCATE] }],
      ["disabled", adminUrl, { rules: [TRUNCATE, UPDATE], disableTriggers: true }],
    ] as const) {
      await snapshot(ctx(url, overrides));
      const { database } = await createBranch(ctx(url, overrides), name);
      assert.equal(await realEmails(database), 0);
      assert.equal(await realEmails(database, logged), 0);
      await dropTemplate();
    }
  });
});

async function dropTemplate(): Promise<void> {
  await sql(adminUrl, "postgres", `ALTER DATABASE "${names.template}" WITH IS_TEMPLATE false`);
  await sql(adminUrl, "postgres", `DROP DATABASE "${names.template}"`);
}
