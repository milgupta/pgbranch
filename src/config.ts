import { readFileSync } from "node:fs";
import { parseDuration } from "./duration.ts";
import { PgBranchError } from "./errors.ts";
import {
  type ColumnRef,
  type TableRef,
  columnKey,
  formatColumnRef,
  formatTableRef,
  MAX_IDENTIFIER_BYTES,
  parseColumnRef,
  parseTableRef,
  tableKey,
} from "./identifiers.ts";

export const DEFAULT_CONFIG_FILE = "pgbranch.config.json";
export const DEFAULT_ADMIN_URL_ENV = "PGBRANCH_ADMIN_URL";
export const DEFAULT_SALT_ENV = "PGBRANCH_SALT";
export const DEFAULT_PREFIX = "pgb_";
export const DEFAULT_SENSITIVE_PATTERNS: readonly string[] = [
  "*email*",
  "*password*",
  "*passwd*",
  "*ssn*",
  "*token*",
  "*secret*",
];
export const MIN_SALT_LENGTH = 16;

/** Databases pgbranch must never create over, modify or drop. */
export const RESERVED_DATABASES: readonly string[] = ["postgres", "template0", "template1"];

export type Rule =
  | { strategy: "null"; column: ColumnRef }
  | { strategy: "constant"; column: ColumnRef; value: string | number | boolean }
  | { strategy: "hash"; column: ColumnRef; algorithm: "sha256" | "md5"; length?: number }
  | { strategy: "email"; column: ColumnRef; domain: string }
  | { strategy: "name"; column: ColumnRef; kind: "full" | "first" | "last" }
  | { strategy: "phone"; column: ColumnRef }
  | { strategy: "mask"; column: ColumnRef; keepLast: number; char: string }
  | { strategy: "shuffle"; column: ColumnRef }
  | { strategy: "sql"; column: ColumnRef; expression: string; where?: string }
  | { strategy: "truncate"; table: TableRef; cascade: boolean; restartIdentity: boolean };

export type Strategy = Rule["strategy"];
export type ColumnRule = Exclude<Rule, { strategy: "truncate" }>;

export const STRATEGIES: readonly Strategy[] = [
  "null",
  "constant",
  "hash",
  "email",
  "name",
  "phone",
  "mask",
  "shuffle",
  "truncate",
  "sql",
];

/** Strategies whose output depends on the secret salt. */
export const SALTED_STRATEGIES: readonly Strategy[] = ["hash", "email", "name", "phone"];

export interface SafetyConfig {
  /** Columns that must have a rule, whatever they are called. */
  mustAnonymise: ColumnRef[];
  /** Glob patterns (`*` only) that flag a column as suspicious when it has no rule. */
  patterns: string[];
  /** Columns or patterns that are known to be fine without a rule. */
  allow: string[];
}

/** Rebuild materialized views from the anonymised data, or leave them without data. */
export type MaterializedViews = "refresh" | "empty";

export interface Config {
  adminUrlEnv: string;
  branchUrlEnv?: string;
  saltEnv: string;
  source: string;
  template: string;
  prefix: string;
  /** Default age for `pgbranch prune`, e.g. "7d". */
  ttl?: string;
  ttlMs?: number;
  /**
   * Run the anonymisation with session_replication_role = replica, which
   * skips user triggers and foreign-key checks (needs a superuser).
   */
  disableTriggers: boolean;
  /** What to do with materialized views, whose copied contents predate the rules. */
  materializedViews: MaterializedViews;
  /** Database-level settings (ALTER DATABASE ... SET) to carry over from the source. */
  copySettings: string[];
  rules: Rule[];
  safety: SafetyConfig;
}

export class ConfigError extends PgBranchError {
  readonly problems: string[];

  constructor(problems: string[], file = DEFAULT_CONFIG_FILE) {
    super(
      `Invalid ${file}:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
      "PGBRANCH_CONFIG",
    );
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const TOP_LEVEL_KEYS = [
  "$schema",
  "adminUrlEnv",
  "branchUrlEnv",
  "saltEnv",
  "source",
  "template",
  "prefix",
  "ttl",
  "disableTriggers",
  "materializedViews",
  "copySettings",
  "rules",
  "safety",
];

const RULE_KEYS: Record<Strategy, readonly string[]> = {
  null: ["column"],
  constant: ["column", "value"],
  hash: ["column", "algorithm", "length"],
  email: ["column", "domain"],
  name: ["column", "kind"],
  phone: ["column"],
  mask: ["column", "keepLast", "char"],
  shuffle: ["column"],
  sql: ["column", "expression", "where"],
  truncate: ["table", "cascade", "restartIdentity"],
};

const SECRET_LOOKING_KEYS = ["adminUrl", "url", "connectionString", "databaseUrl", "password", "salt"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `${typeof value} ${JSON.stringify(value)}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function checkEnvName(value: unknown, path: string, problems: string[]): string | undefined {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    problems.push(
      `${path}: expected the NAME of an environment variable (letters, digits, underscore), got ${describe(value)}`,
    );
    return undefined;
  }
  return value;
}

function checkDatabaseName(value: unknown, path: string, problems: string[]): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    problems.push(`${path}: expected a database name, got ${describe(value)}`);
    return undefined;
  }
  if (value.includes("\0")) {
    problems.push(`${path}: must not contain NUL bytes`);
    return undefined;
  }
  if (Buffer.byteLength(value, "utf8") > MAX_IDENTIFIER_BYTES) {
    problems.push(`${path}: database names are limited to ${MAX_IDENTIFIER_BYTES} bytes`);
    return undefined;
  }
  if (/[?#]/.test(value)) {
    problems.push(
      `${path}: database names containing "?" or "#" are not supported (they cannot be written in a connection URL)`,
    );
    return undefined;
  }
  return value;
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  problems: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      problems.push(
        `${path === "" ? "" : `${path}: `}unknown key ${JSON.stringify(key)} (allowed: ${allowed.filter((k) => k !== "$schema").join(", ")})`,
      );
    }
  }
}

function validateRule(raw: unknown, path: string, problems: string[]): Rule | undefined {
  if (!isPlainObject(raw)) {
    problems.push(`${path}: expected an object, got ${describe(raw)}`);
    return undefined;
  }
  const strategy = raw.strategy;
  if (typeof strategy !== "string" || !(STRATEGIES as readonly string[]).includes(strategy)) {
    problems.push(
      `${path}.strategy: expected one of ${STRATEGIES.join(", ")}, got ${describe(strategy)}`,
    );
    return undefined;
  }
  const s = strategy as Strategy;
  const before = problems.length;
  checkUnknownKeys(raw, ["strategy", ...RULE_KEYS[s]], path, problems);

  if (s === "truncate") {
    if ("column" in raw) {
      problems.push(`${path}: "truncate" empties a whole table; use "table", not "column"`);
    }
    let table: TableRef | undefined;
    if (typeof raw.table !== "string") {
      problems.push(`${path}.table: expected "schema.table", got ${describe(raw.table)}`);
    } else {
      try {
        table = parseTableRef(raw.table);
      } catch (err) {
        problems.push(`${path}.table: ${errorMessage(err)}`);
      }
    }
    for (const flag of ["cascade", "restartIdentity"] as const) {
      if (raw[flag] !== undefined && typeof raw[flag] !== "boolean") {
        problems.push(`${path}.${flag}: expected true or false, got ${describe(raw[flag])}`);
      }
    }
    if (problems.length > before || !table) return undefined;
    return {
      strategy: "truncate",
      table,
      cascade: raw.cascade === true,
      restartIdentity: raw.restartIdentity === true,
    };
  }

  if ("table" in raw) {
    problems.push(`${path}: "${s}" works on a column; use "column": "schema.table.column"`);
  }
  let column: ColumnRef | undefined;
  if (typeof raw.column !== "string") {
    problems.push(`${path}.column: expected "schema.table.column", got ${describe(raw.column)}`);
  } else {
    try {
      column = parseColumnRef(raw.column);
    } catch (err) {
      problems.push(`${path}.column: ${errorMessage(err)}`);
    }
  }
  // Placeholder so the switch below can keep validating options even when the
  // column was bad; the rule is discarded if any problem was recorded.
  const col: ColumnRef = column ?? { schema: "public", table: "?", column: "?" };
  let rule: Rule | undefined;

  switch (s) {
    case "null":
    case "phone":
    case "shuffle":
      rule = { strategy: s, column: col };
      break;
    case "constant": {
      const v = raw.value;
      if (
        typeof v === "string" ? v.includes("\0") : typeof v !== "boolean" && !(typeof v === "number" && Number.isFinite(v))
      ) {
        problems.push(
          `${path}.value: expected a string (without NUL bytes), number or boolean, got ${describe(v)} (use the "null" strategy to set NULL)`,
        );
      } else {
        rule = { strategy: s, column: col, value: v as string | number | boolean };
      }
      break;
    }
    case "hash": {
      const algorithm = raw.algorithm ?? "sha256";
      if (algorithm !== "sha256" && algorithm !== "md5") {
        problems.push(`${path}.algorithm: expected "sha256" or "md5", got ${describe(algorithm)}`);
      }
      const max = algorithm === "md5" ? 32 : 64;
      const length = raw.length;
      if (
        length !== undefined &&
        !(typeof length === "number" && Number.isInteger(length) && length >= 8 && length <= max)
      ) {
        problems.push(
          `${path}.length: expected a whole number of hex characters between 8 and ${max}, got ${describe(length)}`,
        );
      }
      rule = {
        strategy: s,
        column: col,
        algorithm: algorithm === "md5" ? "md5" : "sha256",
        ...(typeof length === "number" ? { length } : {}),
      };
      break;
    }
    case "email": {
      const domain = raw.domain ?? "example.com";
      if (
        typeof domain !== "string" ||
        domain.length > 253 ||
        !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)
      ) {
        problems.push(
          `${path}.domain: expected a lower-case domain name such as "example.com", got ${describe(domain)}`,
        );
      } else {
        rule = { strategy: s, column: col, domain };
      }
      break;
    }
    case "name": {
      const kind = raw.kind ?? "full";
      if (kind !== "full" && kind !== "first" && kind !== "last") {
        problems.push(`${path}.kind: expected "full", "first" or "last", got ${describe(kind)}`);
      } else {
        rule = { strategy: s, column: col, kind };
      }
      break;
    }
    case "mask": {
      const keepLast = raw.keepLast ?? 4;
      if (!(typeof keepLast === "number" && Number.isInteger(keepLast) && keepLast >= 0 && keepLast <= 1024)) {
        problems.push(
          `${path}.keepLast: expected a whole number between 0 and 1024, got ${describe(keepLast)}`,
        );
      }
      const char = raw.char ?? "*";
      if (typeof char !== "string" || [...char].length !== 1 || char === "\0") {
        problems.push(`${path}.char: expected exactly one character, got ${describe(char)}`);
      }
      rule = { strategy: s, column: col, keepLast: keepLast as number, char: char as string };
      break;
    }
    case "sql": {
      for (const key of ["expression", "where"] as const) {
        const v = raw[key];
        if (key === "where" && v === undefined) continue;
        if (typeof v !== "string" || v.trim().length === 0) {
          problems.push(`${path}.${key}: expected a non-empty SQL expression, got ${describe(v)}`);
        } else if (v.includes("\0")) {
          problems.push(`${path}.${key}: must not contain NUL bytes`);
        }
      }
      rule = {
        strategy: s,
        column: col,
        expression: String(raw.expression),
        ...(typeof raw.where === "string" ? { where: raw.where } : {}),
      };
      break;
    }
  }
  if (problems.length > before || !column) return undefined;
  return rule;
}

function validatePattern(value: unknown, path: string, problems: string[]): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    problems.push(`${path}: expected a non-empty pattern string, got ${describe(value)}`);
    return undefined;
  }
  return value;
}

function validateSafety(raw: unknown, problems: string[]): SafetyConfig {
  const safety: SafetyConfig = {
    mustAnonymise: [],
    patterns: [...DEFAULT_SENSITIVE_PATTERNS],
    allow: [],
  };
  if (raw === undefined) return safety;
  if (!isPlainObject(raw)) {
    problems.push(`safety: expected an object, got ${describe(raw)}`);
    return safety;
  }
  checkUnknownKeys(raw, ["mustAnonymise", "patterns", "allow"], "safety", problems);

  if (raw.mustAnonymise !== undefined) {
    if (!Array.isArray(raw.mustAnonymise)) {
      problems.push(`safety.mustAnonymise: expected an array of "schema.table.column" strings`);
    } else {
      raw.mustAnonymise.forEach((entry, i) => {
        if (typeof entry !== "string") {
          problems.push(
            `safety.mustAnonymise[${i}]: expected "schema.table.column", got ${describe(entry)}`,
          );
          return;
        }
        try {
          safety.mustAnonymise.push(parseColumnRef(entry));
        } catch (err) {
          problems.push(`safety.mustAnonymise[${i}]: ${errorMessage(err)}`);
        }
      });
    }
  }
  for (const key of ["patterns", "allow"] as const) {
    const list = raw[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      problems.push(`safety.${key}: expected an array of strings`);
      continue;
    }
    const out: string[] = [];
    list.forEach((entry, i) => {
      const p = validatePattern(entry, `safety.${key}[${i}]`, problems);
      if (p !== undefined) out.push(p);
    });
    safety[key] = out;
  }
  const must = new Set(safety.mustAnonymise.map(columnKey));
  safety.allow.forEach((entry, i) => {
    if (entry.includes("*")) return;
    let ref: ColumnRef;
    try {
      ref = parseColumnRef(entry);
    } catch {
      return; // a bare column name such as "email_verified" is a valid pattern
    }
    if (must.has(columnKey(ref))) {
      problems.push(
        `safety.allow[${i}]: ${formatColumnRef(ref)} is also listed in safety.mustAnonymise; it cannot be both`,
      );
    }
  });
  return safety;
}

/** Validate a parsed config object. Throws a ConfigError listing every problem found. */
/** Settings that would change who pgbranch acts as while copying them. */
const UNCOPYABLE_SETTINGS = ["role", "session_authorization"];

function validateCopySettings(raw: unknown, problems: string[]): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`copySettings: expected an array of setting names, got ${describe(raw)}`);
    return [];
  }
  const names: string[] = [];
  raw.forEach((name: unknown, i) => {
    if (
      typeof name !== "string" ||
      !/^[a-z_][a-z0-9_$]*(\.[a-z_][a-z0-9_$]*)*$/i.test(name) ||
      Buffer.byteLength(name, "utf8") > MAX_IDENTIFIER_BYTES
    ) {
      problems.push(`copySettings[${i}]: expected a setting name such as "search_path", got ${describe(name)}`);
    } else if (UNCOPYABLE_SETTINGS.includes(name.toLowerCase())) {
      problems.push(`copySettings[${i}]: "${name}" cannot be copied`);
    } else {
      names.push(name);
    }
  });
  return names;
}

export function validateConfig(raw: unknown, file = DEFAULT_CONFIG_FILE): Config {
  const problems: string[] = [];
  if (!isPlainObject(raw)) {
    throw new ConfigError([`expected a JSON object at the top level, got ${describe(raw)}`], file);
  }

  for (const key of SECRET_LOOKING_KEYS) {
    if (key in raw) {
      problems.push(
        `${JSON.stringify(key)} is not allowed: connection strings and secrets never go in the config file. ` +
          `Put them in environment variables and name those with "adminUrlEnv" / "saltEnv".`,
      );
    }
  }
  checkUnknownKeys(
    Object.fromEntries(Object.entries(raw).filter(([k]) => !SECRET_LOOKING_KEYS.includes(k))),
    TOP_LEVEL_KEYS,
    "",
    problems,
  );

  const adminUrlEnv =
    raw.adminUrlEnv === undefined
      ? DEFAULT_ADMIN_URL_ENV
      : checkEnvName(raw.adminUrlEnv, "adminUrlEnv", problems);
  const saltEnv =
    raw.saltEnv === undefined ? DEFAULT_SALT_ENV : checkEnvName(raw.saltEnv, "saltEnv", problems);
  const branchUrlEnv =
    raw.branchUrlEnv === undefined
      ? undefined
      : checkEnvName(raw.branchUrlEnv, "branchUrlEnv", problems);

  if (raw.source === undefined) problems.push(`source: required (the database to copy from)`);
  const source =
    raw.source === undefined ? undefined : checkDatabaseName(raw.source, "source", problems);

  let prefix: string | undefined = DEFAULT_PREFIX;
  if (raw.prefix !== undefined) {
    if (typeof raw.prefix !== "string" || !/^[a-z][a-z0-9_]{1,19}$/.test(raw.prefix)) {
      problems.push(
        `prefix: expected 2-20 characters of a-z, 0-9 and underscore, starting with a letter (for example "pgb_"), got ${describe(raw.prefix)}`,
      );
      prefix = undefined;
    } else {
      prefix = raw.prefix;
    }
  }

  const template =
    raw.template === undefined
      ? source === undefined
        ? undefined
        : checkDatabaseName(`${source}_pgbranch_template`, "template (derived from source)", problems)
      : checkDatabaseName(raw.template, "template", problems);

  if (template !== undefined) {
    if (RESERVED_DATABASES.includes(template)) {
      problems.push(`template: ${JSON.stringify(template)} is a system database and cannot be used`);
    }
    if (source !== undefined && template === source) {
      problems.push(
        `template: must be different from source — the template is rewritten by "pgbranch snapshot"`,
      );
    }
    if (prefix !== undefined && template.startsWith(prefix)) {
      problems.push(
        `template: must not start with the branch prefix ${JSON.stringify(prefix)}, or a branch could collide with it`,
      );
    }
  }
  if (source !== undefined) {
    if (source === "template0") {
      problems.push(`source: template0 cannot be used as a source`);
    }
    if (prefix !== undefined && source.startsWith(prefix)) {
      problems.push(
        `source: must not start with the branch prefix ${JSON.stringify(prefix)}; pick a different prefix`,
      );
    }
  }

  let ttl: string | undefined;
  let ttlMs: number | undefined;
  if (raw.ttl !== undefined) {
    if (typeof raw.ttl !== "string") {
      problems.push(`ttl: expected a duration string such as "7d", got ${describe(raw.ttl)}`);
    } else {
      try {
        ttlMs = parseDuration(raw.ttl);
        ttl = raw.ttl.trim();
      } catch (err) {
        problems.push(`ttl: ${errorMessage(err)}`);
      }
    }
  }

  if (raw.disableTriggers !== undefined && typeof raw.disableTriggers !== "boolean") {
    problems.push(`disableTriggers: expected true or false, got ${describe(raw.disableTriggers)}`);
  }

  const materializedViews = raw.materializedViews ?? "refresh";
  if (materializedViews !== "refresh" && materializedViews !== "empty") {
    problems.push(`materializedViews: expected "refresh" or "empty", got ${describe(raw.materializedViews)}`);
  }

  const rules: Rule[] = [];
  if (raw.rules !== undefined && !Array.isArray(raw.rules)) {
    problems.push(`rules: expected an array, got ${describe(raw.rules)}`);
  } else if (Array.isArray(raw.rules)) {
    const seenColumns = new Map<string, number>();
    const seenTables = new Map<string, number>();
    raw.rules.forEach((entry, i) => {
      const rule = validateRule(entry, `rules[${i}]`, problems);
      if (!rule) return;
      if (rule.strategy === "truncate") {
        const key = tableKey(rule.table);
        if (seenTables.has(key)) {
          problems.push(
            `rules[${i}]: ${formatTableRef(rule.table)} is already truncated by rules[${seenTables.get(key)}]`,
          );
          return;
        }
        seenTables.set(key, i);
      } else {
        const key = columnKey(rule.column);
        if (seenColumns.has(key)) {
          problems.push(
            `rules[${i}]: ${formatColumnRef(rule.column)} already has a rule (rules[${seenColumns.get(key)}]); one rule per column`,
          );
          return;
        }
        seenColumns.set(key, i);
      }
      rules.push(rule);
    });
    for (const rule of rules) {
      if (rule.strategy !== "truncate" && seenTables.has(tableKey(rule.column))) {
        problems.push(
          `rules: ${formatColumnRef(rule.column)} has a "${rule.strategy}" rule but its table is also truncated (rules[${seenTables.get(tableKey(rule.column))}]); remove one of them`,
        );
      }
    }
  }

  const copySettings = validateCopySettings(raw.copySettings, problems);
  const safety = validateSafety(raw.safety, problems);

  if (problems.length > 0) throw new ConfigError(problems, file);

  return {
    adminUrlEnv: adminUrlEnv!,
    saltEnv: saltEnv!,
    ...(branchUrlEnv !== undefined ? { branchUrlEnv } : {}),
    source: source!,
    template: template!,
    prefix: prefix!,
    ...(ttl !== undefined ? { ttl, ttlMs: ttlMs! } : {}),
    disableTriggers: raw.disableTriggers === true,
    materializedViews: materializedViews as MaterializedViews,
    copySettings,
    rules,
    safety,
  };
}

/** Read and validate a config file. */
export function loadConfig(path: string = DEFAULT_CONFIG_FILE): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new PgBranchError(
        `Config file not found: ${path}\nCreate one (see pgbranch.config.example.json) or pass --config <path>.`,
        "PGBRANCH_CONFIG",
      );
    }
    throw new PgBranchError(`Cannot read config file ${path}: ${errorMessage(err)}`, "PGBRANCH_CONFIG");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new PgBranchError(`${path} is not valid JSON: ${errorMessage(err)}`, "PGBRANCH_CONFIG");
  }
  return validateConfig(raw, path);
}

export interface Secrets {
  /** Admin connection string (superuser or a role with CREATEDB that owns the source). */
  adminUrl: string;
  /** Salt for the hash-based strategies; undefined when not set. */
  salt?: string;
  /** Optional base URL used when printing branch connection strings. */
  branchBaseUrl?: string;
}

function checkPostgresUrl(value: string, envName: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // Deliberately do not echo the value: it usually contains a password.
    throw new PgBranchError(
      `${envName} is not a valid URL. Expected something like postgres://user:password@host:5432/postgres`,
      "PGBRANCH_ENV",
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new PgBranchError(
      `${envName} must be a postgres:// or postgresql:// URL`,
      "PGBRANCH_ENV",
    );
  }
}

/** Does this config contain a rule that needs the salt? */
export function needsSalt(config: Config): boolean {
  return config.rules.some((r) => SALTED_STRATEGIES.includes(r.strategy));
}

/** Pull connection strings and the salt out of the environment. */
export function readSecrets(
  config: Config,
  env: Record<string, string | undefined> = process.env,
): Secrets {
  const adminUrl = env[config.adminUrlEnv];
  if (adminUrl === undefined || adminUrl.trim() === "") {
    throw new PgBranchError(
      `Environment variable ${config.adminUrlEnv} is not set. It must hold the admin connection string, ` +
        `for example postgres://postgres:secret@db.internal:5432/postgres`,
      "PGBRANCH_ENV",
    );
  }
  checkPostgresUrl(adminUrl, config.adminUrlEnv);

  const secrets: Secrets = { adminUrl };
  const salt = env[config.saltEnv];
  if (salt !== undefined && salt !== "") secrets.salt = salt;

  if (config.branchUrlEnv !== undefined) {
    const base = env[config.branchUrlEnv];
    if (base === undefined || base.trim() === "") {
      throw new PgBranchError(
        `Environment variable ${config.branchUrlEnv} (branchUrlEnv) is not set`,
        "PGBRANCH_ENV",
      );
    }
    checkPostgresUrl(base, config.branchUrlEnv);
    secrets.branchBaseUrl = base;
  }
  return secrets;
}

/** Return the salt, or explain exactly what is missing. */
export function requireSalt(config: Config, secrets: Secrets): string {
  const salt = secrets.salt;
  if (salt === undefined) {
    const users = [
      ...new Set(config.rules.filter((r) => SALTED_STRATEGIES.includes(r.strategy)).map((r) => r.strategy)),
    ];
    throw new PgBranchError(
      `Environment variable ${config.saltEnv} is not set. The ${users.join(", ")} ` +
        `strateg${users.length === 1 ? "y needs" : "ies need"} a secret salt so the hashes cannot be reversed by guessing inputs. ` +
        `Generate one with: openssl rand -hex 32`,
      "PGBRANCH_ENV",
    );
  }
  if (salt.length < MIN_SALT_LENGTH) {
    throw new PgBranchError(
      `${config.saltEnv} is too short: use at least ${MIN_SALT_LENGTH} characters (openssl rand -hex 32)`,
      "PGBRANCH_ENV",
    );
  }
  if (salt.includes("\0")) {
    throw new PgBranchError(`${config.saltEnv} must not contain NUL bytes`, "PGBRANCH_ENV");
  }
  return salt;
}
