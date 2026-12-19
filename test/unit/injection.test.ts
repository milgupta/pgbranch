import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileRule } from "../../src/anonymise.ts";
import { STRATEGIES, validateConfig } from "../../src/config.ts";
import { branchDatabaseName, quoteIdent } from "../../src/identifiers.ts";

/**
 * Remove every double-quoted identifier and single-quoted string literal
 * from a statement, the way the Postgres lexer would delimit them. Whatever
 * is left is the SQL that pgbranch itself wrote; hostile input must never
 * show up there.
 */
function stripQuoted(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === '"' || ch === "'") {
      i++;
      for (;;) {
        if (i >= sql.length) throw new Error(`unterminated ${ch} in: ${sql}`);
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += ch === '"' ? "<ident>" : "<str>";
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

const HOSTILE_NAMES = [
  'users"; DROP TABLE canary; --',
  "users'; DROP TABLE canary; --",
  'x" = NULL; DROP DATABASE postgres; SELECT "',
  'a"b""c',
  '"',
  '""',
  "semi;colon",
  "dash--dash",
  "/* comment */",
  "back\\slash",
  "new\nline",
  "$1",
  "$$ dollar $$",
  "pg_catalog.pg_class",
  "Robert'); DROP TABLE students;--",
];

const COLUMN_STRATEGIES = STRATEGIES.filter((s) => s !== "truncate");

function extras(strategy: string): object {
  if (strategy === "constant") return { value: "v" };
  if (strategy === "sql") return { expression: "NULL" };
  return {};
}

/** A config-file column reference for arbitrary names: quote each part. */
function ref(...parts: string[]): string {
  return parts.map((p) => `"${p.replaceAll('"', '""')}"`).join(".");
}

describe("injection: hostile identifiers cannot escape their quotes", () => {
  for (const hostile of HOSTILE_NAMES) {
    it(`table/column/schema named ${JSON.stringify(hostile)}`, () => {
      for (const strategy of COLUMN_STRATEGIES) {
        for (const position of ["schema", "table", "column"] as const) {
          const parts = { schema: "public", table: "users", column: "email", [position]: hostile };
          const config = validateConfig({
            source: "app",
            rules: [
              { column: ref(parts.schema, parts.table, parts.column), strategy, ...extras(strategy) },
            ],
          });
          const st = compileRule(config.rules[0]!);
          const skeleton = stripQuoted(st.sql);

          // What is left once quoted names are removed is identical to what
          // a harmless name produces: the hostile text contributed no SQL.
          const benign = compileRule(
            validateConfig({
              source: "app",
              rules: [{ column: "public.users.email", strategy, ...extras(strategy) }],
            }).rules[0]!,
          );
          assert.equal(skeleton, stripQuoted(benign.sql), `${strategy}/${position}`);
          assert.ok(st.sql.includes(quoteIdent(hostile)), `${strategy}/${position}: quoted form present`);
          assert.ok(!/;|--|\/\*|DROP/i.test(skeleton), `${strategy}/${position}: ${skeleton}`);
        }
      }

      const truncate = compileRule(
        validateConfig({
          source: "app",
          rules: [{ table: ref(hostile, hostile), strategy: "truncate", cascade: true }],
        }).rules[0]!,
      );
      assert.equal(stripQuoted(truncate.sql), "TRUNCATE TABLE <ident>.<ident> CASCADE");
    });
  }

  it("unquoted hostile references are taken literally as (odd) names, not as SQL", () => {
    const config = validateConfig({
      source: "app",
      rules: [{ column: "public.users; DROP TABLE canary; --.email", strategy: "null" }],
    });
    const st = compileRule(config.rules[0]!);
    assert.equal(
      st.sql,
      'UPDATE "public"."users; DROP TABLE canary; --" SET "email" = NULL WHERE "email" IS NOT NULL',
    );
    assert.equal(stripQuoted(st.sql), "UPDATE <ident>.<ident> SET <ident> = NULL WHERE <ident> IS NOT NULL");
  });
});

describe("injection: values never reach the SQL text", () => {
  const payload = "'); DROP TABLE canary; --";

  it("constant values are bind parameters", () => {
    const st = compileRule(
      validateConfig({
        source: "app",
        rules: [{ column: "public.users.email", strategy: "constant", value: payload }],
      }).rules[0]!,
    );
    assert.ok(!st.sql.includes("DROP"));
    assert.deepEqual(st.params, [payload]);
  });

  it("the mask character is a bind parameter", () => {
    const st = compileRule(
      validateConfig({
        source: "app",
        rules: [{ column: "public.users.email", strategy: "mask", char: "'" }],
      }).rules[0]!,
    );
    assert.equal(stripQuoted(st.sql).includes("<str>"), false, "no string literal at all in mask SQL");
    assert.deepEqual(st.params, ["'"]);
  });

  it("hostile email domains, hash options and mask lengths are rejected by validation", () => {
    const bad = [
      { strategy: "email", domain: "example.com' || (SELECT 1) || '" },
      { strategy: "email", domain: "a.b; DROP TABLE x" },
      { strategy: "hash", algorithm: "sha256'); DROP TABLE x; --" },
      { strategy: "hash", length: "16); DROP TABLE x; --" },
      { strategy: "mask", keepLast: "4) || (SELECT secret FROM t" },
      { strategy: "name", kind: "full' || version() || '" },
    ];
    for (const rule of bad) {
      assert.throws(
        () => validateConfig({ source: "app", rules: [{ column: "public.users.email", ...rule }] }),
        /Invalid pgbranch\.config\.json/,
        JSON.stringify(rule),
      );
    }
  });

  it("the salt is never part of a compiled statement", () => {
    for (const strategy of ["hash", "email", "name", "phone"]) {
      const st = compileRule(
        validateConfig({ source: "app", rules: [{ column: "public.users.email", strategy }] })
          .rules[0]!,
      );
      assert.equal(st.usesSalt, true);
      assert.ok(st.sql.includes("$1::text"));
      assert.ok(!st.params.some((p) => p.includes("salt")));
    }
  });
});

describe("injection: database names", () => {
  it("branch names are reduced to [a-z0-9_] before they reach SQL", () => {
    for (const hostile of HOSTILE_NAMES.filter((n) => /[a-z0-9]/i.test(n))) {
      const db = branchDatabaseName("pgb_", hostile);
      assert.match(db, /^pgb_[a-z0-9_]+$/, hostile);
      assert.ok(Buffer.byteLength(db) <= 63);
    }
  });

  it("hostile source/template names stay inside one quoted identifier", () => {
    const hostile = 'app"; DROP DATABASE postgres; --';
    const config = validateConfig({ source: hostile, template: `${hostile}_tpl` });
    const sql = `CREATE DATABASE ${quoteIdent(config.template)} TEMPLATE ${quoteIdent(config.source)}`;
    assert.equal(stripQuoted(sql), "CREATE DATABASE <ident> TEMPLATE <ident>");
  });
});
