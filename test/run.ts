/**
 * Test runner behind `npm test`.
 *
 * Starts one throwaway Postgres cluster for the whole run (unless
 * PGBRANCH_TEST_ADMIN_URL already points at a server), runs `node --test`
 * with that URL in the environment, then stops and deletes the cluster.
 *
 * Usage: node test/run.ts [glob ...]      (default: all tests)
 */
import { spawn } from "node:child_process";
import { startTestServer, TEST_ADMIN_URL_ENV } from "./helpers/server.ts";

const patterns = process.argv.slice(2);
const globs = patterns.length > 0 ? patterns : ["test/**/*.test.ts"];
const needsServer = globs.some((g) => !g.startsWith("test/unit/"));

const server = needsServer ? await startTestServer() : undefined;
if (server) {
  console.error(
    server.embedded
      ? "[test] started a temporary embedded Postgres cluster"
      : `[test] using the server from ${TEST_ADMIN_URL_ENV}`,
  );
}

// On Ctrl-C the child gets the signal too; keep going so the finally block
// below still shuts the cluster down.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});

let code = 1;
try {
  code = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ["--test", ...globs], {
      stdio: "inherit",
      env: server ? { ...process.env, [TEST_ADMIN_URL_ENV]: server.adminUrl } : process.env,
    });
    child.on("error", () => resolve(1));
    child.on("exit", (status, signal) => resolve(signal ? 1 : (status ?? 1)));
  });
} finally {
  if (server) {
    await server.stop();
    if (server.embedded) console.error("[test] stopped and removed the temporary cluster");
  }
}
process.exitCode = code;
