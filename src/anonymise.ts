import type { Rule } from "./config.ts";
import { PgBranchError } from "./errors.ts";
import {
  type TableRef,
  formatColumnRef,
  formatTableRef,
  qualifiedTable,
  quoteIdent,
} from "./identifiers.ts";

/**
 * One SQL statement produced from a rule.
 *
 * Table and column names are spliced into `sql` as quoted identifiers.
 * Values (constants, the salt, ...) are never spliced in: they travel as bind
 * parameters. If `usesSalt` is true the salt is `$1` and is NOT included in
 * `params`, so a compiled plan can be printed or logged without leaking it.
 */
export interface Statement {
  /** Short human description, e.g. `email public.users.email`. */
  description: string;
  sql: string;
  /** Bind parameters that follow the salt (if any). */
  params: string[];
  usesSalt: boolean;
  /** The table the statement rewrites. */
  table: TableRef;
}

/** Compile one anonymisation rule into a single SQL statement. */
export function compileRule(rule: Rule): Statement {
  if (rule.strategy === "truncate") {
    const sql =
      `TRUNCATE TABLE ${qualifiedTable(rule.table)}` +
      (rule.restartIdentity ? " RESTART IDENTITY" : "") +
      (rule.cascade ? " CASCADE" : "");
    return {
      description: `truncate ${formatTableRef(rule.table)}${rule.cascade ? " (cascade)" : ""}`,
      sql,
      params: [],
      usesSalt: false,
      table: { schema: rule.table.schema, table: rule.table.table },
    };
  }

  const table = qualifiedTable(rule.column);
  const col = quoteIdent(rule.column.column, "column name");
  const base = {
    description: `${rule.strategy} ${formatColumnRef(rule.column)}`,
    table: { schema: rule.column.schema, table: rule.column.table },
  };

  switch (rule.strategy) {
    case "null":
      return {
        ...base,
        sql: `UPDATE ${table} SET ${col} = NULL WHERE ${col} IS NOT NULL`,
        params: [],
        usesSalt: false,
      };
    case "constant":
      // The parameter takes the column's type, so "42" works for an integer
      // column and "true" for a boolean one.
      return {
        ...base,
        sql: `UPDATE ${table} SET ${col} = $1 WHERE ${col} IS NOT NULL`,
        params: [String(rule.value)],
        usesSalt: false,
      };
    case "sql": {
      // The expression is raw SQL by design. Newlines around it stop a
      // trailing `--` comment from swallowing the closing parenthesis.
      let sql = `UPDATE ${table} SET ${col} = (\n${rule.expression}\n)`;
      if (rule.where !== undefined) sql += ` WHERE (\n${rule.where}\n)`;
      return { ...base, sql, params: [], usesSalt: false };
    }
    default:
      throw new PgBranchError(`strategy "${rule.strategy}" is not implemented`);
  }
}

/** Compile all rules, in config order. */
export function compileRules(rules: readonly Rule[]): Statement[] {
  return rules.map(compileRule);
}

/** The bind values for a statement, given the salt. */
export function statementValues(statement: Statement, salt: string | undefined): string[] {
  if (!statement.usesSalt) return statement.params;
  if (salt === undefined) {
    throw new PgBranchError(`"${statement.description}" needs a salt but none was provided`);
  }
  return [salt, ...statement.params];
}
