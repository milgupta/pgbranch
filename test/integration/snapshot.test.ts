import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { PgBranchError } from "../../src/errors.ts";
import { decodeMarker } from "../../src/metadata.ts";
import {
  buildDatabaseName,
  retiredDatabaseName,
  snapshot,
  snapshotLockKey,
} from "../../src/snapshot.ts";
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
  USER_COUNT,
} from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";
import { urlForDatabase } from "../../src/db.ts";

let server: TestServer;
let adminUrl: string;
const names: Names = uniqueNames();

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  await createSourceDatabase(adminUrl, names.source);
});

after(async () => {
  await dropTestDatabases(adminUrl, names);
  await server.stop();
});

/** Read from the template by copying it, since it does not accept connections. */
async function queryTemplate(text: string): Promise<Record<string, unknown>[]> {
  const probe = `pgbt_${names.id}_probe`;
  await sql(adminUrl, "postgres", `CREATE DATABASE "${probe}" TEMPLATE "${names.template}"`);
  try {
    return await sql(adminUrl, probe, text);
  } finally {
    await sql(adminUrl, "postgres", `DROP DATABASE "${probe}" WITH (FORCE)`);
  }
}

describe("snapshot", () => {
  const fullConfig = () => testConfig(names, { rules: FIXTURE_RULES, safety: FIXTURE_SAFETY });

  it("builds an anonymised template and leaves the source untouched", async () => {
    const before = await fingerprint(adminUrl, names.source);
    const log: string[] = [];
    const result = await snapshot(testContext(adminUrl, fullConfig(), { log: (m) => log.push(m) }));

    assert.equal(result.template, names.template);
    assert.equal(result.replaced, false);
    assert.equal(result.statements, FIXTURE_RULES.length);
    assert.ok(result.sizeBytes > 0);
    assert.ok(log.some((l) => l.includes(`email public.users.email — ${USER_COUNT} row(s)`)), log.join("\n"));

    // Source: byte-for-byte the same data, no marker, still a normal database.
    assert.equal(await fingerprint(adminUrl, names.source), before);
    assert.equal(await databaseComment(adminUrl, names.source), null);

    // Template: flagged, closed to connections, tagged, and no temp databases left.
    const [tpl] = await sql(
      adminUrl,
      "postgres",
      "SELECT datistemplate, datallowconn FROM pg_database WHERE datname = $1",
      [names.template],
    );
    assert.deepEqual(tpl, { datistemplate: true, datallowconn: false });
    const marker = decodeMarker(await databaseComment(adminUrl, names.template));
    assert.equal(marker?.kind, "template");
    assert.equal(marker?.from, names.source);
    assert.equal(marker?.prefix, names.prefix);
    assert.equal(await databaseExists(adminUrl, buildDatabaseName(names.template)), false);
    assert.equal(await databaseExists(adminUrl, retiredDatabaseName(names.template)), false);
    await assert.rejects(sql(adminUrl, names.template, "SELECT 1"), /not currently accepting connections/);
  });

  it("actually anonymises every covered column", async () => {
    const users = await queryTemplate("SELECT * FROM users ORDER BY id");
    assert.equal(users.length, USER_COUNT);
    const sourceUsers = await sql(adminUrl, names.source, "SELECT * FROM users ORDER BY id");

    for (const [i, u] of users.entries()) {
      const src = sourceUsers[i]!;
      assert.equal(u.id, src.id, "untouched columns are preserved");
      assert.equal(u.login_count, src.login_count);
      assert.equal(u.email_verified, src.email_verified);

      assert.match(String(u.email), /^user_[0-9a-f]{16}@example\.com$/);
      assert.match(String(u.full_name), /^[A-Z][a-z]+ [A-Z][a-z]+$/);
      assert.notEqual(u.full_name, src.full_name);
      assert.match(String(u.phone), /^\+1555\d{7}$/);
      assert.equal(u.password_hash, "x");
      // mask keeps the last four characters only
      assert.equal(String(u.ssn), "*******" + String(src.ssn).slice(-4));
      assert.equal(u.notes, null);
    }

    const dump = JSON.stringify(users);
    assert.ok(!dump.includes("real-customer.test"), "no real email survives");
    assert.ok(!dump.includes("Real Person"), "no real name survives");
    assert.ok(!dump.includes("+44"), "no real phone survives");
    assert.ok(!dump.includes("bcrypt"), "no password hash survives");

    // shuffle: same multiset of cities, different assignment
    const cities = users.map((u) => String(u.city));
    const sourceCities = sourceUsers.map((u) => String(u.city));
    assert.deepEqual([...cities].sort(), [...sourceCities].sort());
    assert.notDeepEqual(cities, sourceCities);

    // truncate emptied the table; untouched tables are intact
    assert.deepEqual(await queryTemplate("SELECT count(*)::int AS n FROM sessions"), [{ n: 0 }]);
    assert.deepEqual(await queryTemplate("SELECT name FROM products ORDER BY id"), [
      { name: "Widget" },
      { name: "Gadget" },
    ]);

    const orders = await queryTemplate("SELECT * FROM orders ORDER BY id");
    assert.equal(orders.length, 100);
    for (const o of orders) {
      assert.match(String(o.card_number), /^[0-9a-f]{64}$/);
      assert.equal(Number(o.total), Math.round(Number(o.total)), "sql strategy applied round()");
    }
  });

  it("preserves uniqueness and joins across tables", async () => {
    // UNIQUE(users.email) still holds and nothing collapsed.
    assert.deepEqual(await queryTemplate("SELECT count(DISTINCT email)::int AS n FROM users"), [
      { n: USER_COUNT },
    ]);
    assert.deepEqual(await queryTemplate("SELECT count(DISTINCT card_number)::int AS n FROM orders"), [
      { n: 100 },
    ]);
    // orders.customer_email was anonymised by a separate rule, yet still joins
    // to the same user it did before, because the mapping is deterministic.
    assert.deepEqual(
      await queryTemplate(
        `SELECT count(*)::int AS n
           FROM orders o JOIN users u ON u.email = o.customer_email
          WHERE u.id = o.user_id`,
      ),
      [{ n: 100 }],
    );
  });

  it("is deterministic across refreshes with the same salt, and replaces the old template", async () => {
    const first = await queryTemplate("SELECT id, email, full_name, phone FROM users ORDER BY id");
    const oldOid = await sql(adminUrl, "postgres", "SELECT oid FROM pg_database WHERE datname = $1", [
      names.template,
    ]);

    const result = await snapshot(testContext(adminUrl, fullConfig()));
    assert.equal(result.replaced, true);

    const second = await queryTemplate("SELECT id, email, full_name, phone FROM users ORDER BY id");
    assert.deepEqual(second, first);
    const newOid = await sql(adminUrl, "postgres", "SELECT oid FROM pg_database WHERE datname = $1", [
      names.template,
    ]);
    assert.notDeepEqual(newOid, oldOid, "the template is a freshly built database");
    assert.equal(await databaseExists(adminUrl, retiredDatabaseName(names.template)), false);
    assert.equal(await databaseExists(adminUrl, buildDatabaseName(names.template)), false);
  });

  it("produces different values with a different salt", async () => {
    const first = await queryTemplate("SELECT email FROM users ORDER BY id");
    const ctx = testContext(adminUrl, fullConfig());
    ctx.secrets.salt = "a-completely-different-salt-value";
    await snapshot(ctx);
    const second = await queryTemplate("SELECT email FROM users ORDER BY id");
    assert.notDeepEqual(second, first);
    // put the standard salt back for the tests that follow
    await snapshot(testContext(adminUrl, fullConfig()));
  });

  it("refuses to run when a sensitive-looking column has no rule", async () => {
    const tplBefore = await sql(adminUrl, "postgres", "SELECT oid FROM pg_database WHERE datname = $1", [
      names.template,
    ]);
    const rules = FIXTURE_RULES.filter(
      (r) => r.column !== "public.users.password_hash" && r.table !== "public.sessions",
    );
    await assert.rejects(
      snapshot(testContext(adminUrl, testConfig(names, { rules, safety: FIXTURE_SAFETY }))),
      (err: Error) => {
        assert.ok(err instanceof PgBranchError);
        assert.equal(err.code, "PGBRANCH_AUDIT");
        assert.match(err.message, /Snapshot refused; nothing was changed/);
        assert.match(err.message, /2 columns look sensitive but have no anonymisation rule/);
        assert.match(err.message, /public\.users\.password_hash \(text\) — matches \*password\*/);
        assert.match(err.message, /public\.sessions\.token \(text\) — matches \*token\*/);
        assert.ok(!err.message.includes("email_verified"), "allowlisted column is not reported");
        return true;
      },
    );
    // Nothing happened: same template database, no build database.
    assert.deepEqual(
      await sql(adminUrl, "postgres", "SELECT oid FROM pg_database WHERE datname = $1", [names.template]),
      tplBefore,
    );
    assert.equal(await databaseExists(adminUrl, buildDatabaseName(names.template)), false);
  });

  it("refuses when a mustAnonymise column has no rule, and when a rule points at nothing", async () => {
    await assert.rejects(
      snapshot(
        testContext(
          adminUrl,
          testConfig(names, {
            rules: FIXTURE_RULES,
            safety: { ...FIXTURE_SAFETY, mustAnonymise: ["public.users.login_count"] },
          }),
        ),
      ),
      /public\.users\.login_count \(integer\) — listed in safety\.mustAnonymise/,
    );
    await assert.rejects(
      snapshot(
        testContext(
          adminUrl,
          testConfig(names, {
            rules: [...FIXTURE_RULES, { column: "public.users.nickname", strategy: "null" }],
            safety: FIXTURE_SAFETY,
          }),
        ),
      ),
      /rule "null" targets public\.users\.nickname, which does not exist in the source database/,
    );
  });

  it("a failing rule leaves the previous template intact and removes the half-built copy", async () => {
    const before = await queryTemplate("SELECT id, email FROM users ORDER BY id");
    const [tplBefore] = await sql(
      adminUrl,
      "postgres",
      "SELECT oid, datistemplate, datallowconn, shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1",
      [names.template],
    );

    // The last rule fails at run time (division by zero), after earlier rules
    // have already rewritten data inside the build database.
    const rules = [
      ...FIXTURE_RULES,
      { column: "public.users.login_count", strategy: "sql", expression: "login_count / 0" },
    ];
    await assert.rejects(
      snapshot(testContext(adminUrl, testConfig(names, { rules, safety: FIXTURE_SAFETY }))),
      (err: Error) => {
        assert.ok(err instanceof PgBranchError);
        assert.equal(err.code, "PGBRANCH_RULE_FAILED");
        assert.match(err.message, /Anonymisation rule "sql public\.users\.login_count" failed: division by zero/);
        return true;
      },
    );

    const [tplAfter] = await sql(
      adminUrl,
      "postgres",
      "SELECT oid, datistemplate, datallowconn, shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1",
      [names.template],
    );
    assert.deepEqual(tplAfter, tplBefore, "the template is the very same database as before");
    assert.deepEqual(await queryTemplate("SELECT id, email FROM users ORDER BY id"), before);
    assert.equal(await databaseExists(adminUrl, buildDatabaseName(names.template)), false);
    assert.equal(await databaseExists(adminUrl, retiredDatabaseName(names.template)), false);
  });

  it("a first snapshot that fails leaves no template at all", async () => {
    const fresh = { ...names, template: `pgbt_${names.id}_tpl2` };
    const rules = [
      ...FIXTURE_RULES,
      { column: "public.users.login_count", strategy: "sql", expression: "login_count / 0" },
    ];
    await assert.rejects(
      snapshot(testContext(adminUrl, testConfig(fresh, { rules, safety: FIXTURE_SAFETY }))),
      /division by zero/,
    );
    assert.equal(await databaseExists(adminUrl, fresh.template), false);
    assert.equal(await databaseExists(adminUrl, buildDatabaseName(fresh.template)), false);
  });

  it("cleans up a build database left behind by a crashed run", async () => {
    const build = buildDatabaseName(names.template);
    const config = fullConfig();
    await sql(adminUrl, "postgres", `CREATE DATABASE "${build}" TEMPLATE template0`);
    await sql(
      adminUrl,
      "postgres",
      `COMMENT ON DATABASE "${build}" IS 'pgbranch:{"v":1,"kind":"build","prefix":"${names.prefix}","from":"${names.source}","createdAt":"2026-01-01T00:00:00.000Z"}'`,
    );
    const log: string[] = [];
    await snapshot(testContext(adminUrl, config, { log: (m) => log.push(m) }));
    assert.ok(log.some((l) => l.includes("left behind by an interrupted snapshot")));
    assert.equal(await databaseExists(adminUrl, build), false);
  });

  it("explains a busy source, and --force-disconnect gets past it", async () => {
    const busy = new pg.Client({ connectionString: urlForDatabase(adminUrl, names.source) });
    busy.on("error", () => {});
    await busy.connect();
    try {
      await assert.rejects(snapshot(testContext(adminUrl, fullConfig())), (err: Error) => {
        assert.ok(err instanceof PgBranchError);
        assert.equal(err.code, "PGBRANCH_SOURCE_BUSY");
        assert.match(err.message, /the source database is being accessed by other users \(1 other session\(s\) connected\)/);
        assert.match(err.message, /--force-disconnect/);
        return true;
      });
      // The idle client is still connected: we did not kick anyone out uninvited.
      assert.deepEqual((await busy.query("SELECT 1 AS ok")).rows, [{ ok: 1 }]);

      const log: string[] = [];
      const result = await snapshot(testContext(adminUrl, fullConfig(), { log: (m) => log.push(m) }), {
        forceDisconnect: true,
      });
      assert.equal(result.replaced, true);
      assert.ok(log.some((l) => l.includes("Disconnected 1 session(s)")), log.join("\n"));
      await assert.rejects(busy.query("SELECT 1"));
    } finally {
      await busy.end().catch(() => {});
    }
  });

  it("refuses to run while another snapshot of the same template is in progress", async () => {
    const other = new pg.Client({ connectionString: adminUrl });
    await other.connect();
    try {
      // Stand in for a concurrent run by holding the lock it would hold.
      await other.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        snapshotLockKey(names.template),
      ]);
      await assert.rejects(snapshot(testContext(adminUrl, fullConfig())), (err: Error) => {
        assert.ok(err instanceof PgBranchError);
        assert.equal(err.code, "PGBRANCH_BUSY");
        return true;
      });
      assert.equal(await databaseExists(adminUrl, buildDatabaseName(names.template)), false);
    } finally {
      await other.end();
    }
    // Once the other session is gone the lock is free again.
    await snapshot(testContext(adminUrl, fullConfig()));
  });

  it("fails clearly when the source does not exist", async () => {
    await assert.rejects(
      snapshot(testContext(adminUrl, testConfig({ ...names, source: `pgbt_${names.id}_nope` }))),
      /Source database "pgbt_.*_nope" does not exist/,
    );
  });

  it("requires the salt when a salted strategy is configured", async () => {
    const ctx = testContext(adminUrl, fullConfig());
    delete ctx.secrets.salt;
    await assert.rejects(snapshot(ctx), /PGBRANCH_SALT is not set/);
  });
});
