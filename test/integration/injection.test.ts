import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { snapshot } from "../../src/snapshot.ts";
import {
  type Names,
  databaseExists,
  dropTestDatabases,
  sql,
  testConfig,
  testContext,
  uniqueNames,
} from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";

let server: TestServer;
let adminUrl: string;
const names: Names = uniqueNames();

// Names an attacker (or an unlucky ORM) might produce. If any of these broke
// out of its quotes, the statement after it would drop the canary table.
const HOSTILE_TABLE = 'users"; DROP TABLE canary; --';
const HOSTILE_COLUMN = "email'; DROP TABLE canary; --";
const HOSTILE_SCHEMA = 'app"."x';

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
const ref = (...parts: string[]) => parts.map(q).join(".");
// The hostile column is called "email...", so the safety check (rightly)
// insists on a rule for it; tests that are about something else switch it off.
const NO_PATTERNS = { safety: { patterns: [] } };

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  await sql(adminUrl, "postgres", `CREATE DATABASE "${names.source}" TEMPLATE template0`);
  await sql(adminUrl, names.source, `CREATE SCHEMA ${q(HOSTILE_SCHEMA)}`);
  await sql(
    adminUrl,
    names.source,
    `CREATE TABLE ${q(HOSTILE_SCHEMA)}.${q(HOSTILE_TABLE)} (id integer PRIMARY KEY, ${q(HOSTILE_COLUMN)} text, "plain" text)`,
  );
  await sql(
    adminUrl,
    names.source,
    `INSERT INTO ${q(HOSTILE_SCHEMA)}.${q(HOSTILE_TABLE)} VALUES (1, 'a@real.test', 'p1'), (2, 'b@real.test', 'p2')`,
  );
  await sql(adminUrl, names.source, "CREATE TABLE canary (id integer PRIMARY KEY)");
  await sql(adminUrl, names.source, "INSERT INTO canary VALUES (1)");
  await sql(adminUrl, names.source, "CREATE TABLE parent (code text PRIMARY KEY)");
  await sql(adminUrl, names.source, "CREATE TABLE child (id integer PRIMARY KEY, code text REFERENCES parent (code))");
  await sql(adminUrl, names.source, "INSERT INTO parent VALUES ('A1'), ('B2')");
  await sql(adminUrl, names.source, "INSERT INTO child VALUES (1, 'A1'), (2, 'B2'), (3, 'A1')");
});

after(async () => {
  await dropTestDatabases(adminUrl, names);
  await server.stop();
});

async function queryTemplate(text: string): Promise<Record<string, unknown>[]> {
  const probe = `pgbt_${names.id}_probe`;
  await sql(adminUrl, "postgres", `CREATE DATABASE "${probe}" TEMPLATE "${names.template}"`);
  try {
    return await sql(adminUrl, probe, text);
  } finally {
    await sql(adminUrl, "postgres", `DROP DATABASE "${probe}" WITH (FORCE)`);
  }
}

describe("injection, against a real server", () => {
  it("hostile schema, table and column names are rewritten as data, and the canary survives", async () => {
    const strategies: Record<string, unknown>[] = [
      { strategy: "email" },
      { strategy: "hash" },
      { strategy: "name" },
      { strategy: "phone" },
      { strategy: "mask", keepLast: 2 },
      { strategy: "shuffle" },
      { strategy: "constant", value: "'); DROP TABLE canary; --" },
      { strategy: "null" },
      { strategy: "sql", expression: "'fixed'" },
    ];
    for (const extra of strategies) {
      const config = testConfig(names, {
        rules: [{ column: ref(HOSTILE_SCHEMA, HOSTILE_TABLE, HOSTILE_COLUMN), ...extra }],
      });
      await snapshot(testContext(adminUrl, config));

      const rows = await queryTemplate(
        `SELECT ${q(HOSTILE_COLUMN)} AS v FROM ${q(HOSTILE_SCHEMA)}.${q(HOSTILE_TABLE)} ORDER BY id`,
      );
      assert.equal(rows.length, 2, String(extra.strategy));
      if (extra.strategy !== "shuffle") {
        for (const row of rows) {
          assert.ok(!String(row.v).includes("@real.test"), `${String(extra.strategy)}: ${String(row.v)}`);
        }
      }
      if (extra.strategy === "constant") {
        assert.equal(rows[0]!.v, "'); DROP TABLE canary; --", "the payload was stored as a plain string");
      }
      assert.deepEqual(await queryTemplate("SELECT count(*)::int AS n FROM canary"), [{ n: 1 }]);
      assert.deepEqual(await sql(adminUrl, names.source, "SELECT count(*)::int AS n FROM canary"), [{ n: 1 }]);
    }
  });

  it("hostile table names work for truncate too", async () => {
    const config = testConfig(names, {
      rules: [{ table: ref(HOSTILE_SCHEMA, HOSTILE_TABLE), strategy: "truncate" }],
    });
    await snapshot(testContext(adminUrl, config));
    assert.deepEqual(
      await queryTemplate(`SELECT count(*)::int AS n FROM ${q(HOSTILE_SCHEMA)}.${q(HOSTILE_TABLE)}`),
      [{ n: 0 }],
    );
    assert.deepEqual(await queryTemplate("SELECT count(*)::int AS n FROM canary"), [{ n: 1 }]);
  });

  it("a custom sql expression cannot smuggle in a second statement", async () => {
    const config = testConfig(names, {
      ...NO_PATTERNS,
      rules: [
        {
          column: ref(HOSTILE_SCHEMA, HOSTILE_TABLE, "plain"),
          strategy: "sql",
          expression: "'x'); DROP TABLE canary; SELECT ('y'",
        },
      ],
    });
    await assert.rejects(
      snapshot(testContext(adminUrl, config)),
      /Anonymisation rule "sql .*" failed: cannot insert multiple commands into a prepared statement/,
    );
    assert.deepEqual(await sql(adminUrl, names.source, "SELECT count(*)::int AS n FROM canary"), [{ n: 1 }]);
    assert.deepEqual(await queryTemplate("SELECT count(*)::int AS n FROM canary"), [{ n: 1 }]);
  });

  it("a hostile template name is created as exactly that name", async () => {
    const hostile = { ...names, template: `pgbt_${names.id}"; DROP DATABASE postgres; --` };
    await snapshot(testContext(adminUrl, testConfig(hostile, NO_PATTERNS)));
    assert.equal(await databaseExists(adminUrl, hostile.template), true);
    assert.equal(await databaseExists(adminUrl, "postgres"), true);
  });

  it("disableTriggers lets both sides of a foreign key be hashed consistently", async () => {
    const rules = [
      { column: "public.parent.code", strategy: "hash", length: 12 },
      { column: "public.child.code", strategy: "hash", length: 12 },
    ];
    // With foreign keys enforced, rewriting the referenced side first is rejected...
    await assert.rejects(
      snapshot(testContext(adminUrl, testConfig(names, { rules, ...NO_PATTERNS }))),
      /Anonymisation rule "hash public\.parent\.code" failed: .*violates foreign key constraint/,
    );
    // ...and with triggers disabled both sides map to the same digests.
    await snapshot(testContext(adminUrl, testConfig(names, { rules, disableTriggers: true, ...NO_PATTERNS })));
    assert.deepEqual(
      await queryTemplate(
        "SELECT count(*)::int AS n FROM child c JOIN parent p ON p.code = c.code WHERE c.code ~ '^[0-9a-f]{12}$'",
      ),
      [{ n: 3 }],
    );
  });
});
