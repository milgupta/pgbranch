import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { validateConfig } from "../../src/config.ts";
import { NotOwnedError, PgBranchError } from "../../src/errors.ts";
import { checkOwnership } from "../../src/guard.ts";
import {
  type DatabaseInfo,
  type Marker,
  decodeMarker,
  encodeMarker,
  MARKER_PREFIX,
} from "../../src/metadata.ts";

const config = validateConfig({ source: "app", template: "app_tpl", prefix: "pgb_" });

function marker(overrides: Partial<Marker> = {}): Marker {
  return {
    v: 1,
    kind: "branch",
    prefix: "pgb_",
    label: "pr-1",
    from: "app_tpl",
    createdAt: "2026-01-02T03:04:05.000Z",
    ...overrides,
  };
}

function db(name: string, m: Marker | null, overrides: Partial<DatabaseInfo> = {}): DatabaseInfo {
  return { name, oid: "16400", isTemplate: false, allowConnections: true, marker: m, ...overrides };
}

describe("marker encoding", () => {
  it("round-trips", () => {
    const m = marker();
    assert.ok(encodeMarker(m).startsWith(MARKER_PREFIX));
    assert.deepEqual(decodeMarker(encodeMarker(m)), m);
  });

  it("rejects anything that is not a well-formed marker", () => {
    const bad: (string | null | undefined)[] = [
      null,
      undefined,
      "",
      "my production database",
      "pgbranch",
      "pgbranch:",
      "pgbranch:not json",
      "pgbranch:[]",
      "pgbranch:null",
      'pgbranch:{"v":2,"kind":"branch","prefix":"pgb_","from":"t","createdAt":"2026-01-01T00:00:00Z"}',
      'pgbranch:{"v":1,"kind":"database","prefix":"pgb_","from":"t","createdAt":"2026-01-01T00:00:00Z"}',
      'pgbranch:{"v":1,"kind":"branch","from":"t","createdAt":"2026-01-01T00:00:00Z"}',
      'pgbranch:{"v":1,"kind":"branch","prefix":"pgb_","from":"t","createdAt":"yesterday"}',
      ' pgbranch:{"v":1,"kind":"branch","prefix":"pgb_","from":"t","createdAt":"2026-01-01T00:00:00Z"}',
    ];
    for (const comment of bad) assert.equal(decodeMarker(comment), null, String(comment));
  });
});

describe("checkOwnership", () => {
  const refuses = (fn: () => unknown, pattern: RegExp) =>
    assert.throws(fn, (err: Error) => {
      assert.ok(err instanceof NotOwnedError, `expected NotOwnedError, got ${err}`);
      assert.match(err.message, pattern);
      return true;
    });

  it("accepts a branch that carries a matching marker", () => {
    const info = db("pgb_pr_1", marker());
    assert.equal(checkOwnership(config, "pgb_pr_1", info, "branch", "drop"), info);
  });

  it("refuses system databases even if they somehow carry a marker", () => {
    for (const name of ["postgres", "template0", "template1"]) {
      for (const kind of ["branch", "template", "build"] as const) {
        refuses(
          () => checkOwnership(config, name, db(name, marker({ kind })), kind, "drop"),
          /Refusing to drop database ".*": it is a Postgres system database/,
        );
      }
    }
  });

  it("refuses the source database for every kind of operation", () => {
    for (const kind of ["branch", "template", "build"] as const) {
      refuses(
        () => checkOwnership(config, "app", db("app", marker({ kind })), kind, "drop"),
        /it is the configured source database/,
      );
    }
  });

  it("refuses the template when a branch is expected", () => {
    refuses(
      () => checkOwnership(config, "app_tpl", db("app_tpl", marker({ kind: "template" })), "branch", "drop"),
      /it is the configured template database/,
    );
  });

  it("refuses names outside the branch prefix", () => {
    refuses(
      () => checkOwnership(config, "other_db", db("other_db", marker()), "branch", "drop"),
      /does not start with the branch prefix "pgb_"/,
    );
  });

  it("refuses a database with the right prefix but no marker", () => {
    refuses(
      () => checkOwnership(config, "pgb_legacy", db("pgb_legacy", null), "branch", "drop"),
      /was not created by pgbranch/,
    );
    refuses(
      () => checkOwnership(config, "app_tpl", db("app_tpl", null), "template", "replace"),
      /Refusing to replace database "app_tpl": it was not created by pgbranch/,
    );
  });

  it("refuses a marker of the wrong kind or from another prefix", () => {
    refuses(
      () => checkOwnership(config, "pgb_x", db("pgb_x", marker({ kind: "template" })), "branch", "drop"),
      /created it as a template database, not a branch database/,
    );
    refuses(
      () => checkOwnership(config, "pgb_x", db("pgb_x", marker({ prefix: "pgb_x" })), "branch", "drop"),
      /created by a pgbranch setup with prefix "pgb_x", not "pgb_"/,
    );
  });

  it("refuses a branch-marked database that is flagged as a template", () => {
    refuses(
      () => checkOwnership(config, "pgb_x", db("pgb_x", marker(), { isTemplate: true }), "branch", "drop"),
      /flagged as a template database/,
    );
  });

  it("reports a missing database as not found, not as foreign", () => {
    assert.throws(
      () => checkOwnership(config, "pgb_gone", null, "branch", "drop"),
      (err: Error) =>
        err instanceof PgBranchError &&
        !(err instanceof NotOwnedError) &&
        err.code === "PGBRANCH_NOT_FOUND",
    );
  });
});

describe("DROP DATABASE is only issued by the guard", () => {
  it("no other source file contains DROP DATABASE", () => {
    const src = join(import.meta.dirname, "../../src");
    const offenders = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && f !== "guard.ts")
      .filter((f) => /DROP\s+DATABASE/i.test(stripComments(readFileSync(join(src, f), "utf8"))));
    assert.deepEqual(offenders, []);
    assert.match(readFileSync(join(src, "guard.ts"), "utf8"), /DROP DATABASE/);
  });
});

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}
