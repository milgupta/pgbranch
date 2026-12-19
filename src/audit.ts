import type { Config } from "./config.ts";
import { type Client, type Context, urlForDatabase, withClient } from "./db.ts";
import {
  type ColumnRef,
  columnKey,
  formatColumnRef,
  formatTableRef,
  tableKey,
} from "./identifiers.ts";

export interface ColumnInfo extends ColumnRef {
  /** Postgres type as shown by format_type(), e.g. `character varying(255)`. */
  type: string;
}

export interface AuditEntry {
  column: ColumnInfo;
  /** Why the column is in this bucket, e.g. `rule: email` or `matches *token*`. */
  reason: string;
}

export interface AuditReport {
  /** Columns rewritten by a rule (or emptied by a truncate rule). */
  covered: AuditEntry[];
  /** Columns that look sensitive (or are in mustAnonymise) and have no rule. */
  uncovered: AuditEntry[];
  /** Columns that look sensitive but are allowlisted in safety.allow. */
  ignored: AuditEntry[];
  /** Rules and mustAnonymise entries that point at things that do not exist. */
  missing: string[];
  /** Number of remaining columns: no rule, nothing suspicious. */
  otherCount: number;
  totalColumns: number;
}

/**
 * Every updatable column of every ordinary or partitioned table outside the
 * system schemas. Partitions are left out (rules on the parent reach them),
 * as are generated columns (they are recomputed from the columns they use).
 */
export async function listColumns(client: Client): Promise<ColumnInfo[]> {
  const res = await client.query<{ schema: string; table: string; column: string; type: string }>(
    `SELECT n.nspname AS schema, c.relname AS "table", a.attname AS "column",
            format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND NOT c.relispartition
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attgenerated = ''
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
      ORDER BY n.nspname, c.relname, a.attnum`,
  );
  return res.rows;
}

/** Read the source database's columns (read-only) and classify them. */
export async function runAudit(ctx: Context): Promise<AuditReport> {
  const columns = await withClient(
    urlForDatabase(ctx.secrets.adminUrl, ctx.config.source),
    listColumns,
  );
  return auditColumns(columns, ctx.config);
}

/** Compile a `*` glob into an anchored, case-insensitive regular expression. */
export function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split("*")
    .map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`, "is");
}

/**
 * A pattern matches a column if it matches the column name, `table.column`
 * or `schema.table.column`. So `*email*` catches `contact_email` anywhere,
 * while `public.users.email_verified` names exactly one column.
 */
export function matchesPattern(pattern: string, column: ColumnRef): boolean {
  const re = globToRegExp(pattern);
  return (
    re.test(column.column) ||
    re.test(`${column.table}.${column.column}`) ||
    re.test(`${column.schema}.${column.table}.${column.column}`)
  );
}

/** Classify every column of the database against the rules and the safety settings. */
export function auditColumns(columns: readonly ColumnInfo[], config: Config): AuditReport {
  const report: AuditReport = {
    covered: [],
    uncovered: [],
    ignored: [],
    missing: [],
    otherCount: 0,
    totalColumns: columns.length,
  };

  const columnRules = new Map<string, string>();
  const truncated = new Set<string>();
  for (const rule of config.rules) {
    if (rule.strategy === "truncate") truncated.add(tableKey(rule.table));
    else columnRules.set(columnKey(rule.column), rule.strategy);
  }
  const must = new Set(config.safety.mustAnonymise.map(columnKey));

  const existingColumns = new Set(columns.map(columnKey));
  const existingTables = new Set(columns.map(tableKey));
  for (const rule of config.rules) {
    if (rule.strategy === "truncate") {
      if (!existingTables.has(tableKey(rule.table))) {
        report.missing.push(
          `rule "truncate" targets ${formatTableRef(rule.table)}, which does not exist in the source database`,
        );
      }
    } else if (!existingColumns.has(columnKey(rule.column))) {
      report.missing.push(
        `rule "${rule.strategy}" targets ${formatColumnRef(rule.column)}, which does not exist in the source database`,
      );
    }
  }
  for (const ref of config.safety.mustAnonymise) {
    if (!existingColumns.has(columnKey(ref))) {
      report.missing.push(
        `safety.mustAnonymise lists ${formatColumnRef(ref)}, which does not exist in the source database`,
      );
    }
  }

  for (const column of columns) {
    const strategy = columnRules.get(columnKey(column));
    if (strategy !== undefined) {
      report.covered.push({ column, reason: `rule: ${strategy}` });
      continue;
    }
    if (truncated.has(tableKey(column))) {
      report.covered.push({ column, reason: "table truncated" });
      continue;
    }
    if (must.has(columnKey(column))) {
      report.uncovered.push({ column, reason: "listed in safety.mustAnonymise" });
      continue;
    }
    const pattern = config.safety.patterns.find((p) => matchesPattern(p, column));
    if (pattern === undefined) {
      report.otherCount++;
      continue;
    }
    const allowedBy = config.safety.allow.find((p) => matchesPattern(p, column));
    if (allowedBy !== undefined) {
      report.ignored.push({ column, reason: `matches ${pattern}, allowed by ${allowedBy}` });
    } else {
      report.uncovered.push({ column, reason: `matches ${pattern}` });
    }
  }
  return report;
}

/** True when a snapshot must not go ahead. */
export function auditBlocksSnapshot(report: AuditReport): boolean {
  return report.uncovered.length > 0 || report.missing.length > 0;
}

/** Explain a blocking report as an error message for `pgbranch snapshot`. */
export function describeBlockers(report: AuditReport): string {
  const lines: string[] = [];
  if (report.missing.length > 0) {
    lines.push("The config refers to things that are not in the source database:");
    for (const m of report.missing) lines.push(`  - ${m}`);
  }
  if (report.uncovered.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      `${report.uncovered.length} column${report.uncovered.length === 1 ? " looks" : "s look"} sensitive but ${report.uncovered.length === 1 ? "has" : "have"} no anonymisation rule:`,
    );
    for (const e of report.uncovered) {
      lines.push(`  - ${formatColumnRef(e.column)} (${e.column.type}) — ${e.reason}`);
    }
    lines.push("");
    lines.push(
      'Add a rule for each column, or, if a column is genuinely harmless, list it under "safety.allow".',
    );
  }
  return lines.join("\n");
}

/** Render the report for `pgbranch audit`. */
export function formatAuditReport(report: AuditReport): string {
  const lines: string[] = [];
  const section = (title: string, entries: AuditEntry[], empty: string): void => {
    lines.push(`${title} (${entries.length})`);
    if (entries.length === 0) lines.push(`  ${empty}`);
    const width = Math.max(0, ...entries.map((e) => formatColumnRef(e.column).length));
    const typeWidth = Math.max(0, ...entries.map((e) => e.column.type.length));
    for (const e of entries) {
      lines.push(
        `  ${formatColumnRef(e.column).padEnd(width)}  ${e.column.type.padEnd(typeWidth)}  [${e.reason}]`,
      );
    }
    lines.push("");
  };
  section("COVERED — rewritten by a rule", report.covered, "none");
  section(
    "UNCOVERED — look sensitive, no rule (snapshot will refuse to run)",
    report.uncovered,
    "none",
  );
  section("IGNORED — look sensitive, allowlisted in safety.allow", report.ignored, "none");
  if (report.missing.length > 0) {
    lines.push(`MISSING — referenced by the config but not in the database (${report.missing.length})`);
    for (const m of report.missing) lines.push(`  ${m}`);
    lines.push("");
  }
  lines.push(
    `${report.totalColumns} columns in total; ${report.otherCount} have no rule and match no sensitive pattern.`,
  );
  return lines.join("\n");
}
