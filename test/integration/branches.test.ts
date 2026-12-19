import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { createBranch, getBranchUrl, resolveBranchDatabase } from "../../src/branches.ts";
import { databaseOfUrl, urlForDatabase } from "../../src/db.ts";
import { NotOwnedError, PgBranchError } from "../../src/errors.ts";
import { decodeMarker } from "../../src/metadata.ts";
import { snapshot } from "../../src/snapshot.ts";
import {
  type Names,
  createSourceDatabase,
  databaseComment,
  databaseExists,
  dropTestDatabases,
  FIXTURE_RULES,
  FIXTURE_SAFETY,
  sql,
  testConfig,
  testContext,
  uniqueNames,
  USER_COUNT,
} from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";

let server: TestServer;
let adminUrl: string;
const names: Names = uniqueNames();
const config = () => testConfig(names, { rules: FIXTURE_RULES, safety: FIXTURE_SAFETY });
const ctx = (options: { now?: () => Date; log?: (m: string) => void } = {}) =>
  testContext(adminUrl, config(), options);

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  await createSourceDatabase(adminUrl, names.source);
});

after(async () => {
  await dropTestDatabases(adminUrl, names);
  await server.stop();
});

describe("create", () => {
  it("explains that a snapshot is needed first", async () => {
    await assert.rejects(createBranch(ctx(), "pr-1"), (err: Error) => {
      assert.ok(err instanceof PgBranchError);
      assert.equal(err.code, "PGBRANCH_NO_TEMPLATE");
      assert.match(err.message, /does not exist yet\. Run "pgbranch snapshot" first/);
      return true;
    });
  });

  it("refuses a template that pgbranch did not build", async () => {
    await sql(adminUrl, "postgres", `CREATE DATABASE "${names.template}" TEMPLATE "${names.source}"`);
    try {
      await assert.rejects(
        createBranch(ctx(), "pr-1"),
        /was not built by "pgbranch snapshot", so it may not be anonymised/,
      );
      assert.equal(await databaseExists(adminUrl, `${names.prefix}pr_1`), false);
      // ...and snapshot refuses to overwrite that foreign database, too.
      await assert.rejects(snapshot(ctx()), (err: Error) => {
        assert.ok(err instanceof NotOwnedError);
        assert.match(err.message, /Refusing to replace database ".*_tpl": it was not created by pgbranch/);
        return true;
      });
      assert.equal(await databaseExists(adminUrl, names.template), true);
    } finally {
      await sql(adminUrl, "postgres", `DROP DATABASE "${names.template}"`);
    }
  });

  it("creates a branch database from the template", async () => {
    await snapshot(ctx());
    const created = new Date("2026-03-01T10:00:00.000Z");
    const result = await createBranch(ctx({ now: () => created }), "pr-123");

    const database = `${names.prefix}pr_123`;
    assert.deepEqual(result, {
      database,
      url: urlForDatabase(adminUrl, database),
      created: true,
      reset: false,
    });
    assert.equal(databaseOfUrl(result.url), database);

    // The printed URL really connects, and the data in it is the anonymised copy.
    const client = new pg.Client({ connectionString: result.url });
    await client.connect();
    try {
      const res = await client.query("SELECT count(*)::int AS n, min(email) AS e FROM users");
      assert.equal(res.rows[0].n, USER_COUNT);
      assert.match(res.rows[0].e, /^user_[0-9a-f]{16}@example\.com$/);
    } finally {
      await client.end();
    }

    assert.deepEqual(decodeMarker(await databaseComment(adminUrl, database)), {
      v: 1,
      kind: "branch",
      prefix: names.prefix,
      label: "pr-123",
      from: names.template,
      createdAt: created.toISOString(),
    });
    const [row] = await sql(
      adminUrl,
      "postgres",
      "SELECT datistemplate, datallowconn FROM pg_database WHERE datname = $1",
      [database],
    );
    assert.deepEqual(row, { datistemplate: false, datallowconn: true });
  });

  it("branches are independent copies", async () => {
    await createBranch(ctx(), "pr-124");
    await sql(adminUrl, `${names.prefix}pr_124`, "DELETE FROM orders");
    await sql(adminUrl, `${names.prefix}pr_124`, "CREATE TABLE migration_test (id integer)");
    assert.deepEqual(await sql(adminUrl, `${names.prefix}pr_123`, "SELECT count(*)::int AS n FROM orders"), [
      { n: 100 },
    ]);
    assert.deepEqual(
      await sql(adminUrl, `${names.prefix}pr_123`, "SELECT to_regclass('migration_test') AS t"),
      [{ t: null }],
    );
  });

  it("fails if the branch exists, unless told what to do", async () => {
    await assert.rejects(createBranch(ctx(), "pr-123"), (err: Error) => {
      assert.ok(err instanceof PgBranchError);
      assert.equal(err.code, "PGBRANCH_EXISTS");
      assert.match(err.message, /already exists\. Use --if-not-exists to keep it or --reset/);
      return true;
    });
    await assert.rejects(
      createBranch(ctx(), "pr-123", { ifNotExists: true, reset: true }),
      /cannot be used together/,
    );
  });

  it("--if-not-exists is idempotent and keeps the existing data", async () => {
    const database = `${names.prefix}pr_123`;
    await sql(adminUrl, database, "CREATE TABLE keep_me (id integer)");
    const comment = await databaseComment(adminUrl, database);

    const result = await createBranch(ctx(), "pr-123", { ifNotExists: true });
    assert.equal(result.created, false);
    assert.equal(result.reset, false);
    assert.equal(result.url, urlForDatabase(adminUrl, database));
    assert.deepEqual(await sql(adminUrl, database, "SELECT to_regclass('keep_me')::text AS t"), [
      { t: "keep_me" },
    ]);
    assert.equal(await databaseComment(adminUrl, database), comment, "creation time is not reset");
  });

  it("--reset recreates the branch from the template, even with clients connected", async () => {
    const database = `${names.prefix}pr_123`;
    const other = `${names.prefix}pr_124`;
    const victim = new pg.Client({ connectionString: urlForDatabase(adminUrl, database) });
    const bystander = new pg.Client({ connectionString: urlForDatabase(adminUrl, other) });
    victim.on("error", () => {});
    bystander.on("error", () => {});
    await victim.connect();
    await bystander.connect();
    try {
      const result = await createBranch(ctx(), "pr-123", { reset: true });
      assert.deepEqual([result.created, result.reset], [true, true]);
      assert.deepEqual(await sql(adminUrl, database, "SELECT to_regclass('keep_me') AS t"), [{ t: null }]);
      assert.deepEqual(await sql(adminUrl, database, "SELECT count(*)::int AS n FROM users"), [
        { n: USER_COUNT },
      ]);
      await assert.rejects(victim.query("SELECT 1"), "the session on the reset branch was terminated");
      assert.deepEqual((await bystander.query("SELECT 1 AS ok")).rows, [{ ok: 1 }], "other branches are not disturbed");
    } finally {
      await victim.end().catch(() => {});
      await bystander.end().catch(() => {});
    }
  });

  it("--reset on a branch that does not exist simply creates it", async () => {
    const result = await createBranch(ctx(), "pr-200", { reset: true });
    assert.deepEqual([result.created, result.reset], [true, false]);
  });

  it("sanitises names, and accepts the database name as well as the label", async () => {
    const result = await createBranch(ctx(), "Feature/Add Login!");
    assert.equal(result.database, `${names.prefix}feature_add_login`);
    assert.equal(resolveBranchDatabase(config(), result.database), result.database);
    const again = await createBranch(ctx(), result.database, { ifNotExists: true });
    assert.equal(again.created, false);
    assert.equal(again.database, result.database);
  });

  it("truncates over-long names to 63 bytes with a hash suffix", async () => {
    const long = "dependabot/npm_and_yarn/" + "very-long-package-name-".repeat(5);
    const result = await createBranch(ctx(), long);
    assert.equal(Buffer.byteLength(result.database), 63);
    assert.match(result.database, /_[0-9a-f]{8}$/);
    assert.equal(await databaseExists(adminUrl, result.database), true);
    // the same label resolves to the same database again
    assert.equal((await createBranch(ctx(), long, { ifNotExists: true })).created, false);
  });

  it("uses branchUrlEnv's base URL for printed URLs when configured", async () => {
    const c = testContext(adminUrl, config());
    c.secrets.branchBaseUrl = "postgres://app_user:app-pw@pooler.internal:6432/ignored?sslmode=require";
    const result = await createBranch(c, "pr-123", { ifNotExists: true });
    assert.equal(
      result.url,
      `postgres://app_user:app-pw@pooler.internal:6432/${names.prefix}pr_123?sslmode=require`,
    );
  });
});

describe("url", () => {
  it("prints the URL of an existing branch", async () => {
    assert.deepEqual(await getBranchUrl(ctx(), "pr-123"), {
      database: `${names.prefix}pr_123`,
      url: urlForDatabase(adminUrl, `${names.prefix}pr_123`),
    });
  });

  it("fails for a branch that does not exist", async () => {
    await assert.rejects(getBranchUrl(ctx(), "pr-999"), /Database ".*pr_999" does not exist/);
  });
});
