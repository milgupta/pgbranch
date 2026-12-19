import type { Client } from "./db.ts";
import { quoteIdent, quoteLiteral } from "./identifiers.ts";

/**
 * pgbranch records ownership in the database COMMENT, as `pgbranch:` followed
 * by JSON. Comments on databases live in a shared catalog, are not copied by
 * CREATE DATABASE ... TEMPLATE, and follow the database through renames, so
 * a database only carries the marker if pgbranch put it there.
 */
export const MARKER_PREFIX = "pgbranch:";

export type DatabaseKind = "branch" | "template" | "build";

export interface Marker {
  v: 1;
  kind: DatabaseKind;
  /** Branch prefix from the config that created the database. */
  prefix: string;
  /** For branches: the name as given on the command line (`pr-123`). */
  label?: string;
  /** The source database (for templates) or template (for branches) it was copied from. */
  from: string;
  /** ISO 8601 creation time. */
  createdAt: string;
}

export function encodeMarker(marker: Marker): string {
  return MARKER_PREFIX + JSON.stringify(marker);
}

/** Parse a database comment. Returns null unless it is a well-formed pgbranch marker. */
export function decodeMarker(comment: string | null | undefined): Marker | null {
  if (typeof comment !== "string" || !comment.startsWith(MARKER_PREFIX)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(comment.slice(MARKER_PREFIX.length));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.v !== 1) return null;
  if (m.kind !== "branch" && m.kind !== "template" && m.kind !== "build") return null;
  if (typeof m.prefix !== "string" || typeof m.from !== "string") return null;
  if (typeof m.createdAt !== "string" || Number.isNaN(Date.parse(m.createdAt))) return null;
  if (m.label !== undefined && typeof m.label !== "string") return null;
  return {
    v: 1,
    kind: m.kind,
    prefix: m.prefix,
    ...(typeof m.label === "string" ? { label: m.label } : {}),
    from: m.from,
    createdAt: m.createdAt,
  };
}

export interface DatabaseInfo {
  name: string;
  oid: string;
  isTemplate: boolean;
  allowConnections: boolean;
  /** Decoded pgbranch marker, or null if the database is not pgbranch's. */
  marker: Marker | null;
  sizeBytes?: number;
}

interface DatabaseRow {
  oid: string;
  datname: string;
  datistemplate: boolean;
  datallowconn: boolean;
  comment: string | null;
  size?: string | null;
}

function toInfo(row: DatabaseRow): DatabaseInfo {
  return {
    name: row.datname,
    oid: row.oid,
    isTemplate: row.datistemplate,
    allowConnections: row.datallowconn,
    marker: decodeMarker(row.comment),
    ...(row.size != null ? { sizeBytes: Number(row.size) } : {}),
  };
}

const SELECT_DATABASE = `
  SELECT d.oid::text AS oid, d.datname, d.datistemplate, d.datallowconn,
         shobj_description(d.oid, 'pg_database') AS comment`;

/** Look up one database by exact name. */
export async function getDatabase(client: Client, name: string): Promise<DatabaseInfo | null> {
  const res = await client.query<DatabaseRow>(
    `${SELECT_DATABASE} FROM pg_database d WHERE d.datname = $1`,
    [name],
  );
  const row = res.rows[0];
  return row ? toInfo(row) : null;
}

/** All databases whose name starts with `prefix`, with sizes. */
export async function listDatabasesWithPrefix(client: Client, prefix: string): Promise<DatabaseInfo[]> {
  const res = await client.query<DatabaseRow>(
    `${SELECT_DATABASE}, pg_database_size(d.oid)::text AS size
       FROM pg_database d
      WHERE starts_with(d.datname, $1)
      ORDER BY d.datname`,
    [prefix],
  );
  return res.rows.map(toInfo);
}

/** Tag a database as pgbranch's. COMMENT cannot take bind parameters, hence the literal. */
export async function setMarker(client: Client, database: string, marker: Marker): Promise<void> {
  await client.query(
    `COMMENT ON DATABASE ${quoteIdent(database, "database name")} IS ${quoteLiteral(encodeMarker(marker))}`,
  );
}
