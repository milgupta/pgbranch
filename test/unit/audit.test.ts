import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type ColumnInfo,
  auditBlocksSnapshot,
  auditColumns,
  describeBlockers,
  formatAuditReport,
  globToRegExp,
  matchesPattern,
} from "../../src/audit.ts";
import { validateConfig } from "../../src/config.ts";
import { formatColumnRef } from "../../src/identifiers.ts";

function col(path: string, type = "text"): ColumnInfo {
  const [schema, table, column] = path.split(".") as [string, string, string];
  return { schema, table, column, type };
}

const COLUMNS: ColumnInfo[] = [
  col("public.users.id", "integer"),
  col("public.users.email"),
  col("public.users.email_verified", "boolean"),
  col("public.users.password_hash"),
  col("public.users.full_name"),
  col("public.users.date_of_birth", "date"),
  col("public.sessions.id", "integer"),
  col("public.sessions.token"),
  col("public.api_keys.secret_key"),
  col("billing.customers.Contact_EMail"),
];

const names = (entries: { column: ColumnInfo }[]) => entries.map((e) => formatColumnRef(e.column));

describe("globToRegExp / matchesPattern", () => {
  it("treats * as a wildcard and everything else literally", () => {
    assert.ok(globToRegExp("*email*").test("contact_email_2"));
    assert.ok(globToRegExp("email").test("EMAIL"));
    assert.ok(!globToRegExp("email").test("email_verified"));
    assert.ok(!globToRegExp("a.c").test("abc"), "dot is literal");
    assert.ok(globToRegExp("a+b(c)").test("a+b(c)"), "regex metacharacters are literal");
    assert.ok(!globToRegExp("(a|b)*").test("b"));
  });

  it("matches the column name, table.column or schema.table.column", () => {
    const c = { schema: "public", table: "users", column: "email_verified" };
    assert.ok(matchesPattern("*email*", c));
    assert.ok(matchesPattern("email_verified", c));
    assert.ok(matchesPattern("users.email_verified", c));
    assert.ok(matchesPattern("public.users.email_verified", c));
    assert.ok(matchesPattern("public.*.email_verified", c));
    assert.ok(!matchesPattern("billing.users.email_verified", c));
    assert.ok(!matchesPattern("email", c));
  });
});

describe("auditColumns", () => {
  it("flags suspicious columns that have no rule", () => {
    const report = auditColumns(COLUMNS, validateConfig({ source: "app" }));
    assert.deepEqual(names(report.uncovered), [
      "public.users.email",
      "public.users.email_verified",
      "public.users.password_hash",
      "public.sessions.token",
      "public.api_keys.secret_key",
      "billing.customers.Contact_EMail",
    ]);
    assert.equal(report.uncovered[0]!.reason, "matches *email*");
    assert.deepEqual(report.covered, []);
    assert.deepEqual(report.ignored, []);
    assert.equal(report.otherCount, 4);
    assert.equal(report.totalColumns, 10);
    assert.equal(auditBlocksSnapshot(report), true);
  });

  it("counts rules, truncated tables and the allowlist", () => {
    const report = auditColumns(
      COLUMNS,
      validateConfig({
        source: "app",
        rules: [
          { column: "public.users.email", strategy: "email" },
          { column: "public.users.password_hash", strategy: "constant", value: "x" },
          { column: "public.users.full_name", strategy: "name" },
          { column: "public.api_keys.secret_key", strategy: "hash" },
          { column: 'billing.customers."Contact_EMail"', strategy: "email" },
          { table: "public.sessions", strategy: "truncate" },
        ],
        safety: { allow: ["public.users.email_verified"] },
      }),
    );
    assert.deepEqual(names(report.uncovered), []);
    assert.deepEqual(names(report.ignored), ["public.users.email_verified"]);
    assert.equal(report.ignored[0]!.reason, "matches *email*, allowed by public.users.email_verified");
    assert.deepEqual(
      report.covered.map((e) => `${formatColumnRef(e.column)}: ${e.reason}`),
      [
        "public.users.email: rule: email",
        "public.users.password_hash: rule: constant",
        "public.users.full_name: rule: name",
        "public.sessions.id: table truncated",
        "public.sessions.token: table truncated",
        "public.api_keys.secret_key: rule: hash",
        "billing.customers.Contact_EMail: rule: email",
      ],
    );
    assert.equal(report.otherCount, 2);
    assert.equal(auditBlocksSnapshot(report), false);
  });

  it("mustAnonymise columns need a rule regardless of their name", () => {
    const config = (rules: object[]) =>
      validateConfig({
        source: "app",
        rules,
        safety: { patterns: [], mustAnonymise: ["public.users.date_of_birth"] },
      });
    const without = auditColumns(COLUMNS, config([]));
    assert.deepEqual(names(without.uncovered), ["public.users.date_of_birth"]);
    assert.equal(without.uncovered[0]!.reason, "listed in safety.mustAnonymise");

    const withRule = auditColumns(COLUMNS, config([{ column: "public.users.date_of_birth", strategy: "null" }]));
    assert.deepEqual(names(withRule.uncovered), []);
  });

  it("an allowlist pattern cannot hide a mustAnonymise column", () => {
    const report = auditColumns(
      COLUMNS,
      validateConfig({
        source: "app",
        safety: { patterns: ["*email*"], mustAnonymise: ["public.users.email"], allow: ["*email*"] },
      }),
    );
    assert.deepEqual(names(report.uncovered), ["public.users.email"]);
    assert.deepEqual(names(report.ignored), [
      "public.users.email_verified",
      "billing.customers.Contact_EMail",
    ]);
  });

  it("reports rules and mustAnonymise entries that point at nothing", () => {
    const report = auditColumns(
      COLUMNS,
      validateConfig({
        source: "app",
        rules: [
          { column: "public.users.emial", strategy: "email" },
          { table: "public.sesions", strategy: "truncate" },
        ],
        safety: { patterns: [], mustAnonymise: ["public.users.dob"] },
      }),
    );
    assert.deepEqual(report.missing, [
      'rule "email" targets public.users.emial, which does not exist in the source database',
      'rule "truncate" targets public.sesions, which does not exist in the source database',
      "safety.mustAnonymise lists public.users.dob, which does not exist in the source database",
    ]);
    assert.equal(auditBlocksSnapshot(report), true);
    assert.match(describeBlockers(report), /not in the source database/);
  });

  it("describes blockers and formats the full report", () => {
    const report = auditColumns(
      COLUMNS,
      validateConfig({
        source: "app",
        rules: [{ column: "public.users.email", strategy: "email" }],
        safety: { patterns: ["*email*", "*token*"], allow: ["email_verified"] },
      }),
    );
    const blockers = describeBlockers(report);
    assert.match(blockers, /^2 columns look sensitive but have no anonymisation rule:/);
    assert.match(blockers, /- public\.sessions\.token \(text\) — matches \*token\*/);
    assert.match(blockers, /safety\.allow/);

    const text = formatAuditReport(report);
    assert.match(text, /COVERED — rewritten by a rule \(1\)\n {2}public\.users\.email {2}text {2}\[rule: email\]/);
    assert.match(text, /UNCOVERED — look sensitive, no rule \(snapshot will refuse to run\) \(2\)/);
    assert.match(text, /IGNORED — look sensitive, allowlisted in safety\.allow \(1\)/);
    assert.match(text, /10 columns in total; 6 have no rule and match no sensitive pattern\./);
  });
});
