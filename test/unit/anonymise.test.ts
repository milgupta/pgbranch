import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileRule, compileRules, statementValues } from "../../src/anonymise.ts";
import { type Rule, validateConfig } from "../../src/config.ts";

/** Run rules through real config validation, as the CLI would. */
function rules(...raw: object[]): Rule[] {
  return validateConfig({ source: "app", rules: raw }).rules;
}

function compile(raw: object) {
  return compileRule(rules(raw)[0]!);
}

describe("compileRule: null, constant, truncate, sql", () => {
  it("null", () => {
    const st = compile({ column: "public.users.notes", strategy: "null" });
    assert.equal(st.sql, 'UPDATE "public"."users" SET "notes" = NULL WHERE "notes" IS NOT NULL');
    assert.deepEqual(st.params, []);
    assert.equal(st.usesSalt, false);
    assert.equal(st.description, "null public.users.notes");
    assert.deepEqual(st.table, { schema: "public", table: "users" });
  });

  it("constant passes the value as a bind parameter, never as SQL text", () => {
    const st = compile({
      column: "public.users.password_hash",
      strategy: "constant",
      value: "x'; DROP TABLE users; --",
    });
    assert.equal(
      st.sql,
      'UPDATE "public"."users" SET "password_hash" = $1 WHERE "password_hash" IS NOT NULL',
    );
    assert.deepEqual(st.params, ["x'; DROP TABLE users; --"]);
  });

  it("constant stringifies numbers and booleans", () => {
    assert.deepEqual(compile({ column: "a.b.c", strategy: "constant", value: 42 }).params, ["42"]);
    assert.deepEqual(compile({ column: "a.b.c", strategy: "constant", value: false }).params, [
      "false",
    ]);
  });

  it("truncate", () => {
    assert.equal(
      compile({ table: "public.sessions", strategy: "truncate" }).sql,
      'TRUNCATE TABLE "public"."sessions"',
    );
    assert.equal(
      compile({ table: "audit.events", strategy: "truncate", cascade: true, restartIdentity: true })
        .sql,
      'TRUNCATE TABLE "audit"."events" RESTART IDENTITY CASCADE',
    );
    assert.equal(
      compile({ table: "sessions", strategy: "truncate", cascade: true }).description,
      "truncate public.sessions (cascade)",
    );
  });

  it("sql wraps the expression and the optional WHERE in parentheses on their own lines", () => {
    assert.equal(
      compile({ column: "public.users.dob", strategy: "sql", expression: "date_trunc('year', dob)" })
        .sql,
      'UPDATE "public"."users" SET "dob" = (\ndate_trunc(\'year\', dob)\n)',
    );
    assert.equal(
      compile({
        column: "public.users.bio",
        strategy: "sql",
        expression: "'redacted' -- why",
        where: "bio IS NOT NULL",
      }).sql,
      'UPDATE "public"."users" SET "bio" = (\n\'redacted\' -- why\n) WHERE (\nbio IS NOT NULL\n)',
    );
  });

  it("compileRules keeps config order", () => {
    const sts = compileRules(
      rules(
        { table: "public.sessions", strategy: "truncate" },
        { column: "public.users.notes", strategy: "null" },
      ),
    );
    assert.deepEqual(
      sts.map((s) => s.description),
      ["truncate public.sessions", "null public.users.notes"],
    );
  });

  it("statementValues returns only the declared parameters for unsalted statements", () => {
    const st = compile({ column: "a.b.c", strategy: "constant", value: "v" });
    assert.deepEqual(statementValues(st, undefined), ["v"]);
    assert.deepEqual(statementValues(st, "ignored-salt-value"), ["v"]);
  });
});
