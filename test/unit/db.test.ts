import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateConfig } from "../../src/config.ts";
import {
  createContext,
  databaseOfUrl,
  maskUrl,
  passwordOfUrl,
  urlForDatabase,
  withAdmin,
  withClient,
} from "../../src/db.ts";

describe("connection URL helpers", () => {
  it("urlForDatabase swaps the database and keeps everything else", () => {
    assert.equal(
      urlForDatabase("postgres://admin:s3cret@db.internal:6543/postgres?sslmode=require", "pgb_pr_1"),
      "postgres://admin:s3cret@db.internal:6543/pgb_pr_1?sslmode=require",
    );
    assert.equal(urlForDatabase("postgresql://u@h", "x"), "postgresql://u@h/x");
  });

  it("urlForDatabase encodes awkward names the way node-postgres decodes them", () => {
    const name = 'odd name"; DROP/x%41 é';
    const url = urlForDatabase("postgres://u:p@h/postgres", name);
    assert.equal(url, "postgres://u:p@h/odd%20name%22;%20DROP/x%2541%20%C3%A9");
    assert.equal(databaseOfUrl(url), name);
    // the credentials and host are not disturbed by a hostile name
    assert.equal(new URL(url).hostname, "h");
    assert.equal(new URL(url).password, "p");
    assert.equal(new URL(url).search, "");
  });

  it("urlForDatabase refuses names that would end the URL path", () => {
    assert.throws(() => urlForDatabase("postgres://u:p@h/postgres", "a?sslmode=disable"), /cannot be put in a connection URL/);
    assert.throws(() => urlForDatabase("postgres://u:p@h/postgres", "a#b"), /cannot be put in a connection URL/);
  });

  it("databaseOfUrl defaults to postgres", () => {
    assert.equal(databaseOfUrl("postgres://u:p@h:5432"), "postgres");
    assert.equal(databaseOfUrl("postgres://u:p@h:5432/"), "postgres");
    assert.equal(databaseOfUrl("postgres://u:p@h:5432/app"), "app");
  });

  it("maskUrl hides only the password", () => {
    assert.equal(
      maskUrl("postgres://admin:s3cret@db.internal:5432/pgb_pr_1?sslmode=require"),
      "postgres://admin:****@db.internal:5432/pgb_pr_1?sslmode=require",
    );
    assert.equal(maskUrl("postgres://admin@h/db"), "postgres://admin@h/db");
  });

  it("passwordOfUrl decodes the password", () => {
    assert.equal(passwordOfUrl("postgres://u:p%40ss%2Fword@h/db"), "p@ss/word");
    assert.equal(passwordOfUrl("postgres://u@h/db"), undefined);
  });
});

describe("connections", () => {
  it("connection failures name the target but never the password", async () => {
    await assert.rejects(
      // port 1 is never a Postgres server
      withClient("postgres://admin:hunter2@127.0.0.1:1/somedb", async () => {}),
      (err: Error) => {
        assert.match(err.message, /^Cannot connect to database "somedb" on 127\.0\.0\.1:1: /);
        assert.ok(!err.message.includes("hunter2"));
        return true;
      },
    );
  });

  it("refuses an admin URL that points at the source or the template", async () => {
    const config = validateConfig({ source: "app", template: "app_tpl" });
    for (const [db, role] of [
      ["app", "source"],
      ["app_tpl", "template"],
    ] as const) {
      const ctx = createContext(config, { adminUrl: `postgres://u:p@127.0.0.1:1/${db}` });
      await assert.rejects(
        withAdmin(ctx, async () => {}),
        new RegExp(`PGBRANCH_ADMIN_URL points at "${db}", which is the ${role} database`),
      );
    }
  });
});
