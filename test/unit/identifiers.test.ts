import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  branchDatabaseName,
  derivedDatabaseName,
  formatColumnRef,
  parseColumnRef,
  parseTableRef,
  quoteIdent,
  quoteLiteral,
  sanitiseBranchName,
  splitDotted,
} from "../../src/identifiers.ts";
import { PgBranchError } from "../../src/errors.ts";

describe("quoteIdent", () => {
  it("always double-quotes", () => {
    assert.equal(quoteIdent("users"), '"users"');
    assert.equal(quoteIdent("Select"), '"Select"');
    assert.equal(quoteIdent("with space"), '"with space"');
  });

  it("doubles embedded double quotes so the identifier cannot be closed early", () => {
    assert.equal(quoteIdent('a"b'), '"a""b"');
    assert.equal(quoteIdent('x"; DROP DATABASE postgres; --'), '"x""; DROP DATABASE postgres; --"');
    assert.equal(quoteIdent('"'), '""""');
  });

  it("rejects empty names, NUL bytes and names Postgres would truncate", () => {
    assert.throws(() => quoteIdent(""), PgBranchError);
    assert.throws(() => quoteIdent("a\0b"), /NUL/);
    assert.equal(quoteIdent("a".repeat(63)), `"${"a".repeat(63)}"`);
    assert.throws(() => quoteIdent("a".repeat(64)), /longer than 63 bytes/);
    // 32 two-byte characters = 64 bytes
    assert.throws(() => quoteIdent("é".repeat(32)), /longer than 63 bytes/);
  });
});

describe("quoteLiteral", () => {
  it("doubles single quotes", () => {
    assert.equal(quoteLiteral("it's"), "'it''s'");
    assert.equal(quoteLiteral("'; DROP TABLE users; --"), "'''; DROP TABLE users; --'");
  });

  it("uses an escape-string literal when backslashes are present", () => {
    assert.equal(quoteLiteral("a\\b"), " E'a\\\\b'");
    assert.equal(quoteLiteral("\\'"), " E'\\\\'''");
  });

  it("rejects NUL bytes", () => {
    assert.throws(() => quoteLiteral("a\0"), /NUL/);
  });
});

describe("splitDotted / parseColumnRef / parseTableRef", () => {
  it("parses three-part column references", () => {
    assert.deepEqual(parseColumnRef("public.users.email"), {
      schema: "public",
      table: "users",
      column: "email",
    });
  });

  it("defaults the schema to public", () => {
    assert.deepEqual(parseColumnRef("users.email"), {
      schema: "public",
      table: "users",
      column: "email",
    });
    assert.deepEqual(parseTableRef("sessions"), { schema: "public", table: "sessions" });
    assert.deepEqual(parseTableRef("audit.events"), { schema: "audit", table: "events" });
  });

  it("supports quoted parts containing dots and quotes", () => {
    assert.deepEqual(splitDotted('app."odd.table"."say ""hi"""'), ["app", "odd.table", 'say "hi"']);
  });

  it("keeps bare parts exactly as written (no case folding, no trimming)", () => {
    assert.deepEqual(splitDotted("App.User Accounts.E-Mail"), ["App", "User Accounts", "E-Mail"]);
  });

  it("treats SQL metacharacters in bare parts as part of the name", () => {
    assert.deepEqual(parseColumnRef("public.users; DROP TABLE x; --.email"), {
      schema: "public",
      table: "users; DROP TABLE x; --",
      column: "email",
    });
  });

  it("rejects malformed references", () => {
    assert.throws(() => parseColumnRef("email"), /expected "schema.table.column"/);
    assert.throws(() => parseColumnRef("a.b.c.d"), /expected "schema.table.column"/);
    assert.throws(() => parseColumnRef("a..c"), /empty name part/);
    assert.throws(() => parseColumnRef("a.b."), /empty name part/);
    assert.throws(() => parseColumnRef(".a.b"), /empty name part/);
    assert.throws(() => parseColumnRef('a."b.c'), /unterminated/);
    assert.throws(() => parseColumnRef('a."b"x.c'), /after closing quote/);
    assert.throws(() => parseColumnRef('a.b"c.d'), /unexpected double quote/);
    assert.throws(() => parseTableRef("a.b.c"), /expected "schema.table"/);
    assert.throws(() => parseColumnRef(`public.${"t".repeat(64)}.c`), /longer than 63 bytes/);
  });

  it("formats references so they parse back to the same value", () => {
    for (const ref of [
      { schema: "public", table: "users", column: "email" },
      { schema: "My Schema", table: "odd.table", column: 'q"uote' },
    ]) {
      assert.deepEqual(parseColumnRef(formatColumnRef(ref)), ref);
    }
    assert.equal(
      formatColumnRef({ schema: "public", table: "users", column: "email" }),
      "public.users.email",
    );
  });
});

describe("sanitiseBranchName", () => {
  it("lower-cases and replaces runs of other characters with one underscore", () => {
    assert.equal(sanitiseBranchName("pr-123"), "pr_123");
    assert.equal(sanitiseBranchName("Feature/Login--Page!"), "feature_login_page");
    assert.equal(sanitiseBranchName("__x__"), "x");
    assert.equal(sanitiseBranchName("café-1"), "cafe_1");
  });

  it("neutralises injection attempts", () => {
    assert.equal(sanitiseBranchName('x"; DROP DATABASE postgres; --'), "x_drop_database_postgres");
  });

  it("rejects names with nothing usable in them", () => {
    assert.throws(() => sanitiseBranchName(""), PgBranchError);
    assert.throws(() => sanitiseBranchName("---"), /no usable characters/);
    assert.throws(() => sanitiseBranchName("日本"), /no usable characters/);
  });
});

describe("branchDatabaseName", () => {
  it("prepends the prefix", () => {
    assert.equal(branchDatabaseName("pgb_", "pr-123"), "pgb_pr_123");
  });

  it("keeps names of exactly 63 bytes untouched", () => {
    const name = "a".repeat(59);
    assert.equal(branchDatabaseName("pgb_", name), "pgb_" + name);
  });

  it("truncates longer names to 63 bytes with a hash suffix", () => {
    const a = branchDatabaseName("pgb_", "a".repeat(100) + "-one");
    const b = branchDatabaseName("pgb_", "a".repeat(100) + "-two");
    assert.equal(Buffer.byteLength(a), 63);
    assert.equal(Buffer.byteLength(b), 63);
    assert.match(a, /^pgb_a+_[0-9a-f]{8}$/);
    assert.notEqual(a, b, "names that differ only after the cut must not collide");
  });

  it("is deterministic", () => {
    const long = "feature/" + "x".repeat(80);
    assert.equal(branchDatabaseName("pgb_", long), branchDatabaseName("pgb_", long));
  });
});

describe("derivedDatabaseName", () => {
  it("appends the suffix when there is room", () => {
    assert.equal(derivedDatabaseName("app_tpl", "_pgbranch_new"), "app_tpl_pgbranch_new");
  });

  it("stays within 63 bytes and distinct per base when the base is long", () => {
    const a = derivedDatabaseName("a".repeat(62) + "1", "_pgbranch_new");
    const b = derivedDatabaseName("a".repeat(62) + "2", "_pgbranch_new");
    assert.equal(Buffer.byteLength(a), 63);
    assert.match(a, /^a+_[0-9a-f]{8}_pgbranch_new$/);
    assert.notEqual(a, b);
  });

  it("never splits a multi-byte character", () => {
    const name = derivedDatabaseName("é".repeat(31), "_pgbranch_old");
    assert.ok(Buffer.byteLength(name) <= 63);
    assert.equal(Buffer.from(name, "utf8").toString("utf8"), name);
    assert.ok(!name.includes("\uFFFD"));
  });
});
