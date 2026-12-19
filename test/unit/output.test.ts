import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BranchInfo } from "../../src/branches.ts";
import {
  type OutputIo,
  formatBytes,
  parseOutputFormat,
  renderBranch,
  renderBranchList,
  renderPruneResult,
} from "../../src/output.ts";

const branch = {
  database: "pgb_pr_123",
  url: "postgres://admin:s3cr3t-p%40ss@db.internal:5432/pgb_pr_123?sslmode=require",
  created: true,
  reset: false,
};
const MASKED = "postgres://admin:****@db.internal:5432/pgb_pr_123?sslmode=require";

function fakeIo(env: Record<string, string | undefined> = {}) {
  const files: Record<string, string> = {};
  const io: OutputIo = {
    env,
    appendFile: (path, text) => {
      files[path] = (files[path] ?? "") + text;
    },
  };
  return { io, files };
}

describe("renderBranch", () => {
  it("text prints the URL with the password masked by default", () => {
    assert.equal(renderBranch(branch, "text"), `${MASKED}\n`);
    assert.equal(renderBranch(branch, "text", { showPassword: true }), `${branch.url}\n`);
  });

  it("json", () => {
    assert.deepEqual(JSON.parse(renderBranch(branch, "json")), {
      database: "pgb_pr_123",
      url: MASKED,
      created: true,
      reset: false,
    });
    assert.equal(JSON.parse(renderBranch(branch, "json", { showPassword: true })).url, branch.url);
  });

  it("env produces single-quoted assignments that need no escaping", () => {
    assert.equal(
      renderBranch(branch, "env", { showPassword: true }),
      `PGBRANCH_DATABASE='pgb_pr_123'\nDATABASE_URL='${branch.url}'\n`,
    );
    assert.equal(renderBranch(branch, "env"), `PGBRANCH_DATABASE='pgb_pr_123'\nDATABASE_URL='${MASKED}'\n`);
    const tricky = { database: "d", url: "postgres://u:it's$HOME@h/d" };
    assert.equal(
      renderBranch(tricky, "env", { showPassword: true }),
      "PGBRANCH_DATABASE='d'\nDATABASE_URL='postgres://u:it%27s$HOME@h/d'\n",
    );
  });

  it("github writes outputs to $GITHUB_OUTPUT and prints only add-mask commands", () => {
    const { io, files } = fakeIo({ GITHUB_OUTPUT: "/tmp/gh-output" });
    const stdout = renderBranch(branch, "github", {}, io);

    assert.equal(
      files["/tmp/gh-output"],
      `database=pgb_pr_123\nurl=${branch.url}\ncreated=true\n`,
      "the real URL goes to the output file",
    );
    const lines = stdout.trimEnd().split("\n");
    assert.deepEqual(lines, [
      `::add-mask::${branch.url}`,
      "::add-mask::s3cr3t-p@ss",
      "::add-mask::s3cr3t-p%40ss",
    ]);
    // every line that mentions the secret is a mask command
    for (const line of lines) assert.ok(line.startsWith("::add-mask::"));
  });

  it("github masks just the URL when there is no password", () => {
    const { io } = fakeIo({ GITHUB_OUTPUT: "/tmp/o" });
    assert.equal(
      renderBranch({ database: "d", url: "postgres://u@h/d" }, "github", {}, io),
      "::add-mask::postgres://u@h/d\n",
    );
  });

  it("github fails clearly outside of Actions and writes nothing", () => {
    const { io, files } = fakeIo({});
    assert.throws(() => renderBranch(branch, "github", {}, io), /needs the GITHUB_OUTPUT environment variable/);
    assert.deepEqual(files, {});
  });

  it("github refuses values that could forge extra output lines", () => {
    const { io, files } = fakeIo({ GITHUB_OUTPUT: "/tmp/o" });
    assert.throws(
      () => renderBranch({ database: "d\nurl=evil", url: "postgres://u@h/d" }, "github", {}, io),
      /line break/,
    );
    assert.deepEqual(files, {});
  });
});

describe("parseOutputFormat", () => {
  it("defaults to text and validates", () => {
    assert.equal(parseOutputFormat(undefined, ["text", "json"]), "text");
    assert.equal(parseOutputFormat("json", ["text", "json"]), "json");
    assert.throws(() => parseOutputFormat("github", ["text", "json"]), /--output must be one of text, json/);
    assert.throws(() => parseOutputFormat("yaml", ["text", "json"]), /got "yaml"/);
  });
});

describe("lists", () => {
  const b = (database: string, label: string, days: number, sizeBytes: number): BranchInfo => ({
    database,
    label,
    createdAt: new Date("2026-03-01T10:00:00.000Z"),
    ageMs: days * 86_400_000 + 3_600_000,
    sizeBytes,
    from: "app_tpl",
  });

  it("formatBytes", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1536), "1.5 kB");
    assert.equal(formatBytes(8 * 1024 * 1024), "8.0 MB");
    assert.equal(formatBytes(250 * 1024 * 1024), "250 MB");
    assert.equal(formatBytes(3.25 * 1024 ** 3), "3.3 GB");
  });

  it("renders an aligned table", () => {
    const text = renderBranchList(
      { branches: [b("pgb_pr_1", "pr-1", 3, 8_000_000), b("pgb_feature_login", "feature/login", 0, 123_456_789)], unmanaged: [] },
      "text",
    );
    assert.equal(
      text,
      [
        "DATABASE           NAME           SIZE    CREATED               AGE",
        "pgb_pr_1           pr-1           7.6 MB  2026-03-01T10:00:00Z  3d 1h",
        "pgb_feature_login  feature/login  118 MB  2026-03-01T10:00:00Z  1h",
        "",
      ].join("\n"),
    );
  });

  it("mentions unmanaged databases and handles the empty case", () => {
    assert.equal(renderBranchList({ branches: [], unmanaged: [] }, "text"), "No branch databases.\n");
    assert.match(
      renderBranchList({ branches: [], unmanaged: ["pgb_legacy"] }, "text"),
      /Not managed by pgbranch .*never touched\): pgb_legacy/,
    );
  });

  it("renders JSON", () => {
    const parsed = JSON.parse(
      renderBranchList({ branches: [b("pgb_pr_1", "pr-1", 3, 8_000_000)], unmanaged: ["pgb_x"] }, "json"),
    );
    assert.deepEqual(parsed, {
      branches: [
        {
          database: "pgb_pr_1",
          label: "pr-1",
          sizeBytes: 8_000_000,
          createdAt: "2026-03-01T10:00:00.000Z",
          ageSeconds: 3 * 86_400 + 3600,
          template: "app_tpl",
        },
      ],
      unmanaged: ["pgb_x"],
    });
  });

  it("renders prune results", () => {
    const old = b("pgb_pr_1", "pr-1", 9, 8_000_000);
    const kept = b("pgb_pr_2", "pr-2", 1, 8_000_000);
    assert.match(
      renderPruneResult({ pruned: [old], failed: [], kept: [kept], dryRun: true }, "text"),
      /^Would drop 1 branch database:\n {2}pgb_pr_1 {2}pr-1 .* 9d 1h\n1 kept\.\n$/,
    );
    assert.match(
      renderPruneResult({ pruned: [old], failed: [], kept: [], dryRun: false }, "text"),
      /^Dropped 1 branch database:/,
    );
    assert.equal(
      renderPruneResult({ pruned: [], failed: [], kept: [kept], dryRun: false }, "text"),
      "Nothing pruned.\n1 kept.\n",
    );
    assert.match(
      renderPruneResult({ pruned: [], failed: [{ branch: old, error: "boom" }], kept: [], dryRun: false }, "text"),
      /FAILED to drop pgb_pr_1: boom/,
    );
    const json = JSON.parse(renderPruneResult({ pruned: [old], failed: [], kept: [kept], dryRun: true }, "json"));
    assert.equal(json.dryRun, true);
    assert.equal(json.pruned[0].database, "pgb_pr_1");
    assert.equal(json.kept[0].database, "pgb_pr_2");
  });
});
