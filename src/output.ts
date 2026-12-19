import { appendFileSync } from "node:fs";
import type { BranchInfo, BranchList, PruneResult } from "./branches.ts";
import { maskUrl, passwordOfUrl } from "./db.ts";
import { formatAge } from "./duration.ts";
import { PgBranchError } from "./errors.ts";

export const OUTPUT_FORMATS = ["text", "json", "env", "github"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export function parseOutputFormat(value: string | undefined, allowed: readonly OutputFormat[]): OutputFormat {
  if (value === undefined) return "text";
  if ((allowed as readonly string[]).includes(value)) return value as OutputFormat;
  throw new PgBranchError(`--output must be one of ${allowed.join(", ")} (got ${JSON.stringify(value)})`);
}

export interface BranchOutput {
  database: string;
  url: string;
  created?: boolean;
  reset?: boolean;
}

export interface OutputIo {
  env: Record<string, string | undefined>;
  /** Append text to a file (GITHUB_OUTPUT). Replaceable in tests. */
  appendFile: (path: string, text: string) => void;
}

export const defaultIo: OutputIo = {
  env: process.env,
  appendFile: (path, text) => appendFileSync(path, text, "utf8"),
};

/**
 * Render a branch's connection details for stdout.
 *
 *  - text:   the URL on one line
 *  - json:   {"database": ..., "url": ...}
 *  - env:    DATABASE_URL='...' lines for `eval`, dotenv or `>> $GITHUB_ENV`
 *  - github: writes `url` and `database` step outputs to $GITHUB_OUTPUT and
 *            prints ::add-mask:: commands so the runner redacts the URL and
 *            the password from all later log output. Nothing else is printed.
 *
 * The password is replaced with **** in text/json/env unless showPassword is
 * set. The github format always carries the real URL, since a masked one
 * would be useless to the next step, and never prints it unmasked.
 */
export function renderBranch(
  branch: BranchOutput,
  format: OutputFormat,
  options: { showPassword?: boolean } = {},
  io: OutputIo = defaultIo,
): string {
  const shown = options.showPassword ? branch.url : maskUrl(branch.url);
  switch (format) {
    case "text":
      return `${shown}\n`;
    case "json":
      return `${JSON.stringify({
        database: branch.database,
        url: shown,
        ...(branch.created !== undefined ? { created: branch.created } : {}),
        ...(branch.reset !== undefined ? { reset: branch.reset } : {}),
      })}\n`;
    case "env":
      // %27 is the same URL as a literal quote, and lets every shell and
      // dotenv parser read the single-quoted value without escapes.
      return `PGBRANCH_DATABASE='${branch.database.replaceAll("'", "%27")}'\nDATABASE_URL='${shown.replaceAll("'", "%27")}'\n`;
    case "github": {
      const file = io.env.GITHUB_OUTPUT;
      if (file === undefined || file === "") {
        throw new PgBranchError(
          "--output github needs the GITHUB_OUTPUT environment variable, which GitHub Actions sets for every step. " +
            "Outside of Actions, use --output env or --output json.",
        );
      }
      if (/[\r\n]/.test(branch.url) || /[\r\n]/.test(branch.database)) {
        throw new PgBranchError("refusing to write a value containing a line break to GITHUB_OUTPUT");
      }
      const masks = new Set<string>([branch.url]);
      const password = passwordOfUrl(branch.url);
      if (password !== undefined) {
        masks.add(password);
        masks.add(new URL(branch.url).password); // percent-encoded form, if different
      }
      const lines = [...masks].filter((m) => m !== "" && !/[\r\n]/.test(m)).map((m) => `::add-mask::${m}`);
      io.appendFile(
        file,
        `database=${branch.database}\nurl=${branch.url}\n` +
          (branch.created !== undefined ? `created=${branch.created}\n` : ""),
      );
      return `${lines.join("\n")}\n`;
    }
  }
}

export function formatBytes(bytes: number): string {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function table(rows: string[][]): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  }
  return rows
    .map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ").trimEnd())
    .join("\n");
}

function branchRows(branches: readonly BranchInfo[]): string[][] {
  return branches.map((b) => [
    b.database,
    b.label,
    formatBytes(b.sizeBytes),
    b.createdAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
    formatAge(b.ageMs),
  ]);
}

function branchJson(b: BranchInfo): Record<string, unknown> {
  return {
    database: b.database,
    label: b.label,
    sizeBytes: b.sizeBytes,
    createdAt: b.createdAt.toISOString(),
    ageSeconds: Math.floor(b.ageMs / 1000),
    template: b.from,
  };
}

export function renderBranchList(list: BranchList, format: OutputFormat): string {
  if (format === "json") {
    return `${JSON.stringify({ branches: list.branches.map(branchJson), unmanaged: list.unmanaged }, null, 2)}\n`;
  }
  const lines: string[] = [];
  if (list.branches.length === 0) {
    lines.push("No branch databases.");
  } else {
    lines.push(table([["DATABASE", "NAME", "SIZE", "CREATED", "AGE"], ...branchRows(list.branches)]));
  }
  if (list.unmanaged.length > 0) {
    lines.push("");
    lines.push(
      `Not managed by pgbranch (prefix matches, but no pgbranch marker; never touched): ${list.unmanaged.join(", ")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderPruneResult(result: PruneResult, format: OutputFormat): string {
  if (format === "json") {
    return `${JSON.stringify(
      {
        dryRun: result.dryRun,
        pruned: result.pruned.map(branchJson),
        kept: result.kept.map(branchJson),
        failed: result.failed.map((f) => ({ ...branchJson(f.branch), error: f.error })),
      },
      null,
      2,
    )}\n`;
  }
  const lines: string[] = [];
  const verb = result.dryRun ? "Would drop" : "Dropped";
  if (result.pruned.length === 0) {
    lines.push(result.dryRun ? "Nothing to prune." : "Nothing pruned.");
  } else {
    lines.push(`${verb} ${result.pruned.length} branch database${result.pruned.length === 1 ? "" : "s"}:`);
    lines.push(table(branchRows(result.pruned).map((r) => ["  " + r[0]!, ...r.slice(1)])));
  }
  for (const f of result.failed) {
    lines.push(`FAILED to drop ${f.branch.database}: ${f.error}`);
  }
  lines.push(`${result.kept.length} kept.`);
  return `${lines.join("\n")}\n`;
}
