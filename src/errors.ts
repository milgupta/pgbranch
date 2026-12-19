/**
 * An error whose message is meant to be shown to the user as-is (no stack
 * trace). Anything else that escapes is treated as a bug by the CLI.
 */
export class PgBranchError extends Error {
  readonly code: string;

  constructor(message: string, code = "PGBRANCH_ERROR") {
    super(message);
    this.name = "PgBranchError";
    this.code = code;
  }
}

/** Raised when a destructive operation targets a database pgbranch does not own. */
export class NotOwnedError extends PgBranchError {
  constructor(message: string) {
    super(message, "PGBRANCH_NOT_OWNED");
    this.name = "NotOwnedError";
  }
}
