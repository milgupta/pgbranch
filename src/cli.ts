import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { compileRules } from "./anonymise.ts";
import { auditBlocksSnapshot, formatAuditReport, runAudit } from "./audit.ts";
import {
  createBranch,
  deleteBranch,
  getBranchUrl,
  listBranches,
  pruneBranches,
} from "./branches.ts";
import { DEFAULT_CONFIG_FILE, loadConfig, readSecrets } from "./config.ts";
import { type Context, createContext } from "./db.ts";
import { parseDuration } from "./duration.ts";
import { PgBranchError } from "./errors.ts";
import {
  type OutputIo,
  defaultIo,
  formatBytes,
  parseOutputFormat,
  renderBranch,
  renderBranchList,
  renderPruneResult,
} from "./output.ts";
import { snapshot } from "./snapshot.ts";

export interface CliIo extends OutputIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const processIo: CliIo = {
  ...defaultIo,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

export const USAGE = `pgbranch — a Postgres database per pull request, copied from an anonymised snapshot

Usage:
  pgbranch snapshot [--force-disconnect] [--no-vacuum] [--dry-run]
      Build or refresh the anonymised template database from the source.
  pgbranch audit [--output text|json]
      Show which columns are covered by rules, which look sensitive but are
      not, and which are allowlisted. Exits 1 if a snapshot would be refused.
  pgbranch create <name> [--if-not-exists | --reset] [--show-password]
                         [--output text|json|env|github]
      Create the database for a branch (e.g. pr-123) from the template and
      print its connection URL.
  pgbranch url <name> [--show-password] [--output text|json|env|github]
      Print the connection URL of an existing branch database.
  pgbranch list [--output text|json]
      List branch databases with size, creation time and age.
  pgbranch delete <name> [--if-exists]
      Drop a branch database (sessions connected to it are terminated).
  pgbranch prune [--older-than 7d] [--dry-run] [--output text|json]
      Drop branch databases older than the given age (default: "ttl" from
      the config).

Global options:
  -c, --config <path>   Config file (default: ${DEFAULT_CONFIG_FILE})
  -q, --quiet           No progress messages on stderr
  -h, --help            Show this help
  -V, --version         Show the version

The admin connection string is read from the environment variable named by
"adminUrlEnv" in the config (default PGBRANCH_ADMIN_URL); the salt for
hash-based strategies from "saltEnv" (default PGBRANCH_SALT).
`;

class UsageError extends PgBranchError {
  constructor(message: string) {
    super(message, "PGBRANCH_USAGE");
    this.name = "UsageError";
  }
}

function version(): string {
  // package.json sits one level above both src/ and dist/.
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

const OPTIONS = {
  config: { type: "string", short: "c" },
  quiet: { type: "boolean", short: "q" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
  output: { type: "string", short: "o" },
  "show-password": { type: "boolean" },
  "if-not-exists": { type: "boolean" },
  "if-exists": { type: "boolean" },
  reset: { type: "boolean" },
  "force-disconnect": { type: "boolean" },
  "no-vacuum": { type: "boolean" },
  "dry-run": { type: "boolean" },
  "older-than": { type: "string" },
} as const;

type OptionName = keyof typeof OPTIONS;

/** Which options each command accepts, beyond the global ones. */
const COMMAND_OPTIONS: Record<string, readonly OptionName[]> = {
  snapshot: ["force-disconnect", "no-vacuum", "dry-run"],
  audit: ["output"],
  create: ["if-not-exists", "reset", "show-password", "output"],
  url: ["show-password", "output"],
  list: ["output"],
  delete: ["if-exists"],
  prune: ["older-than", "dry-run", "output"],
};
const GLOBAL_OPTIONS: readonly OptionName[] = ["config", "quiet", "help", "version"];

function oneName(command: string, positionals: string[]): string {
  if (positionals.length !== 1) {
    throw new UsageError(
      `"pgbranch ${command}" takes exactly one branch name (for example: pgbranch ${command} pr-123)`,
    );
  }
  return positionals[0]!;
}

function noNames(command: string, positionals: string[]): void {
  if (positionals.length > 0) {
    throw new UsageError(`"pgbranch ${command}" takes no arguments (got ${JSON.stringify(positionals[0])})`);
  }
}

async function run(argv: string[], io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals } = parsed;

  if (values.version) {
    io.stdout(`${version()}\n`);
    return 0;
  }
  const command = positionals[0];
  if (values.help || command === undefined || command === "help") {
    io.stdout(USAGE);
    return values.help || command === "help" ? 0 : 2;
  }
  const allowed = COMMAND_OPTIONS[command];
  if (allowed === undefined) {
    throw new UsageError(
      `Unknown command ${JSON.stringify(command)}. Commands: ${Object.keys(COMMAND_OPTIONS).join(", ")}`,
    );
  }
  for (const name of Object.keys(values) as OptionName[]) {
    if (!GLOBAL_OPTIONS.includes(name) && !allowed.includes(name)) {
      throw new UsageError(`"pgbranch ${command}" does not take --${name}`);
    }
  }
  const args = positionals.slice(1);
  const log = values.quiet ? () => {} : (message: string) => io.stderr(`${message}\n`);

  const config = loadConfig(values.config ?? DEFAULT_CONFIG_FILE);
  const context = (): Context => createContext(config, readSecrets(config, io.env), { log });

  switch (command) {
    case "snapshot": {
      noNames(command, args);
      if (values["dry-run"]) {
        const statements = compileRules(config.rules);
        io.stdout(
          `-- pgbranch snapshot --dry-run: ${statements.length} statement(s) would run inside the copy of "${config.source}"\n` +
            `-- in one transaction, before it replaces "${config.template}". Nothing was executed.\n`,
        );
        for (const st of statements) {
          io.stdout(`\n-- ${st.description}\n`);
          if (st.usesSalt) io.stdout(`-- $1 = <salt from $${config.saltEnv}>\n`);
          st.params.forEach((p, i) => {
            io.stdout(`-- $${i + (st.usesSalt ? 2 : 1)} = ${JSON.stringify(p)}\n`);
          });
          io.stdout(`${st.sql};\n`);
        }
        return 0;
      }
      const result = await snapshot(context(), {
        forceDisconnect: values["force-disconnect"] === true,
        vacuum: values["no-vacuum"] !== true,
      });
      io.stdout(
        `Template "${result.template}" ${result.replaced ? "refreshed" : "created"} from "${config.source}" ` +
          `(${formatBytes(result.sizeBytes)}, ${result.statements} rule(s) applied, ` +
          `${result.audit.covered.length} column(s) anonymised, ${result.audit.ignored.length} allowlisted).\n`,
      );
      return 0;
    }
    case "audit": {
      noNames(command, args);
      const format = parseOutputFormat(values.output, ["text", "json"]);
      const report = await runAudit(context());
      io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : `${formatAuditReport(report)}\n`);
      return auditBlocksSnapshot(report) ? 1 : 0;
    }
    case "create": {
      const name = oneName(command, args);
      const format = parseOutputFormat(values.output, ["text", "json", "env", "github"]);
      if (values["if-not-exists"] && values.reset) {
        throw new UsageError("--if-not-exists and --reset cannot be used together");
      }
      const result = await createBranch(context(), name, {
        ifNotExists: values["if-not-exists"] === true,
        reset: values.reset === true,
      });
      io.stdout(renderBranch(result, format, { showPassword: values["show-password"] === true }, io));
      return 0;
    }
    case "url": {
      const name = oneName(command, args);
      const format = parseOutputFormat(values.output, ["text", "json", "env", "github"]);
      const result = await getBranchUrl(context(), name);
      io.stdout(renderBranch(result, format, { showPassword: values["show-password"] === true }, io));
      return 0;
    }
    case "list": {
      noNames(command, args);
      const format = parseOutputFormat(values.output, ["text", "json"]);
      io.stdout(renderBranchList(await listBranches(context()), format));
      return 0;
    }
    case "delete": {
      const name = oneName(command, args);
      const result = await deleteBranch(context(), name, { ifExists: values["if-exists"] === true });
      io.stdout(
        result.deleted
          ? `Deleted ${result.database}\n`
          : `${result.database} does not exist; nothing deleted\n`,
      );
      return 0;
    }
    case "prune": {
      noNames(command, args);
      const format = parseOutputFormat(values.output, ["text", "json"]);
      const age = values["older-than"] ?? config.ttl;
      if (age === undefined) {
        throw new UsageError(
          'prune needs an age: pass --older-than (for example --older-than 7d) or set "ttl" in the config',
        );
      }
      const result = await pruneBranches(context(), {
        olderThanMs: parseDuration(age),
        dryRun: values["dry-run"] === true,
      });
      io.stdout(renderPruneResult(result, format));
      return result.failed.length > 0 ? 1 : 0;
    }
    default:
      throw new UsageError(`Unknown command ${JSON.stringify(command)}`);
  }
}

/** Run the CLI. Returns the process exit code; never throws. */
export async function main(argv: string[], io: CliIo = processIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`pgbranch: ${err.message}\nRun "pgbranch --help" for usage.\n`);
      return 2;
    }
    if (err instanceof PgBranchError) {
      io.stderr(`pgbranch: ${err.message}\n`);
      return 1;
    }
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`pgbranch: unexpected error: ${message}\n`);
    if (io.env.PGBRANCH_DEBUG && err instanceof Error && err.stack) io.stderr(`${err.stack}\n`);
    return 1;
  }
}
