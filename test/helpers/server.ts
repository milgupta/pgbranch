import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Set this to run the integration tests against an existing server (as CI does). */
export const TEST_ADMIN_URL_ENV = "PGBRANCH_TEST_ADMIN_URL";

export interface TestServer {
  /** Superuser connection string pointing at the `postgres` database. */
  adminUrl: string;
  /** True if this process started (and will stop) the server. */
  embedded: boolean;
  stop(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("could not determine a free port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Get a real Postgres server to test against.
 *
 * If PGBRANCH_TEST_ADMIN_URL is set, that server is used and left running.
 * Otherwise a throwaway cluster is created in a temporary directory with the
 * `embedded-postgres` package, and stop() shuts it down and deletes it.
 */
export async function startTestServer(): Promise<TestServer> {
  const fromEnv = process.env[TEST_ADMIN_URL_ENV];
  if (fromEnv !== undefined && fromEnv !== "") {
    return { adminUrl: fromEnv, embedded: false, stop: async () => {} };
  }

  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const dir = mkdtempSync(join(tmpdir(), "pgbranch-test-"));
  const port = await freePort();
  const password = "pgbranch-test";
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"),
    user: "postgres",
    password,
    port,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });
  try {
    await server.initialise();
    await server.start();
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  let stopped = false;
  return {
    adminUrl: `postgres://postgres:${password}@127.0.0.1:${port}/postgres`,
    embedded: true,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      try {
        await server.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
