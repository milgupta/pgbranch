import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const workflow = readFileSync(
  join(import.meta.dirname, "../../examples/workflows/pgbranch.yml"),
  "utf8",
);
/** The workflow without YAML comments. */
const active = workflow
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

describe("examples/workflows/pgbranch.yml", () => {
  it("handles the four pull request events and a schedule", () => {
    assert.match(active, /types: \[opened, synchronize, reopened, closed\]/);
    assert.match(active, /schedule:\n\s+- cron:/);
    assert.match(active, /pgbranch\.js create "pr-\$PR_NUMBER" --reset --output github/);
    assert.match(active, /pgbranch\.js delete "pr-\$PR_NUMBER" --if-exists/);
    assert.match(active, /pgbranch\.js prune --older-than 7d/);
  });

  it("never prints the connection string", () => {
    assert.ok(!active.includes("--show-password"));
    // The URL output is only ever bound to an environment variable...
    const uses = active.split("\n").filter((l) => l.includes("steps.db.outputs.url"));
    assert.deepEqual(uses.map((l) => l.trim()), ["DATABASE_URL: ${{ steps.db.outputs.url }}"]);
    // ...and no step echoes that variable, the admin URL or a secret.
    for (const line of active.split("\n")) {
      if (/\becho\b|\bprintf\b|\bcat\b/.test(line)) {
        assert.ok(!/DATABASE_URL|PGBRANCH_ADMIN_URL|secrets\./.test(line), line);
      }
    }
    // Secrets reach commands through env, not through interpolation into the script.
    for (const line of active.split("\n")) {
      if (/^\s*run:/.test(line)) assert.ok(!line.includes("${{"), line);
    }
  });

  it("does not comment on the pull request or ask for write permissions", () => {
    assert.match(active, /permissions:\n\s+contents: read\n/);
    assert.ok(!/pull-requests:\s*write|issues:\s*write/.test(active));
    assert.ok(!/createComment|gh pr comment/.test(active));
    assert.ok(!active.includes("pull_request_target"));
  });

  it("skips pull requests from forks, which have no access to the secrets", () => {
    const guards = active.match(/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/g);
    assert.equal(guards?.length, 2);
  });
});
