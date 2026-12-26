import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createBranch } from "../../src/branches.ts";
import { PgBranchError } from "../../src/errors.ts";
import { snapshot } from "../../src/snapshot.ts";
import {
  createSourceDatabase,
  databaseExists,
  dropTestDatabases,
  FIXTURE_RULES,
  FIXTURE_SAFETY,
  sql,
  testConfig,
  testContext,
  uniqueNames,
} from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";

const names = uniqueNames();
const limited = uniqueNames();
const TRICKY = `it's a "quoted" \\ value, with = and ; --`;
let server: TestServer;
let adminUrl: string;

const ctx = (copySettings: string[], log?: (m: string) => void) =>
  testContext(
    adminUrl,
    testConfig(names, { rules: FIXTURE_RULES, safety: FIXTURE_SAFETY, copySettings }),
    log ? { log } : {},
  );
const show = async (database: string, setting: string) =>
  (await sql(adminUrl, database, "SELECT current_setting($1, true) AS v", [setting]))[0]?.v;

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  await createSourceDatabase(adminUrl, names.source);
  await sql(adminUrl, names.source, `CREATE SCHEMA "App Data"`);
  await sql(adminUrl, names.source, `CREATE TABLE "App Data".only_here (id integer)`);
  const alter = `ALTER DATABASE "${names.source}" SET`;
  await sql(adminUrl, "postgres", `${alter} search_path = "$user", "App Data", public`);
  await sql(adminUrl, "postgres", `${alter} timezone = 'Asia/Tokyo'`);
  await sql(adminUrl, "postgres", `${alter} app.tricky = 'it''s a "quoted" \\ value, with = and ; --'`);
  // Exists in the source only, so its name cannot be checked from elsewhere.
  await sql(adminUrl, names.source, `CREATE TEXT SEARCH CONFIGURATION public.only_here (COPY = simple)`);
  await sql(adminUrl, names.source, `${alter} default_text_search_config = 'public.only_here'`);
  await sql(adminUrl, "postgres", `${alter} app.signing_key = 'do-not-copy-me'`);
});

after(async () => {
  await dropTestDatabases(adminUrl, names);
  await server.stop();
});

describe("copySettings", () => {
  it("copies the listed settings to branches, and only names the others", async () => {
    const log: string[] = [];
    const context = ctx(["search_path", "timezone", "app.tricky", "default_text_search_config"], (m) => log.push(m));
    await snapshot(context);
    const { database } = await createBranch(context, "pr-1");

    assert.equal(await show(names.source, "search_path"), `"$user", "App Data", public`);
    assert.equal(await show(database, "search_path"), `"$user", "App Data", public`);
    assert.deepEqual(await sql(adminUrl, database, "SELECT * FROM only_here"), []);
    assert.equal(await show(database, "timezone"), "Asia/Tokyo");
    assert.equal(await show(database, "default_text_search_config"), "public.only_here");
    assert.equal(await show(names.source, "app.tricky"), TRICKY);
    assert.equal(await show(database, "app.tricky"), TRICKY);

    assert.equal(await show(database, "app.signing_key"), null);
    assert.match(log.join("\n"), /branches will not have: app\.signing_key\./);
    assert.doesNotMatch(log.join("\n"), /do-not-copy-me/);
  });

  it("keeps the settings on --reset, and drops them once they are no longer listed", async () => {
    const { database } = await createBranch(ctx([]), "pr-1", { reset: true });
    assert.equal(await show(database, "timezone"), "Asia/Tokyo", "the template still has it");
    await snapshot(ctx([]));
    await createBranch(ctx([]), "pr-1", { reset: true });
    assert.notEqual(await show(database, "timezone"), "Asia/Tokyo");
  });

  it("refuses a setting the source does not have, before copying anything", async () => {
    await assert.rejects(snapshot(ctx(["search_path", "work_mem"])), (err: Error) => {
      assert.ok(err instanceof PgBranchError);
      assert.match(err.message, /does not have: work_mem\./);
      return true;
    });
  });

  it("fails cleanly when the admin role may not set a listed setting", async () => {
    // An ordinary role that owns its databases, but may not set log_statement.
    const role = `pgbt_${limited.id}_role`;
    const password = "not-a-secret";
    await sql(adminUrl, "postgres", `CREATE ROLE "${role}" LOGIN CREATEDB PASSWORD '${password}'`);
    const url = new URL(adminUrl);
    url.username = role;
    url.password = password;
    const context = (copySettings: string[]) =>
      testContext(url.toString(), testConfig(limited, { copySettings }));
    try {
      await sql(adminUrl, "postgres", `CREATE DATABASE "${limited.source}" OWNER "${role}"`);
      await sql(adminUrl, "postgres", `ALTER DATABASE "${limited.source}" SET log_statement = 'none'`);
      await assert.rejects(snapshot(context(["log_statement"])), /Could not copy the database setting "log_statement"/);
      assert.equal(await databaseExists(adminUrl, limited.template), false);
      assert.equal(await databaseExists(adminUrl, `${limited.template}_pgbranch_new`), false);

      // The same at creation time: no half-configured branch stays behind.
      await snapshot(context([]));
      await sql(adminUrl, "postgres", `ALTER DATABASE "${limited.template}" SET log_statement = 'none'`);
      await assert.rejects(createBranch(context([]), "pr-3"), /Could not copy the database setting "log_statement"/);
      assert.equal(await databaseExists(adminUrl, `${limited.prefix}pr_3`), false);
    } finally {
      await dropTestDatabases(adminUrl, limited);
      await sql(adminUrl, "postgres", `DROP ROLE "${role}"`);
    }
  });
});
