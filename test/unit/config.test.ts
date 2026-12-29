import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ConfigError,
  DEFAULT_SENSITIVE_PATTERNS,
  loadConfig,
  needsSalt,
  readSecrets,
  requireSalt,
  validateConfig,
} from "../../src/config.ts";
import { PgBranchError } from "../../src/errors.ts";

function problems(raw: unknown): string[] {
  try {
    validateConfig(raw);
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`);
    return err.problems;
  }
  assert.fail("expected validation to fail");
}

function assertProblem(raw: unknown, pattern: RegExp): void {
  const found = problems(raw);
  assert.ok(
    found.some((p) => pattern.test(p)),
    `no problem matching ${pattern} in:\n${found.join("\n")}`,
  );
}

describe("validateConfig", () => {
  it("applies defaults to a minimal config", () => {
    const config = validateConfig({ source: "app" });
    assert.equal(config.adminUrlEnv, "PGBRANCH_ADMIN_URL");
    assert.equal(config.saltEnv, "PGBRANCH_SALT");
    assert.equal(config.source, "app");
    assert.equal(config.template, "app_pgbranch_template");
    assert.equal(config.prefix, "pgb_");
    assert.equal(config.ttl, undefined);
    assert.equal(config.disableTriggers, false);
    assert.deepEqual(config.rules, []);
    assert.deepEqual(config.safety.patterns, [...DEFAULT_SENSITIVE_PATTERNS]);
    assert.deepEqual(config.safety.allow, []);
  });

  it("parses a full config and fills in per-strategy defaults", () => {
    const config = validateConfig({
      adminUrlEnv: "ADMIN_DB",
      saltEnv: "MY_SALT",
      branchUrlEnv: "BRANCH_BASE",
      source: "app_production",
      template: "app_tpl",
      prefix: "pr_",
      ttl: "7d",
      rules: [
        { column: "public.users.email", strategy: "email" },
        { column: "public.users.full_name", strategy: "name", kind: "first" },
        { column: "users.phone", strategy: "phone" },
        { column: "public.users.password_hash", strategy: "constant", value: "x" },
        { column: "public.users.api_token", strategy: "hash", algorithm: "md5", length: 16 },
        { column: "public.users.notes", strategy: "null" },
        { column: "public.cards.number", strategy: "mask" },
        { column: "public.users.city", strategy: "shuffle" },
        { column: "public.users.dob", strategy: "sql", expression: "date_trunc('year', dob)" },
        { table: "public.sessions", strategy: "truncate", cascade: true },
      ],
      safety: { mustAnonymise: ["public.users.dob"], patterns: ["*mail*"], allow: ["email_verified"] },
    });
    assert.equal(config.ttlMs, 7 * 86_400_000);
    assert.equal(config.rules.length, 10);
    assert.deepEqual(config.rules[0], {
      strategy: "email",
      column: { schema: "public", table: "users", column: "email" },
      domain: "example.com",
    });
    assert.deepEqual(config.rules[2], {
      strategy: "phone",
      column: { schema: "public", table: "users", column: "phone" },
    });
    assert.deepEqual(config.rules[6], {
      strategy: "mask",
      column: { schema: "public", table: "cards", column: "number" },
      keepLast: 4,
      char: "*",
    });
    assert.deepEqual(config.rules[9], {
      strategy: "truncate",
      table: { schema: "public", table: "sessions" },
      cascade: true,
      restartIdentity: false,
    });
    assert.deepEqual(config.safety.patterns, ["*mail*"]);
    assert.deepEqual(config.safety.mustAnonymise, [
      { schema: "public", table: "users", column: "dob" },
    ]);
  });

  it("rejects non-objects", () => {
    assert.throws(() => validateConfig([]), /expected a JSON object/);
    assert.throws(() => validateConfig(null), /expected a JSON object/);
    assert.throws(() => validateConfig("x"), /expected a JSON object/);
  });

  it("requires a source", () => {
    assertProblem({}, /^source: required/);
    assertProblem({ source: 5 }, /^source: expected a database name/);
    assertProblem({ source: "x".repeat(64) }, /^source: database names are limited to 63 bytes/);
    assertProblem({ source: "app?x=1" }, /^source: database names containing "\?" or "#" are not supported/);
    assertProblem({ source: "app", template: "tpl#1" }, /^template: database names containing/);
  });

  it("refuses connection strings and secrets in the file", () => {
    assertProblem(
      { source: "app", adminUrl: "postgres://u:p@h/db" },
      /"adminUrl" is not allowed: connection strings and secrets never go in the config file/,
    );
    assertProblem({ source: "app", salt: "abc" }, /"salt" is not allowed/);
    // and the secret value itself is not echoed back
    assert.ok(!problems({ source: "app", adminUrl: "postgres://u:hunter2@h/db" }).join("\n").includes("hunter2"));
  });

  it("checks that *Env values are variable names, not values", () => {
    assertProblem(
      { source: "app", adminUrlEnv: "postgres://u:p@h/db" },
      /^adminUrlEnv: expected the NAME of an environment variable/,
    );
    assertProblem({ source: "app", saltEnv: "" }, /^saltEnv: expected the NAME/);
  });

  it("flags unknown keys, which are usually typos", () => {
    assertProblem({ source: "app", sorce: "x" }, /unknown key "sorce"/);
    assertProblem(
      { source: "app", rules: [{ column: "a.b.c", strategy: "mask", keeplast: 2 }] },
      /^rules\[0\]: unknown key "keeplast"/,
    );
    assertProblem({ source: "app", safety: { allowed: [] } }, /^safety: unknown key "allowed"/);
  });

  it("protects system databases and the source from being used as the template", () => {
    for (const name of ["postgres", "template0", "template1"]) {
      assertProblem({ source: "app", template: name }, /is a system database/);
    }
    assertProblem({ source: "app", template: "app" }, /^template: must be different from source/);
    assertProblem(
      { source: "app", template: "pgb_template" },
      /^template: must not start with the branch prefix/,
    );
    assertProblem({ source: "pgb_app" }, /^source: must not start with the branch prefix/);
    assertProblem({ source: "template0" }, /template0 cannot be used as a source/);
  });

  it("validates the prefix", () => {
    for (const prefix of ["", "x", "PR_", "1pr_", "pr-", 'p"r', "a".repeat(21), 7]) {
      assertProblem({ source: "app", prefix }, /^prefix: expected 2-20 characters/);
    }
    assert.equal(validateConfig({ source: "app", prefix: "pr_" }).prefix, "pr_");
  });

  it("validates copySettings", () => {
    assert.deepEqual(validateConfig({ source: "app" }).copySettings, []);
    const ok = ["search_path", "TimeZone", "app.tenant_id"];
    assert.deepEqual(validateConfig({ source: "app", copySettings: ok }).copySettings, ok);
    assertProblem({ source: "app", copySettings: "search_path" }, /^copySettings: expected an array/);
    for (const bad of ["", "a b", 'x"; DROP DATABASE y', "a.", 1, "x".repeat(64)]) {
      assertProblem({ source: "app", copySettings: [bad] }, /^copySettings\[0\]: expected a setting name/);
    }
    assertProblem({ source: "app", copySettings: ["ROLE"] }, /^copySettings\[0\]: "ROLE" cannot be copied/);
  });

  it("validates materializedViews", () => {
    assert.equal(validateConfig({ source: "app" }).materializedViews, "refresh");
    assert.equal(validateConfig({ source: "app", materializedViews: "empty" }).materializedViews, "empty");
    assertProblem({ source: "app", materializedViews: "keep" }, /^materializedViews: expected "refresh" or "empty"/);
  });

  it("validates ttl and disableTriggers", () => {
    assertProblem({ source: "app", disableTriggers: "yes" }, /^disableTriggers: expected true or false/);
    assert.equal(validateConfig({ source: "app", disableTriggers: true }).disableTriggers, true);
    assertProblem({ source: "app", ttl: "soon" }, /^ttl: invalid duration/);
    assertProblem({ source: "app", ttl: 7 }, /^ttl: expected a duration string/);
  });

  it("validates rule structure", () => {
    const base = { source: "app" };
    assertProblem({ ...base, rules: {} }, /^rules: expected an array/);
    assertProblem({ ...base, rules: ["x"] }, /^rules\[0\]: expected an object/);
    assertProblem(
      { ...base, rules: [{ column: "a.b.c", strategy: "scramble" }] },
      /^rules\[0\]\.strategy: expected one of null, constant, hash/,
    );
    assertProblem(
      { ...base, rules: [{ column: "c", strategy: "null" }] },
      /^rules\[0\]\.column: expected "schema.table.column"/,
    );
    assertProblem({ ...base, rules: [{ strategy: "null" }] }, /^rules\[0\]\.column: expected/);
    assertProblem(
      { ...base, rules: [{ column: "a.b.c", strategy: "truncate" }] },
      /"truncate" empties a whole table; use "table"/,
    );
    assertProblem(
      { ...base, rules: [{ table: "a.b", strategy: "null" }] },
      /"null" works on a column/,
    );
  });

  it("validates per-strategy options", () => {
    const rule = (r: object) => ({ source: "app", rules: [{ column: "a.b.c", ...r }] });
    assertProblem(rule({ strategy: "constant" }), /^rules\[0\]\.value: expected a string/);
    assertProblem(rule({ strategy: "constant", value: null }), /use the "null" strategy/);
    assertProblem(rule({ strategy: "constant", value: { a: 1 } }), /^rules\[0\]\.value/);
    assertProblem(rule({ strategy: "hash", algorithm: "sha1" }), /^rules\[0\]\.algorithm/);
    assertProblem(rule({ strategy: "hash", length: 4 }), /between 8 and 64/);
    assertProblem(rule({ strategy: "hash", algorithm: "md5", length: 40 }), /between 8 and 32/);
    assertProblem(rule({ strategy: "email", domain: "x'; --" }), /^rules\[0\]\.domain/);
    assertProblem(rule({ strategy: "email", domain: "localhost" }), /^rules\[0\]\.domain/);
    assertProblem(rule({ strategy: "name", kind: "middle" }), /^rules\[0\]\.kind/);
    assertProblem(rule({ strategy: "mask", keepLast: -1 }), /^rules\[0\]\.keepLast/);
    assertProblem(rule({ strategy: "mask", keepLast: 1.5 }), /^rules\[0\]\.keepLast/);
    assertProblem(rule({ strategy: "mask", char: "**" }), /^rules\[0\]\.char/);
    assertProblem(rule({ strategy: "sql" }), /^rules\[0\]\.expression/);
    assertProblem(rule({ strategy: "sql", expression: "  " }), /^rules\[0\]\.expression/);
    assertProblem(rule({ strategy: "sql", expression: "1", where: "" }), /^rules\[0\]\.where/);
    assertProblem(
      { source: "app", rules: [{ table: "a.b", strategy: "truncate", cascade: "yes" }] },
      /^rules\[0\]\.cascade: expected true or false/,
    );
  });

  it("rejects duplicate and contradictory rules", () => {
    assertProblem(
      {
        source: "app",
        rules: [
          { column: "public.users.email", strategy: "email" },
          { column: "users.email", strategy: "null" },
        ],
      },
      /^rules\[1\]: public\.users\.email already has a rule \(rules\[0\]\)/,
    );
    assertProblem(
      {
        source: "app",
        rules: [
          { table: "public.sessions", strategy: "truncate" },
          { column: "public.sessions.token", strategy: "null" },
        ],
      },
      /its table is also truncated/,
    );
  });

  it("validates the safety block", () => {
    assertProblem({ source: "app", safety: [] }, /^safety: expected an object/);
    assertProblem(
      { source: "app", safety: { mustAnonymise: ["email"] } },
      /^safety\.mustAnonymise\[0\]: expected "schema.table.column"/,
    );
    assertProblem({ source: "app", safety: { patterns: [""] } }, /^safety\.patterns\[0\]/);
    assertProblem({ source: "app", safety: { allow: "x" } }, /^safety\.allow: expected an array/);
    assertProblem(
      {
        source: "app",
        safety: { mustAnonymise: ["public.users.dob"], allow: ["users.dob"] },
      },
      /also listed in safety\.mustAnonymise/,
    );
  });

  it("reports every problem at once", () => {
    const found = problems({ prefix: "X", ttl: "never", rules: [{ strategy: "nope" }] });
    assert.ok(found.length >= 4, found.join("\n"));
  });
});

describe("loadConfig", () => {
  it("accepts the example config shipped in the repository", () => {
    const config = loadConfig(join(import.meta.dirname, "../../pgbranch.config.example.json"));
    assert.equal(config.source, "app_production");
    assert.equal(config.rules.length, 12);
    assert.deepEqual(
      [...new Set(config.rules.map((r) => r.strategy))].sort(),
      ["constant", "email", "hash", "mask", "name", "null", "phone", "shuffle", "sql", "truncate"],
      "the example shows every strategy",
    );
  });

  it("reads a file, and explains missing files and bad JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "pgbranch-config-"));
    try {
      const good = join(dir, "good.json");
      writeFileSync(good, JSON.stringify({ source: "app" }));
      assert.equal(loadConfig(good).source, "app");

      assert.throws(() => loadConfig(join(dir, "missing.json")), /Config file not found/);

      const bad = join(dir, "bad.json");
      writeFileSync(bad, "{ source: ");
      assert.throws(() => loadConfig(bad), /is not valid JSON/);

      const invalid = join(dir, "invalid.json");
      writeFileSync(invalid, JSON.stringify({ source: "app", prefix: "!" }));
      assert.throws(() => loadConfig(invalid), (err: Error) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /invalid\.json:\n {2}- prefix:/);
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readSecrets / requireSalt", () => {
  const config = validateConfig({
    source: "app",
    rules: [{ column: "public.users.email", strategy: "email" }],
  });

  it("reads the admin URL from the configured variable", () => {
    const secrets = readSecrets(config, { PGBRANCH_ADMIN_URL: "postgres://u:p@localhost/postgres" });
    assert.equal(secrets.adminUrl, "postgres://u:p@localhost/postgres");
    assert.equal(secrets.salt, undefined);
  });

  it("explains a missing or malformed admin URL without echoing it", () => {
    assert.throws(() => readSecrets(config, {}), /Environment variable PGBRANCH_ADMIN_URL is not set/);
    assert.throws(
      () => readSecrets(config, { PGBRANCH_ADMIN_URL: "mysql://u:hunter2@h/db" }),
      (err: Error) => {
        assert.ok(err instanceof PgBranchError);
        assert.match(err.message, /must be a postgres:\/\/ or postgresql:\/\/ URL/);
        assert.ok(!err.message.includes("hunter2"));
        return true;
      },
    );
    assert.throws(
      () => readSecrets(config, { PGBRANCH_ADMIN_URL: "hunter2 not a url" }),
      (err: Error) => !err.message.includes("hunter2") && /not a valid URL/.test(err.message),
    );
  });

  it("requires branchUrlEnv to be set when configured", () => {
    const c = validateConfig({ source: "app", branchUrlEnv: "BRANCH_BASE" });
    const env = { PGBRANCH_ADMIN_URL: "postgres://u:p@localhost/postgres" };
    assert.throws(() => readSecrets(c, env), /BRANCH_BASE \(branchUrlEnv\) is not set/);
    assert.equal(
      readSecrets(c, { ...env, BRANCH_BASE: "postgres://app:pw@pooler/x" }).branchBaseUrl,
      "postgres://app:pw@pooler/x",
    );
  });

  it("demands a salt of reasonable length for salted strategies", () => {
    assert.equal(needsSalt(config), true);
    assert.equal(needsSalt(validateConfig({ source: "app" })), false);
    const admin = { PGBRANCH_ADMIN_URL: "postgres://u:p@localhost/postgres" };
    assert.throws(
      () => requireSalt(config, readSecrets(config, admin)),
      /PGBRANCH_SALT is not set\. The email strategy needs a secret salt/,
    );
    assert.throws(
      () => requireSalt(config, readSecrets(config, { ...admin, PGBRANCH_SALT: "short" })),
      /too short/,
    );
    assert.equal(
      requireSalt(config, readSecrets(config, { ...admin, PGBRANCH_SALT: "0123456789abcdef" })),
      "0123456789abcdef",
    );
  });
});
