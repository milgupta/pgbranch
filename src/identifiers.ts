import { createHash } from "node:crypto";
import { PgBranchError } from "./errors.ts";

/** Postgres truncates identifiers to NAMEDATALEN - 1 bytes. */
export const MAX_IDENTIFIER_BYTES = 63;

export interface TableRef {
  schema: string;
  table: string;
}

export interface ColumnRef extends TableRef {
  column: string;
}

function assertIdentifier(name: string, what: string): void {
  if (typeof name !== "string" || name.length === 0) {
    throw new PgBranchError(`${what} must not be empty`);
  }
  if (name.includes("\0")) {
    throw new PgBranchError(`${what} must not contain NUL bytes`);
  }
  // Postgres would silently truncate a longer name, which could make it
  // collide with (and so address) a different object. Refuse instead.
  if (Buffer.byteLength(name, "utf8") > MAX_IDENTIFIER_BYTES) {
    throw new PgBranchError(
      `${what} ${JSON.stringify(name)} is longer than ${MAX_IDENTIFIER_BYTES} bytes`,
    );
  }
}

/**
 * Quote a single SQL identifier. The result is always double-quoted, so the
 * name is used exactly as given: no case folding, no keyword clashes, and any
 * embedded double quote is doubled so it cannot terminate the identifier.
 */
export function quoteIdent(name: string, what = "identifier"): string {
  assertIdentifier(name, what);
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Quote a string as a SQL literal, for the few statements that cannot take
 * bind parameters (COMMENT ON, utility commands). Safe regardless of the
 * server's standard_conforming_strings setting.
 */
export function quoteLiteral(value: string): string {
  if (value.includes("\0")) {
    throw new PgBranchError("string literals must not contain NUL bytes");
  }
  const escaped = value.replaceAll("'", "''");
  if (escaped.includes("\\")) {
    return ` E'${escaped.replaceAll("\\", "\\\\")}'`;
  }
  return `'${escaped}'`;
}

export function qualifiedTable(ref: TableRef): string {
  return `${quoteIdent(ref.schema, "schema name")}.${quoteIdent(ref.table, "table name")}`;
}

/**
 * Split a dotted reference into its parts. A part is either bare (taken
 * literally, case-sensitively, up to the next dot) or wrapped in double
 * quotes, in which case it may contain dots and `""` stands for one quote.
 */
export function splitDotted(text: string): string[] {
  const parts: string[] = [];
  let i = 0;
  const n = text.length;
  for (;;) {
    let part = "";
    if (text[i] === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const ch = text[i]!;
        if (ch === '"') {
          if (text[i + 1] === '"') {
            part += '"';
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        part += ch;
        i++;
      }
      if (!closed) {
        throw new PgBranchError(`unterminated quoted name in ${JSON.stringify(text)}`);
      }
      if (i < n && text[i] !== ".") {
        throw new PgBranchError(
          `unexpected character after closing quote in ${JSON.stringify(text)}`,
        );
      }
    } else {
      while (i < n && text[i] !== ".") {
        if (text[i] === '"') {
          throw new PgBranchError(
            `unexpected double quote in ${JSON.stringify(text)}; quote the whole name part, and write "" for a literal quote`,
          );
        }
        part += text[i];
        i++;
      }
    }
    if (part.length === 0) {
      throw new PgBranchError(`empty name part in ${JSON.stringify(text)}`);
    }
    parts.push(part);
    if (i >= n) break;
    i++; // skip the dot
    if (i >= n) {
      throw new PgBranchError(`empty name part in ${JSON.stringify(text)}`);
    }
  }
  return parts;
}

/** Parse `schema.table` (or `table`, meaning `public.table`). */
export function parseTableRef(text: string): TableRef {
  const parts = splitDotted(text);
  let ref: TableRef;
  if (parts.length === 1) ref = { schema: "public", table: parts[0]! };
  else if (parts.length === 2) ref = { schema: parts[0]!, table: parts[1]! };
  else {
    throw new PgBranchError(
      `expected "schema.table" but got ${JSON.stringify(text)} (${parts.length} parts)`,
    );
  }
  qualifiedTable(ref); // validates every part
  return ref;
}

/** Parse `schema.table.column` (or `table.column`, meaning `public.table.column`). */
export function parseColumnRef(text: string): ColumnRef {
  const parts = splitDotted(text);
  let ref: ColumnRef;
  if (parts.length === 2) ref = { schema: "public", table: parts[0]!, column: parts[1]! };
  else if (parts.length === 3) ref = { schema: parts[0]!, table: parts[1]!, column: parts[2]! };
  else {
    throw new PgBranchError(
      `expected "schema.table.column" but got ${JSON.stringify(text)} (${parts.length} part${parts.length === 1 ? "" : "s"})`,
    );
  }
  qualifiedTable(ref);
  quoteIdent(ref.column, "column name");
  return ref;
}

function formatPart(part: string): string {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(part) ? part : `"${part.replaceAll('"', '""')}"`;
}

/** Human-readable form that round-trips through parseTableRef. */
export function formatTableRef(ref: TableRef): string {
  return `${formatPart(ref.schema)}.${formatPart(ref.table)}`;
}

/** Human-readable form that round-trips through parseColumnRef. */
export function formatColumnRef(ref: ColumnRef): string {
  return `${formatTableRef(ref)}.${formatPart(ref.column)}`;
}

export function tableKey(ref: TableRef): string {
  return JSON.stringify([ref.schema, ref.table]);
}

export function columnKey(ref: ColumnRef): string {
  return JSON.stringify([ref.schema, ref.table, ref.column]);
}

/**
 * Turn an arbitrary branch label (`pr-123`, `feature/Login Page`) into the
 * lower-case `[a-z0-9_]` form used in database names.
 */
export function sanitiseBranchName(input: string): string {
  if (typeof input !== "string") {
    throw new PgBranchError("branch name must be a string");
  }
  const cleaned = input
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "") // drop accents split off by NFKD: "é" -> "e"
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (cleaned.length === 0) {
    throw new PgBranchError(
      `branch name ${JSON.stringify(input)} contains no usable characters (need at least one of a-z, 0-9)`,
    );
  }
  return cleaned;
}

/**
 * The database name for a branch: `prefix` + sanitised name, at most 63
 * bytes. Over-long names are cut and given an 8-hex-digit hash of the full
 * name so that two long names sharing a prefix do not collide.
 */
export function branchDatabaseName(prefix: string, name: string): string {
  const full = prefix + sanitiseBranchName(name);
  // prefix is validated as ASCII and the sanitised name is ASCII, so bytes == chars.
  if (Buffer.byteLength(full, "utf8") <= MAX_IDENTIFIER_BYTES) return full;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
  const head = full.slice(0, MAX_IDENTIFIER_BYTES - hash.length - 1).replace(/_+$/, "");
  return `${head}_${hash}`;
}

/**
 * `base + suffix`, kept within 63 bytes. Used for the temporary databases
 * that exist while a template is being rebuilt. If the base has to be cut, a
 * hash of the full base keeps the result unique to it.
 */
export function derivedDatabaseName(base: string, suffix: string): string {
  const full = base + suffix;
  if (Buffer.byteLength(full, "utf8") <= MAX_IDENTIFIER_BYTES) return full;
  const tail = `_${createHash("sha256").update(base).digest("hex").slice(0, 8)}${suffix}`;
  let head = base;
  while (Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8") > MAX_IDENTIFIER_BYTES) {
    head = [...head].slice(0, -1).join("");
  }
  return head + tail;
}
