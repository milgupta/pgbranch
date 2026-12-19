import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type CliIo, main } from "../../src/cli.ts";
import { passwordOfUrl, urlForDatabase } from "../../src/db.ts";
import {
  type Names,
  createSourceDatabase,
  databaseExists,
  dropTestDatabases,
  FIXTURE_RULES,
  FIXTURE_SAFETY,
  sql,
  TEST_SALT,
  uniqueNames,
} from "../helpers/fixtures.ts";
import { type TestServer, startTestServer } from "../helpers/server.ts";

let server: TestServer;
let adminUrl: string;
let dir: string;
let configPath: string;
let githubOutput: string;
const names: Names = uniqueNames();

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the CLI in-process with captured output and an explicit environment. */
async function pgbranch(args: string[], env: Record<string, string | undefined> = {}): Promise<Run> {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    env: { PGBRANCH_ADMIN_URL: adminUrl, PGBRANCH_SALT: TEST_SALT, ...env },
    appendFile: (path, text) => writeFileSync(path, text, { flag: "a" }),
    stdout: (t) => void (stdout += t),
    stderr: (t) => void (stderr += t),
  };
  const code = await main(["--config", configPath, ...args], io);
  return { code, stdout, stderr };
}

function writeConfig(overrides: Record<string, unknown> = {}): void {
  writeFileSync(
    configPath,
    JSON.stringify({
      source: names.source,
      template: names.template,
      prefix: names.prefix,
      ttl: "7d",
      rules: FIXTURE_RULES,
      safety: FIXTURE_SAFETY,
      ...overrides,
    }),
  );
}

before(async () => {
  server = await startTestServer();
  adminUrl = server.adminUrl;
  dir = mkdtempSync(join(tmpdir(), "pgbranch-cli-"));
  configPath = join(dir, "pgbranch.config.json");
  githubOutput = join(dir, "github-output");
  writeConfig();
  await createSourceDatabase(adminUrl, names.source);
});

after(async () => {
  rmSync(dir, { recursive: true, force: true });
  await dropTestDatabases(adminUrl, names);
  await server.stop();
});

describe("cli: usage", () => {
  it("--help and --version need no config or database", async () => {
    const help = await main(["--help"], {
      env: {},
      appendFile: () => {},
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(help, 0);
    const version = await pgbranch(["--version"]);
    assert.equal(version.code, 0);
    assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);
  });

  it("rejects unknown commands, unknown flags and misplaced flags with exit code 2", async () => {
    for (const args of [["frobnicate"], ["list", "--bogus"], ["list", "--reset"], ["create"], ["delete", "a", "b"], ["list", "extra"]]) {
      const r = await pgbranch(args);
      assert.equal(r.code, 2, args.join(" "));
      assert.match(r.stderr, /^pgbranch: .*\nRun "pgbranch --help" for usage\.\n$/s);
      assert.equal(r.stdout, "");
    }
    assert.match((await pgbranch(["list", "--reset"])).stderr, /"pgbranch list" does not take --reset/);
    assert.match((await pgbranch(["create", "x", "--output", "yaml"])).stderr, /--output must be one of text, json, env, github/);
    assert.match(
      (await pgbranch(["create", "x", "--reset", "--if-not-exists"])).stderr,
      /cannot be used together/,
    );
  });

  it("reports config and environment problems without a stack trace", async () => {
    const missing = await main(["--config", join(dir, "nope.json"), "list"], {
      env: {},
      appendFile: () => {},
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(missing, 1);

    const noEnv = await pgbranch(["list"], { PGBRANCH_ADMIN_URL: undefined });
    assert.equal(noEnv.code, 1);
    assert.equal(
      noEnv.stderr.split("\n")[0],
      "pgbranch: Environment variable PGBRANCH_ADMIN_URL is not set. It must hold the admin connection string, for example postgres://postgres:secret@db.internal:5432/postgres",
    );
    assert.ok(!noEnv.stderr.includes("    at "), "no stack trace");
  });
});

describe("cli: full lifecycle", () => {
  const password = () => passwordOfUrl(adminUrl)!;

  it("audit lists covered, uncovered and ignored columns, exiting 1 when something is uncovered", async () => {
    writeConfig({ rules: FIXTURE_RULES.filter((r) => r.column !== "public.users.ssn") });
    const bad = await pgbranch(["audit"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /UNCOVERED — look sensitive, no rule \(snapshot will refuse to run\) \(1\)\n {2}public\.users\.ssn {2}text {2}\[matches \*ssn\*\]/);

    writeConfig();
    const good = await pgbranch(["audit"]);
    assert.equal(good.code, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /COVERED — rewritten by a rule \(13\)/);
    assert.match(good.stdout, /public\.users\.email {2,}text {2,}\[rule: email\]/);
    assert.match(good.stdout, /public\.sessions\.token {2,}text {2,}\[table truncated\]/);
    assert.match(good.stdout, /UNCOVERED .* \(0\)\n {2}none/);
    assert.match(good.stdout, /IGNORED — look sensitive, allowlisted in safety\.allow \(1\)\n {2}public\.users\.email_verified/);

    const json = JSON.parse((await pgbranch(["audit", "--output", "json"])).stdout);
    assert.equal(json.uncovered.length, 0);
    assert.equal(json.ignored[0].column.column, "email_verified");
  });

  it("snapshot --dry-run prints the SQL without touching the server or revealing the salt", async () => {
    const r = await pgbranch(["snapshot", "--dry-run"], { PGBRANCH_ADMIN_URL: undefined });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /-- email public\.users\.email\n-- \$1 = <salt from \$PGBRANCH_SALT>\n-- \$2 = "example\.com"\nUPDATE "public"\."users" SET "email" = /);
    assert.match(r.stdout, /TRUNCATE TABLE "public"\."sessions";/);
    assert.ok(!r.stdout.includes(TEST_SALT));
    assert.equal(await databaseExists(adminUrl, names.template), false);
  });

  it("snapshot refuses when a sensitive column is uncovered (exit 1) and then succeeds", async () => {
    writeConfig({ rules: FIXTURE_RULES.filter((r) => r.column !== "public.users.ssn") });
    const refused = await pgbranch(["snapshot"]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /pgbranch: Snapshot refused; nothing was changed\./);
    assert.match(refused.stderr, /public\.users\.ssn \(text\) — matches \*ssn\*/);
    assert.equal(await databaseExists(adminUrl, names.template), false);

    writeConfig();
    const ok = await pgbranch(["snapshot"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /^Template "pgbt_\w+_tpl" created from "pgbt_\w+_src" \(.*, 11 rule\(s\) applied, 13 column\(s\) anonymised, 1 allowlisted\)\.\n$/);
    assert.match(ok.stderr, /Copying ".*_src" to ".*_tpl_pgbranch_new"/);
    assert.ok(!(ok.stdout + ok.stderr).includes(password()), "no password in output");
    assert.ok(!(ok.stdout + ok.stderr).includes(TEST_SALT), "no salt in output");
  });

  it("create prints a masked URL by default and never leaks the password", async () => {
    const r = await pgbranch(["create", "pr-123"]);
    assert.equal(r.code, 0, r.stderr);
    const database = `${names.prefix}pr_123`;
    const real = urlForDatabase(adminUrl, database);
    assert.equal(r.stdout, real.replace(`:${password()}@`, ":****@") + "\n");
    assert.ok(!(r.stdout + r.stderr).includes(password()));
    assert.equal(await databaseExists(adminUrl, database), true);

    const again = await pgbranch(["create", "pr-123"]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists\. Use --if-not-exists/);

    const shown = await pgbranch(["create", "pr-123", "--if-not-exists", "--show-password", "--quiet"]);
    assert.equal(shown.code, 0);
    assert.equal(shown.stdout, real + "\n");
    assert.equal(shown.stderr, "");
  });

  it("create --output env and json", async () => {
    const database = `${names.prefix}pr_123`;
    const real = urlForDatabase(adminUrl, database);
    const env = await pgbranch(["create", "pr-123", "--if-not-exists", "--output", "env", "--show-password"]);
    assert.equal(env.stdout, `PGBRANCH_DATABASE='${database}'\nDATABASE_URL='${real}'\n`);

    const json = await pgbranch(["create", "pr-123", "--reset", "--output", "json"]);
    assert.deepEqual(JSON.parse(json.stdout), {
      database,
      url: real.replace(`:${password()}@`, ":****@"),
      created: true,
      reset: true,
    });
  });

  it("create --output github writes $GITHUB_OUTPUT and shows the URL only inside ::add-mask::", async () => {
    const r = await pgbranch(["create", "pr-456", "--reset", "--output", "github"], {
      GITHUB_OUTPUT: githubOutput,
    });
    assert.equal(r.code, 0, r.stderr);
    const database = `${names.prefix}pr_456`;
    const real = urlForDatabase(adminUrl, database);

    assert.equal(readFileSync(githubOutput, "utf8"), `database=${database}\nurl=${real}\ncreated=true\n`);

    const stdoutLines = r.stdout.trimEnd().split("\n");
    assert.ok(stdoutLines.includes(`::add-mask::${real}`));
    assert.ok(stdoutLines.includes(`::add-mask::${password()}`));
    for (const line of [...stdoutLines, ...r.stderr.split("\n")]) {
      if (line.includes(password())) {
        assert.ok(line.startsWith("::add-mask::"), `secret outside a mask command: ${line}`);
      }
    }

    const noFile = await pgbranch(["url", "pr-456", "--output", "github"]);
    assert.equal(noFile.code, 1);
    assert.match(noFile.stderr, /needs the GITHUB_OUTPUT environment variable/);
    assert.ok(!(noFile.stdout + noFile.stderr).includes(password()));
  });

  it("url prints the URL of an existing branch only", async () => {
    const r = await pgbranch(["url", "pr-456", "--show-password"]);
    assert.equal(r.stdout, urlForDatabase(adminUrl, `${names.prefix}pr_456`) + "\n");
    const missing = await pgbranch(["url", "pr-999"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /does not exist/);
  });

  it("list shows a table and JSON", async () => {
    const r = await pgbranch(["list"]);
    assert.equal(r.code, 0);
    const lines = r.stdout.trimEnd().split("\n");
    assert.match(lines[0]!, /^DATABASE\s+NAME\s+SIZE\s+CREATED\s+AGE$/);
    assert.match(lines[1]!, new RegExp(`^${names.prefix}pr_123\\s+pr-123\\s+[\\d.]+ MB\\s+\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ\\s+\\d+[sm]$`));
    assert.equal(lines.length, 3);

    const json = JSON.parse((await pgbranch(["list", "--output", "json"])).stdout);
    assert.deepEqual(
      json.branches.map((b: { label: string }) => b.label),
      ["pr-123", "pr-456"],
    );
  });

  it("delete refuses foreign databases, deletes owned ones, and supports --if-exists", async () => {
    const foreign = `${names.prefix}foreign`;
    await sql(adminUrl, "postgres", `CREATE DATABASE "${foreign}" TEMPLATE template0`);
    const refused = await pgbranch(["delete", "foreign"]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /pgbranch: Refusing to drop database ".*foreign": it was not created by pgbranch/);
    assert.equal(await databaseExists(adminUrl, foreign), true);

    const ok = await pgbranch(["delete", "pr-456"]);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout, `Deleted ${names.prefix}pr_456\n`);
    assert.equal(await databaseExists(adminUrl, `${names.prefix}pr_456`), false);

    const gone = await pgbranch(["delete", "pr-456"]);
    assert.equal(gone.code, 1);
    const idempotent = await pgbranch(["delete", "pr-456", "--if-exists"]);
    assert.equal(idempotent.code, 0);
    assert.match(idempotent.stdout, /does not exist; nothing deleted/);

    const list = await pgbranch(["list"]);
    assert.match(list.stdout, new RegExp(`Not managed by pgbranch .*: ${foreign}`));
  });

  it("prune uses the config ttl by default, honours --dry-run and --older-than", async () => {
    const database = `${names.prefix}pr_123`;
    const fresh = await pgbranch(["prune"]);
    assert.equal(fresh.code, 0);
    assert.equal(fresh.stdout, "Nothing pruned.\n1 kept.\n");

    // Backdate the branch by rewriting its marker, as if it had been created long ago.
    const [row] = await sql(
      adminUrl,
      "postgres",
      "SELECT shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1",
      [database],
    );
    const backdated = String(row!.c).replace(/"createdAt":"[^"]+"/, '"createdAt":"2020-01-01T00:00:00.000Z"');
    await sql(adminUrl, "postgres", `COMMENT ON DATABASE "${database}" IS '${backdated}'`);

    const dry = await pgbranch(["prune", "--dry-run"]);
    assert.match(dry.stdout, new RegExp(`^Would drop 1 branch database:\\n  ${database}\\s+pr-123`));
    assert.equal(await databaseExists(adminUrl, database), true);

    const bad = await pgbranch(["prune", "--older-than", "soon"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /invalid duration "soon"/);

    const real = await pgbranch(["prune", "--older-than", "30d", "--output", "json"]);
    assert.equal(real.code, 0);
    assert.deepEqual(
      JSON.parse(real.stdout).pruned.map((b: { database: string }) => b.database),
      [database],
    );
    assert.equal(await databaseExists(adminUrl, database), false);
    assert.equal(await databaseExists(adminUrl, `${names.prefix}foreign`), true, "foreign database untouched");
    assert.equal(await databaseExists(adminUrl, names.template), true);
    assert.equal(await databaseExists(adminUrl, names.source), true);
  });

  it("prune without any age is a usage error", async () => {
    writeConfig({ ttl: undefined });
    const r = await pgbranch(["prune"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /prune needs an age/);
    writeConfig();
  });
});

describe("cli: as a real process", () => {
  it("runs from the TypeScript entry point with real stdout, stderr and exit codes", () => {
    const entry = join(import.meta.dirname, "../../src/main.ts");
    const env = { ...process.env, PGBRANCH_ADMIN_URL: adminUrl, PGBRANCH_SALT: TEST_SALT };

    const list = spawnSync(process.execPath, [entry, "--config", configPath, "list"], { env, encoding: "utf8" });
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /No branch databases\.|DATABASE/);

    const bad = spawnSync(process.execPath, [entry, "--config", configPath, "delete", "postgres"], {
      env,
      encoding: "utf8",
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^pgbranch: Database ".*postgres" does not exist\.\n$/);
    assert.equal(bad.stdout, "");

    const usage = spawnSync(process.execPath, [entry, "nonsense"], { env, encoding: "utf8" });
    assert.equal(usage.status, 2);
  });
});
