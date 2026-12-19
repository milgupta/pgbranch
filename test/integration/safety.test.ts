/**
 * The central guarantee: pgbranch never drops or modifies a database it did
 * not create. Each test puts a "foreign" database in harm's way and checks
 * that it is still there, unchanged, afterwards.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createBranch, deleteBranch, listBranches, pruneBranches } from "../../src/branches.ts";
import { withAdmin } from "../../src/db.ts";
import { NotOwnedError } from "../../src/errors.ts";
import { dropOwnedDatabase } from "../../src/guard.ts";
import { encodeMarker } from "../../src/metadata.ts";
import { buildDatabaseName, retiredDatabaseName, snapshot } from "../../src/snapshot.ts";
import {
  type Names,
  createSourceDatabase,
  databaseComment,
  databaseExists,
  dropTestDatabases,
  fingerprint,
  FIXTURE_RULES,
  FIXTURE_SAFETY,
  sql,
  testConfig,
  testContext,
  uniqueNames,
} from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";

let server: TestServer;
let adminUrl: string;
const names: Names = uniqueNames();
const config = () => testConfig(names, { rules: FIXTURE_RULES, safety: FIXTURE_SAFETY });
const ctx = (now?: Date) => testContext(adminUrl, config(), now ? { now: () => now } : {});
const FAR_FUTURE = new Date("2099-01-01T00:00:00.000Z");

async function createForeign(name: string, comment?: string): Promise<void> {
  await sql(adminUrl, "postgres", `CREATE DATABASE "${name}" TEMPLATE template0`);
  await sql(adminUrl, name, "CREATE TABLE precious (id integer PRIMARY KEY, v text)");
  await sql(adminUrl, name, "INSERT INTO precious VALUES (1, 'do not lose me')");
  if (comment !== undefined) {
    await sql(adminUrl, "postgres", `COMMENT ON DATABASE "${name}" IS '${comment.replaceAll("'", "''")}'`);
  }
}

async function assertIntact(name: string): Promise<void> {
  assert.equal(await databaseExists(adminUrl, name), true, `${name} still exists`);
  assert.deepEqual(await sql(adminUrl, name, "SELECT v FROM precious"), [{ v: "do not lose me" }]);
}

const refusal = (pattern: RegExp) => (err: Error) => {
  assert.ok(err instanceof NotOwnedError, `expected NotOwnedError, got: ${err}`);
  assert.match(err.message, pattern);
  return true;
};

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  await createSourceDatabase(adminUrl, names.source);
  await snapshot(ctx());
  await createBranch(ctx(), "owned");
});

after(async () => {
  await dropTestDatabases(adminUrl, names);
  await server.stop();
});

describe("a database with the branch prefix but no pgbranch marker", () => {
  const foreign = () => `${names.prefix}legacy`;

  before(() => createForeign(foreign()));

  it("delete refuses", async () => {
    await assert.rejects(
      deleteBranch(ctx(), "legacy"),
      refusal(/Refusing to drop database ".*legacy": it was not created by pgbranch/),
    );
    await assert.rejects(deleteBranch(ctx(), "legacy", { ifExists: true }), refusal(/Refusing to drop/));
    await assertIntact(foreign());
  });

  it("create --reset refuses, and so does --if-not-exists (it would hand out a foreign database)", async () => {
    await assert.rejects(createBranch(ctx(), "legacy", { reset: true }), refusal(/Refusing to reset/));
    await assert.rejects(createBranch(ctx(), "legacy", { ifNotExists: true }), refusal(/Refusing to reuse/));
    await assert.rejects(createBranch(ctx(), "legacy"), refusal(/Refusing to reuse/));
    await assertIntact(foreign());
    assert.equal(await databaseComment(adminUrl, foreign()), null, "it was not tagged either");
  });

  it("prune skips it however old everything looks, and list reports it as unmanaged", async () => {
    const list = await listBranches(ctx());
    assert.ok(!list.branches.some((b) => b.database === foreign()));
    assert.ok(list.unmanaged.includes(foreign()));

    const result = await pruneBranches(ctx(FAR_FUTURE), { olderThanMs: 1000 });
    assert.ok(result.pruned.some((b) => b.label === "owned"), "the owned branch was pruned");
    assert.ok(!result.pruned.some((b) => b.database === foreign()));
    await assertIntact(foreign());
    assert.equal(await databaseExists(adminUrl, `${names.prefix}owned`), false);
  });
});

describe("databases with a comment that is not a valid marker for this setup", () => {
  const cases: [suffix: string, comment: (n: Names) => string, expect: RegExp][] = [
    ["plain_comment", () => "pgbranch", /was not created by pgbranch/],
    ["broken_json", () => "pgbranch:{not json", /was not created by pgbranch/],
    [
      "other_prefix",
      (n) =>
        encodeMarker({ v: 1, kind: "branch", prefix: "zz_", from: n.template, createdAt: "2020-01-01T00:00:00.000Z" }),
      /created by a pgbranch setup with prefix "zz_"/,
    ],
    [
      "template_kind",
      (n) =>
        encodeMarker({ v: 1, kind: "template", prefix: n.prefix, from: n.source, createdAt: "2020-01-01T00:00:00.000Z" }),
      /created it as a template database, not a branch database/,
    ],
  ];

  for (const [suffix, comment, expect] of cases) {
    it(`refuses ${suffix}`, async () => {
      const name = `${names.prefix}${suffix}`;
      await createForeign(name, comment(names));
      await assert.rejects(deleteBranch(ctx(), suffix), refusal(expect));
      await assert.rejects(createBranch(ctx(), suffix, { reset: true }), refusal(expect));
      const result = await pruneBranches(ctx(FAR_FUTURE), { olderThanMs: 1000 });
      assert.ok(!result.pruned.some((b) => b.database === name));
      await assertIntact(name);
    });
  }
});

describe("the source, the template and the system databases", () => {
  it("cannot be dropped through the guard under any expected kind", async () => {
    const targets = [names.source, "postgres", "template0", "template1"];
    await withAdmin(ctx(), async (admin) => {
      for (const target of targets) {
        for (const kind of ["branch", "template", "build"] as const) {
          await assert.rejects(
            dropOwnedDatabase(admin, config(), target, kind),
            refusal(/Refusing to drop/),
            `${target} as ${kind}`,
          );
        }
      }
      // The template is pgbranch's own, but it is not a branch and not a build.
      await assert.rejects(
        dropOwnedDatabase(admin, config(), names.template, "branch"),
        refusal(/it is the configured template database/),
      );
      await assert.rejects(
        dropOwnedDatabase(admin, config(), names.template, "build"),
        refusal(/created it as a template database, not a build database/),
      );
    });
    for (const target of [...targets, names.template]) {
      assert.equal(await databaseExists(adminUrl, target), true, target);
    }
  });

  it("the source stays protected even if someone puts a pgbranch marker on it", async () => {
    const before = await fingerprint(adminUrl, names.source);
    const forged = encodeMarker({
      v: 1,
      kind: "branch",
      prefix: names.prefix,
      from: names.template,
      createdAt: "2020-01-01T00:00:00.000Z",
    });
    await sql(adminUrl, "postgres", `COMMENT ON DATABASE "${names.source}" IS '${forged}'`);
    try {
      await withAdmin(ctx(), async (admin) => {
        await assert.rejects(
          dropOwnedDatabase(admin, config(), names.source, "branch"),
          refusal(/it is the configured source database/),
        );
      });
      await pruneBranches(ctx(FAR_FUTURE), { olderThanMs: 1000 });
      assert.equal(await fingerprint(adminUrl, names.source), before);
    } finally {
      await sql(adminUrl, "postgres", `COMMENT ON DATABASE "${names.source}" IS NULL`);
    }
  });

  it("branch names can never resolve to them", async () => {
    // "postgres" becomes "<prefix>postgres", which simply does not exist.
    for (const name of ["postgres", "template1", names.source, names.template]) {
      await assert.rejects(deleteBranch(ctx(), name), /does not exist/);
      assert.equal(await databaseExists(adminUrl, name), true);
    }
  });
});

describe("snapshot and foreign databases", () => {
  it("refuses to replace a template database it did not build", async () => {
    const other = { ...names, template: `pgbt_${names.id}_foreign_tpl` };
    await createForeign(other.template);
    await assert.rejects(
      snapshot(testContext(adminUrl, testConfig(other, { rules: FIXTURE_RULES, safety: FIXTURE_SAFETY }))),
      refusal(/Refusing to replace database ".*_foreign_tpl": it was not created by pgbranch/),
    );
    await assertIntact(other.template);
    assert.equal(await databaseExists(adminUrl, buildDatabaseName(other.template)), false);
  });

  it("refuses to remove foreign databases that happen to have its temporary names", async () => {
    for (const temp of [buildDatabaseName(names.template), retiredDatabaseName(names.template)]) {
      await createForeign(temp);
      try {
        await assert.rejects(
          snapshot(ctx()),
          refusal(/Refusing to drop database ".*": it was not created by pgbranch/),
        );
        await assertIntact(temp);
      } finally {
        await sql(adminUrl, "postgres", `DROP DATABASE "${temp}"`);
      }
    }
    // and the real template was not disturbed by the refused runs
    assert.equal(await databaseExists(adminUrl, names.template), true);
    await createBranch(ctx(), "after-refusal");
  });

  it("never tags or alters the source", async () => {
    const before = await fingerprint(adminUrl, names.source);
    await snapshot(ctx());
    const [row] = await sql(
      adminUrl,
      "postgres",
      "SELECT datistemplate, datallowconn, shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1",
      [names.source],
    );
    assert.deepEqual(row, { datistemplate: false, datallowconn: true, c: null });
    assert.equal(await fingerprint(adminUrl, names.source), before);
  });
});
