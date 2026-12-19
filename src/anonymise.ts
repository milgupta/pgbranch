import type { Rule } from "./config.ts";
import { PgBranchError } from "./errors.ts";
import {
  type TableRef,
  formatColumnRef,
  formatTableRef,
  qualifiedTable,
  quoteIdent,
  quoteLiteral,
} from "./identifiers.ts";

/** Fake names used by the "name" strategy. Deliberately generic. */
export const FIRST_NAMES: readonly string[] = [
  "Alex", "Sam", "Jordan", "Taylor", "Morgan", "Casey", "Riley", "Jamie",
  "Avery", "Quinn", "Robin", "Drew", "Skyler", "Reese", "Rowan", "Sasha",
  "Devon", "Harper", "Kai", "Logan", "Micah", "Noel", "Parker", "Remy",
  "Sage", "Tatum", "Blake", "Cameron", "Dana", "Ellis", "Finley", "Gray",
  "Hayden", "Indigo", "Jules", "Kendall", "Lane", "Marlow", "Nico", "Oakley",
];

export const LAST_NAMES: readonly string[] = [
  "Ashdown", "Birch", "Calder", "Dunmore", "Elwood", "Fairfax", "Garrick", "Hollis",
  "Ingram", "Jessop", "Kestrel", "Lockwood", "Marlowe", "Norwood", "Oakhurst", "Penrose",
  "Quill", "Radley", "Stroud", "Thorne", "Underhill", "Vance", "Wexford", "Yarrow",
  "Alder", "Brindle", "Corwin", "Dalby", "Everly", "Farrow", "Glenn", "Hartwell",
  "Ivers", "Kepler", "Larch", "Merrin", "Nash", "Orrin", "Pike", "Rooke",
];

function sqlTextArray(values: readonly string[]): string {
  return `(ARRAY[${values.map(quoteLiteral).join(", ")}]::text[])`;
}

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

/**
 * SQL expression for the lower-case hex digest of salt || value. The salt is
 * always bind parameter $1.
 */
function digestHex(col: string, algorithm: "sha256" | "md5" = "sha256"): string {
  const input = `$1::text || ${col}::text`;
  return algorithm === "md5"
    ? `md5(${input})`
    : `encode(sha256(convert_to(${input}, 'UTF8')), 'hex')`;
}

/** SQL expression for the raw SHA-256 digest (bytea) of salt || value. */
function digestBytes(col: string): string {
  return `sha256(convert_to($1::text || ${col}::text, 'UTF8'))`;
}

/** Pick an entry from a fixed list using two bytes of the digest. */
function pickFrom(values: readonly string[], col: string, byteOffset: number): string {
  const h = digestBytes(col);
  const index = `(get_byte(${h}, ${byteOffset}) * 256 + get_byte(${h}, ${byteOffset + 1})) % ${values.length}`;
  return `${sqlTextArray(values)}[1 + ${index}]`;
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
    case "hash": {
      const hex = digestHex(col, rule.algorithm);
      const value = rule.length === undefined ? hex : `left(${hex}, ${Math.trunc(rule.length)})`;
      return {
        ...base,
        sql: `UPDATE ${table} SET ${col} = ${value} WHERE ${col} IS NOT NULL`,
        params: [],
        usesSalt: true,
      };
    }
    case "email":
      // 16 hex digits = 64 bits of the digest: distinct inputs stay distinct
      // for any realistic table, so UNIQUE constraints keep holding.
      return {
        ...base,
        sql:
          `UPDATE ${table} SET ${col} = 'user_' || left(${digestHex(col)}, 16) || '@' || $2::text ` +
          `WHERE ${col} IS NOT NULL`,
        params: [rule.domain],
        usesSalt: true,
      };
    case "mask": {
      const keep = Math.trunc(rule.keepLast);
      return {
        ...base,
        sql:
          `UPDATE ${table} SET ${col} = repeat($1::text, greatest(char_length(${col}::text) - ${keep}, 0)) ` +
          `|| right(${col}::text, ${keep}) WHERE ${col} IS NOT NULL`,
        params: [rule.char],
        usesSalt: false,
      };
    }
    case "name": {
      const first = pickFrom(FIRST_NAMES, col, 0);
      const last = pickFrom(LAST_NAMES, col, 2);
      const value =
        rule.kind === "first" ? first : rule.kind === "last" ? last : `${first} || ' ' || ${last}`;
      return {
        ...base,
        sql: `UPDATE ${table} SET ${col} = ${value} WHERE ${col} IS NOT NULL`,
        params: [],
        usesSalt: true,
      };
    }
    case "phone":
      // +1 555 and seven digits taken from the digest: a number in the
      // fictional 555 exchange range, stable for a given input.
      return {
        ...base,
        sql:
          `UPDATE ${table} SET ${col} = '+1555' || lpad(((('x' || left(${digestHex(col)}, 7))::bit(28)::int) % 10000000)::text, 7, '0') ` +
          `WHERE ${col} IS NOT NULL`,
        params: [],
        usesSalt: true,
      };
    case "shuffle":
      // Pair every row with a randomly chosen row's value. (tableoid, ctid)
      // identifies a row even when the table is partitioned.
      return {
        ...base,
        sql:
          `WITH pgbranch_rows AS (SELECT tableoid AS tid, ctid AS rid, row_number() OVER () AS rn FROM ${table}), ` +
          `pgbranch_values AS (SELECT ${col} AS val, row_number() OVER (ORDER BY random()) AS rn FROM ${table}) ` +
          `UPDATE ${table} AS pgbranch_target SET ${col} = pgbranch_values.val ` +
          `FROM pgbranch_rows JOIN pgbranch_values USING (rn) ` +
          `WHERE pgbranch_target.tableoid = pgbranch_rows.tid AND pgbranch_target.ctid = pgbranch_rows.rid`,
        params: [],
        usesSalt: false,
      };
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
