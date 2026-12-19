import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileRule,
  compileRules,
  FIRST_NAMES,
  LAST_NAMES,
  statementValues,
} from "../../src/anonymise.ts";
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

describe("compileRule: hash, email, mask", () => {
  const SHA = `encode(sha256(convert_to($1::text || "email"::text, 'UTF8')), 'hex')`;

  it("hash uses salted SHA-256 by default, with the salt as $1", () => {
    const st = compile({ column: "public.users.email", strategy: "hash" });
    assert.equal(st.sql, `UPDATE "public"."users" SET "email" = ${SHA} WHERE "email" IS NOT NULL`);
    assert.equal(st.usesSalt, true);
    assert.deepEqual(st.params, [], "the salt must not be stored in the compiled statement");
  });

  it("hash supports md5 and truncation", () => {
    assert.equal(
      compile({ column: "public.users.email", strategy: "hash", algorithm: "md5" }).sql,
      `UPDATE "public"."users" SET "email" = md5($1::text || "email"::text) WHERE "email" IS NOT NULL`,
    );
    assert.equal(
      compile({ column: "public.users.email", strategy: "hash", length: 12 }).sql,
      `UPDATE "public"."users" SET "email" = left(${SHA}, 12) WHERE "email" IS NOT NULL`,
    );
  });

  it("email builds a deterministic address at the configured domain", () => {
    const st = compile({ column: "public.users.email", strategy: "email" });
    assert.equal(
      st.sql,
      `UPDATE "public"."users" SET "email" = 'user_' || left(${SHA}, 16) || '@' || $2::text WHERE "email" IS NOT NULL`,
    );
    assert.deepEqual(st.params, ["example.com"]);
    assert.equal(st.usesSalt, true);
    assert.deepEqual(
      compile({ column: "public.users.email", strategy: "email", domain: "test.invalid" }).params,
      ["test.invalid"],
    );
  });

  it("mask keeps the last N characters and takes the mask character as a parameter", () => {
    const st = compile({ column: "public.cards.number", strategy: "mask", keepLast: 4, char: "'" });
    assert.equal(
      st.sql,
      'UPDATE "public"."cards" SET "number" = repeat($1::text, greatest(char_length("number"::text) - 4, 0)) ' +
        '|| right("number"::text, 4) WHERE "number" IS NOT NULL',
    );
    assert.deepEqual(st.params, ["'"]);
    assert.equal(st.usesSalt, false);
  });

  it("statementValues puts the salt first and refuses to run salted statements without one", () => {
    const st = compile({ column: "public.users.email", strategy: "email" });
    assert.deepEqual(statementValues(st, "s3cret-salt-value!"), ["s3cret-salt-value!", "example.com"]);
    assert.throws(() => statementValues(st, undefined), /needs a salt/);
  });
});

describe("compileRule: name, phone, shuffle", () => {
  const H = `sha256(convert_to($1::text || "full_name"::text, 'UTF8'))`;

  it("name picks from fixed lists using bytes of the salted digest", () => {
    const st = compile({ column: "public.users.full_name", strategy: "name" });
    assert.equal(st.usesSalt, true);
    assert.deepEqual(st.params, []);
    assert.ok(st.sql.startsWith('UPDATE "public"."users" SET "full_name" = (ARRAY[\'Alex\', '));
    assert.ok(
      st.sql.includes(`]::text[])[1 + (get_byte(${H}, 0) * 256 + get_byte(${H}, 1)) % ${FIRST_NAMES.length}] || ' ' || (ARRAY['Ashdown', `),
    );
    assert.ok(
      st.sql.endsWith(
        `]::text[])[1 + (get_byte(${H}, 2) * 256 + get_byte(${H}, 3)) % ${LAST_NAMES.length}] WHERE "full_name" IS NOT NULL`,
      ),
    );
  });

  it("name can produce only a first or only a last name", () => {
    const first = compile({ column: "public.users.full_name", strategy: "name", kind: "first" }).sql;
    const last = compile({ column: "public.users.full_name", strategy: "name", kind: "last" }).sql;
    assert.ok(first.includes("'Alex'") && !first.includes("'Ashdown'"));
    assert.ok(last.includes("'Ashdown'") && !last.includes("'Alex'"));
  });

  it("the built-in name lists are plain, distinct words", () => {
    for (const list of [FIRST_NAMES, LAST_NAMES]) {
      assert.equal(new Set(list).size, list.length);
      for (const n of list) assert.match(n, /^[A-Z][a-z]+$/);
    }
  });

  it("phone derives seven digits in the 555 range from the digest", () => {
    const st = compile({ column: "public.users.phone", strategy: "phone" });
    assert.equal(
      st.sql,
      `UPDATE "public"."users" SET "phone" = '+1555' || lpad(((('x' || left(encode(sha256(convert_to($1::text || "phone"::text, 'UTF8')), 'hex'), 7))::bit(28)::int) % 10000000)::text, 7, '0') WHERE "phone" IS NOT NULL`,
    );
    assert.equal(st.usesSalt, true);
  });

  it("shuffle redistributes existing values in one statement", () => {
    const st = compile({ column: "public.users.city", strategy: "shuffle" });
    assert.equal(
      st.sql,
      'WITH pgbranch_rows AS (SELECT tableoid AS tid, ctid AS rid, row_number() OVER () AS rn FROM "public"."users"), ' +
        'pgbranch_values AS (SELECT "city" AS val, row_number() OVER (ORDER BY random()) AS rn FROM "public"."users") ' +
        'UPDATE "public"."users" AS pgbranch_target SET "city" = pgbranch_values.val ' +
        "FROM pgbranch_rows JOIN pgbranch_values USING (rn) " +
        "WHERE pgbranch_target.tableoid = pgbranch_rows.tid AND pgbranch_target.ctid = pgbranch_rows.rid",
    );
    assert.equal(st.usesSalt, false);
    assert.deepEqual(st.params, []);
  });
});
