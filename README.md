# pgbranch

A Postgres database for every pull request, copied from an anonymised snapshot of a source database and removed when the pull request closes.

`pgbranch` is a small CLI, plus a GitHub Actions workflow you can copy. It does three things:

1. `pgbranch snapshot` copies your source database into a **template** database and runs your anonymisation rules inside that copy.
2. `pgbranch create pr-123` makes a database for a branch with `CREATE DATABASE ... TEMPLATE`, and prints its connection URL.
3. `pgbranch delete pr-123` and `pgbranch prune` remove branch databases again, and only ever databases that pgbranch created.

```
source database ──snapshot──▶ anonymised template ──create──▶ pgb_pr_123
(never modified)              (rebuilt on demand)             pgb_pr_124
                                                              pgb_feature_login
```

**Status:** version 0.1.0, new and not yet used widely. It is not published to npm; install it from a git checkout (below). Read [Limitations](#how-copying-works-and-what-it-costs) before pointing it at anything you care about.

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Quickstart](#quickstart)
- [Commands](#commands)
- [Configuration](#configuration)
- [Anonymisation strategies](#anonymisation-strategies)
- [The safety check and `pgbranch audit`](#the-safety-check-and-pgbranch-audit)
- [How copying works, and what it costs](#how-copying-works-and-what-it-costs)
- [Safety guarantees](#safety-guarantees)
- [GitHub Actions](#github-actions)
- [Security notes](#security-notes)
- [Development](#development)

## Requirements

- **Node.js 22.18 or newer.**
- **PostgreSQL 13 or newer** (pgbranch uses `DROP DATABASE ... WITH (FORCE)`). See [Development](#development) for the versions the test suite has actually been run against.
- An **admin role** on the server that can:
  - copy the source database (`CREATE DATABASE ... TEMPLATE source` requires `CREATEDB` and being the owner of the source, or being a superuser);
  - connect to the source to read its column list, and update every table named in your rules inside the copy;
  - optionally terminate sessions (`--force-disconnect` needs superuser or `pg_signal_backend`) and set `session_replication_role` (`disableTriggers` needs superuser).

  A superuser satisfies all of this. pgbranch has only been tested with a superuser on a self-managed server; it has **not** been tested on managed services (RDS, Cloud SQL, and so on), whose "admin" roles are not real superusers.
- The only runtime dependency is [`pg`](https://www.npmjs.com/package/pg).

## Install

```sh
git clone https://github.com/milgupta/pgbranch.git
cd pgbranch
npm ci --omit=dev        # installs pg and its own dependencies, nothing else
node bin/pgbranch.js --help
```

From a checkout, `bin/pgbranch.js` runs the TypeScript sources directly (Node strips the types). To get a `pgbranch` command on your `PATH`, run `npm link` in the checkout. To produce plain JavaScript in `dist/`, run `npm ci && npm run build`.

## Quickstart

1. Create `pgbranch.config.json` (start from [`pgbranch.config.example.json`](pgbranch.config.example.json)):

   ```json
   {
     "source": "app_production",
     "template": "app_pgbranch_template",
     "prefix": "pgb_",
     "ttl": "7d",
     "rules": [
       { "column": "public.users.email", "strategy": "email" },
       { "column": "public.users.full_name", "strategy": "name" },
       { "column": "public.users.password_hash", "strategy": "constant", "value": "not-a-real-hash" },
       { "table": "public.sessions", "strategy": "truncate" }
     ]
   }
   ```

2. Put the secrets in the environment. They never go in the config file; pgbranch rejects a config that contains them.

   ```sh
   # A maintenance database on the same server as the source. Not the source itself.
   export PGBRANCH_ADMIN_URL='postgres://postgres:…@db.internal:5432/postgres'
   # Needed by the hash-based strategies. Keep it secret and keep it stable.
   export PGBRANCH_SALT="$(openssl rand -hex 32)"
   ```

3. See what your rules cover, then build the template:

   ```sh
   pgbranch audit       # which columns are covered, which look sensitive and are not
   pgbranch snapshot    # copy + anonymise + swap in as the template
   ```

4. Create, use and remove a branch database:

   ```sh
   pgbranch create pr-123                    # prints postgres://postgres:****@db.internal:5432/pgb_pr_123
   pgbranch create pr-123 --if-not-exists --show-password
   pgbranch list
   pgbranch delete pr-123
   pgbranch prune --older-than 7d --dry-run
   ```

## Commands

| Command | What it does |
| --- | --- |
| `pgbranch snapshot [--force-disconnect] [--no-vacuum] [--dry-run]` | Build or refresh the anonymised template from the source. `--dry-run` prints the SQL the rules compile to and connects to nothing. |
| `pgbranch audit [--output text\|json]` | List columns as covered, uncovered-but-suspicious, or ignored. Read-only. Exits 1 if `snapshot` would refuse to run. |
| `pgbranch create <name> [--if-not-exists \| --reset] [--show-password] [--output …]` | `CREATE DATABASE <prefix><name> TEMPLATE <template>` and print the URL. Fails if the branch exists unless one of the two flags is given. |
| `pgbranch url <name> [--show-password] [--output …]` | Print the URL of an existing branch. |
| `pgbranch list [--output text\|json]` | Database, name, size, creation time and age of every branch. |
| `pgbranch delete <name> [--if-exists]` | Drop a branch database. Sessions connected to *that* database are terminated. |
| `pgbranch prune [--older-than 7d] [--dry-run] [--output text\|json]` | Drop branches older than the given age (default: `ttl` from the config). |

Global options: `--config <path>` (default `./pgbranch.config.json`), `--quiet`, `--help`, `--version`.

Results go to stdout and progress messages to stderr. Exit codes: `0` success, `1` failure, `2` usage error.

**Branch names.** `<name>` is lower-cased and every run of characters outside `a-z0-9` becomes one underscore, so `pr-123` → `pgb_pr_123` and `Feature/Add Login!` → `pgb_feature_add_login`. Database names are limited to 63 bytes; a longer name is cut and given an 8-hex-digit hash suffix. Because of the sanitising, two different labels can map to the same database (`feature/a` and `feature-a`). The database name itself, as shown by `list`, is also accepted wherever a name is expected.

**Output formats** for `create` and `url`:

| `--output` | stdout |
| --- | --- |
| `text` (default) | the URL |
| `json` | `{"database": "...", "url": "...", "created": true, "reset": false}` |
| `env` | `PGBRANCH_DATABASE='...'` and `DATABASE_URL='...'` lines |
| `github` | writes `database`, `url` and `created` to `$GITHUB_OUTPUT`; prints only `::add-mask::` commands for the URL and the password |

The password is replaced by `****` in `text`, `json` and `env` unless you pass `--show-password`. `github` always carries the real URL, because a masked one would be useless to the next step, and registers it as a masked value so the runner redacts it from the logs.

## Configuration

`pgbranch.config.json` is plain JSON. It is validated on every run: unknown keys are errors (they are usually typos), and all problems are reported together with their location, for example `rules[2].column: expected "schema.table.column" but got "email" (1 part)`.

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `source` | yes | | Database to copy from. Never modified. |
| `template` | no | `<source>_pgbranch_template` | Name of the anonymised template database. pgbranch creates and replaces it. Must not be `postgres`, `template0`, `template1`, the source, or start with `prefix`. |
| `prefix` | no | `pgb_` | Prefix of every branch database. 2–20 characters of `a-z0-9_`, starting with a letter. If several projects share a server, give each its own prefix. |
| `adminUrlEnv` | no | `PGBRANCH_ADMIN_URL` | **Name** of the environment variable holding the admin connection string. |
| `saltEnv` | no | `PGBRANCH_SALT` | **Name** of the environment variable holding the salt (at least 16 characters). Required when a `hash`, `email`, `name` or `phone` rule exists. |
| `branchUrlEnv` | no | | Name of an environment variable with a base URL to use when *printing* branch URLs (different user, password, host, port or query string). Without it, printed URLs use the admin credentials. |
| `ttl` | no | | Default age for `pgbranch prune`, e.g. `"7d"`. Units: `s`, `m`, `h`, `d`, `w`. |
| `disableTriggers` | no | `false` | Run the rules with `session_replication_role = replica`: user triggers do not fire and foreign keys are not checked. Needed to hash both sides of a foreign key. Requires superuser. |
| `materializedViews` | no | `"refresh"` | `"refresh"` rebuilds every materialized view from the anonymised tables; `"empty"` leaves them without data. See [below](#materialized-views-and-planner-statistics). |
| `copySettings` | no | `[]` | Names of database-level settings (`ALTER DATABASE ... SET`) to copy from the source to every branch, e.g. `["search_path", "timezone"]`. See [below](#database-level-settings). |
| `rules` | no | `[]` | Anonymisation rules, applied in order. See below. |
| `safety.mustAnonymise` | no | `[]` | Columns (`schema.table.column`) that must have a rule, whatever they are called. |
| `safety.patterns` | no | `*email*`, `*password*`, `*passwd*`, `*ssn*`, `*token*`, `*secret*` | Name patterns that mark a column as suspicious. Setting this replaces the defaults. |
| `safety.allow` | no | `[]` | Columns or patterns that are fine without a rule. |

**Column and table references** are written `schema.table.column` and `schema.table`; the schema may be left out and defaults to `public`. Names are taken exactly as written, with no case folding (unlike SQL, `Users` means `"Users"`). A name containing a dot or a double quote is written in double quotes, with `""` for a quote: `public."odd.table"."say ""hi"""`.

Database names containing `?` or `#` are not supported, because they cannot be written in a connection URL that the `pg` driver will read back correctly.

### Database-level settings

`CREATE DATABASE ... TEMPLATE` does not copy what was set with `ALTER DATABASE ... SET`. If the source relies on that, for example for its `search_path`, queries that work there can fail or behave differently in a branch. List such settings in `copySettings`:

```json
{ "copySettings": ["search_path", "timezone", "app.default_tenant"] }
```

`pgbranch snapshot` stores them on the template, and `pgbranch create` puts them on each branch. Run `snapshot` again after changing the list or the source's settings.

- `snapshot` names the settings it finds on the source and does not copy. It never prints their values.
- They are opt-in because custom settings sometimes hold secrets, such as a signing key. A copied value is readable by anyone who can connect to the branch.
- A listed setting that the source does not have is an error, and so is one that the admin role may not set (for example `log_statement`, unless it is a superuser or was granted it).
- Settings for one role in one database (`ALTER ROLE ... IN DATABASE ... SET`) are not copied.

## Anonymisation strategies

Each rule compiles to exactly one SQL statement. All statements run in a single transaction inside the copy, never in the source. Value strategies leave `NULL`s as `NULL`. Print the exact SQL for your config with `pgbranch snapshot --dry-run`.

A rule on a column looks like `{ "column": "public.users.email", "strategy": "email" }`; `truncate` takes `"table"` instead. One rule per column.

| Strategy | Options | Result | Notes |
| --- | --- | --- | --- |
| `null` | | `NULL` | Fails on `NOT NULL` columns. |
| `constant` | `value` (string, number or boolean; required) | the value | Sent as a bind parameter and cast to the column's type by Postgres. |
| `hash` | `algorithm`: `"sha256"` (default) or `"md5"`; `length`: keep only the first N hex characters (8–64, or 8–32 for md5) | lower-case hex digest of `salt ‖ value` | Deterministic: equal inputs give equal outputs, so joins and uniqueness survive. Shortening the digest with `length` raises the chance of collisions. Text-like columns only. |
| `email` | `domain` (default `example.com`) | `user_<16 hex digits>@example.com` | The 16 digits are the start of the salted SHA-256 digest, so distinct addresses stay distinct (a collision needs two inputs sharing 64 bits of SHA-256) and the same address maps to the same fake address in every table. Compared exactly: `A@x.com` and `a@x.com` map to different addresses. |
| `name` | `kind`: `"full"` (default), `"first"` or `"last"` | e.g. `Rowan Penrose` | Picked from two built-in lists of 40 names using the salted digest. Deterministic, **not** unique: there are only 1,600 full names. |
| `phone` | | `+1555` followed by 7 digits | Derived from the salted digest. Deterministic, **not** guaranteed unique (10 million possible values). |
| `mask` | `keepLast` (default 4), `char` (default `*`) | `*******6789` | Keeps the last N characters and the length. A value of N characters or fewer is left **unchanged**; do not use it for short values. |
| `shuffle` | | another row's value | Redistributes the column's existing values among the rows at random. Every real value is still present, just attached to a different row; this is weak anonymisation, suitable for low-sensitivity columns such as a city. Not deterministic. Can fail on a column with a unique constraint. |
| `truncate` | `table` (required), `cascade`, `restartIdentity` (both default `false`) | empty table | `TRUNCATE TABLE`. With `cascade`, tables referencing it are emptied too. |
| `sql` | `expression` (required), `where` | `UPDATE t SET col = (expression) WHERE (where)` | Your own SQL expression; it may refer to other columns of the row. See the warning below. |

Things worth knowing:

- **The salt.** `hash`, `email`, `name` and `phone` mix in the salt from `saltEnv`. With the same salt, a refreshed snapshot produces the same fake values, so test fixtures and bookmarks keep working. With a different salt, everything changes. Anyone who has the salt can test guesses ("is `alice@example.org` in this table?") against the anonymised data, so treat it like a password.
- **Foreign keys.** Rewriting a column that other tables reference fails the foreign-key check unless the constraint is `ON UPDATE CASCADE`. To hash both sides consistently, add a `hash` rule for each side and set `"disableTriggers": true`.
- **Row-level security.** If policies apply to the admin role, Postgres would let an `UPDATE` skip the rows they hide and still report success, leaving real values in the template. pgbranch makes that an error, and the snapshot fails. Use a superuser or a role with `BYPASSRLS`. A table's owner is only affected if the table has `FORCE ROW LEVEL SECURITY`.
- **Triggers.** Unless `disableTriggers` is set, the rules fire the tables' `UPDATE` triggers. One that keeps a history writes the *old* values to its history table, so put the rules for such a table after the rules for the tables it records. If a table with a `truncate` rule has rows again once all rules have run, the snapshot fails; for other rules pgbranch cannot tell.
- **Bloat.** Every `UPDATE` leaves a dead copy of each rewritten row behind. After the rules have run, pgbranch runs `VACUUM (FULL)` on the tables it rewrote so that the dead rows are not copied into every branch. Skip this with `--no-vacuum`.
- **`sql` is trusted input.** The expression is pasted into the statement as SQL; that is its purpose. pgbranch sends every rule through the extended query protocol, which cannot carry more than one statement, so `1); DROP TABLE x; --` is rejected by the server. But a single expression can still call any function the admin role may call. Review changes to `sql` rules the way you review code.
- Everything else in a rule is treated as untrusted. Schema, table and column names are always emitted as quoted identifiers with embedded quotes doubled, names over 63 bytes are rejected rather than truncated, and values (`constant`'s value, the mask character, the e-mail domain, the salt) are bind parameters, not text in the statement. The test suite runs every strategy against tables whose names contain quotes, semicolons and comment markers.

### Materialized views and planner statistics

Postgres keeps copies of column values in two places that a rule on a table does not reach. If there is at least one rule, `snapshot` cleans both:

- **Materialized views** hold the rows they were built from. pgbranch refreshes every populated one from the anonymised tables, in dependency order and in the same transaction as the rules. If a refresh fails, so does the snapshot. Set `"materializedViews": "empty"` if refreshing is too slow or cannot work in the copy; the views then need a `REFRESH` in the branch before they can be queried. Consider it too for a view that reads a foreign table or `dblink`, since a refresh fetches the remote data again, unanonymised.
- **Planner statistics** include sampled values, which `pg_stats` shows to anyone who may read the column. pgbranch deletes the ones copied from the source and runs `ANALYZE` on the copy. Deleting them needs a superuser. Without one, `snapshot` prints a warning: `ANALYZE` still replaces them for tables that have rows, but not for tables a rule has emptied.

## The safety check and `pgbranch audit`

Before copying anything, `pgbranch snapshot` reads the list of columns in the source and refuses to continue if:

- a column whose name matches one of `safety.patterns` has no rule and is not covered by `safety.allow`;
- a column listed in `safety.mustAnonymise` has no rule (`safety.allow` cannot override this);
- a rule or a `mustAnonymise` entry refers to a table or column that does not exist (usually a typo or a renamed column).

A column counts as covered if it has a rule, or if its table has a `truncate` rule.

Patterns use `*` as a wildcard, ignore case, and are matched against the column name, `table.column` and `schema.table.column`. So `*email*` flags `contact_email` in any table, and `public.users.email_verified` in `safety.allow` exempts exactly that column.

`pgbranch audit` prints the same analysis without changing anything:

```
COVERED — rewritten by a rule (3)
  public.sessions.token       text  [table truncated]
  public.users.email          text  [rule: email]
  public.users.password_hash  text  [rule: constant]

UNCOVERED — look sensitive, no rule (snapshot will refuse to run) (1)
  public.api_keys.secret_key  text  [matches *secret*]

IGNORED — look sensitive, allowlisted in safety.allow (1)
  public.users.email_verified  boolean  [matches *email*, allowed by public.users.email_verified]

14 columns in total; 9 have no rule and match no sensitive pattern.
```

**This check is a tripwire, not a privacy guarantee.** It only looks at column names. It knows nothing about a column called `notes` that is full of phone numbers, about JSON documents, or about data that identifies people in combination. Use `safety.mustAnonymise` for columns you know are sensitive, and review `pgbranch audit` when the schema changes.

Partitions are covered by rules on their parent table and are not listed separately. Generated columns are not listed (they are recomputed from the columns they depend on). Views, materialized views and foreign tables are not examined; materialized views are [rebuilt from the anonymised tables](#materialized-views-and-planner-statistics).

## How copying works, and what it costs

pgbranch uses one mechanism for both steps: `CREATE DATABASE new TEMPLATE old`. Postgres copies the database's files on the server. This is simple and fast compared with dump and restore, and it has real constraints.

**What `snapshot` does**

1. Checks that the template (if it exists) is one pgbranch built, and runs the [safety check](#the-safety-check-and-pgbranch-audit).
2. `CREATE DATABASE <template>_pgbranch_new TEMPLATE <source>`.
3. Connects to that copy, runs all rules and refreshes the materialized views in one transaction, then vacuums the rewritten tables and replaces the planner statistics.
4. In a single transaction on the server: renames the previous template out of the way, renames the new copy to the template name, and marks it `IS_TEMPLATE true, ALLOW_CONNECTIONS false`.
5. Drops the previous template.

If anything fails before step 4 commits, the half-built copy is dropped and the previous template is left exactly as it was. The template name never points at a partially anonymised database.

**Limitations**

- **The source must have no other connections while it is copied.** Postgres refuses to copy a database that other sessions are connected to (it waits a few seconds for them to leave, then fails), and it blocks new connections to the source until the copy finishes. pgbranch reports this as *"the source database is being accessed by other users"* and stops. `--force-disconnect` terminates the other sessions first and retries a few times; that interrupts whoever was connected. **For a busy production database this means downtime for the length of the copy.** The practical approach is to make the *source* a database that nothing else uses, for example last night's backup restored on a separate server, and run pgbranch there.
- **Same server only.** The source, the template and every branch live in the same Postgres cluster, because `CREATE DATABASE ... TEMPLATE` cannot copy across servers. pgbranch does not do dump and restore.
- **Every copy is a full copy.** This is not copy-on-write. Creating a branch takes time and disk space proportional to the size of the template; a 50 GB template means 50 GB and a 50 GB file copy per pull request. Disk usage is roughly source + template + one template-sized copy per open branch, plus one more template-sized copy while a snapshot is being rebuilt. (PostgreSQL 18 has a `file_copy_method` setting that can clone files on some file systems. pgbranch does nothing to enable or rely on it, and it has not been tested with pgbranch.)
- **The template is closed to connections.** That is deliberate (it keeps `create` from failing because someone is connected), but it means you inspect the anonymised data by creating a branch, not by connecting to the template.
- **Creating a branch while the template is being swapped can fail** with a "template is in use" error. Retry.
- **Snapshot time** is the copy, plus rewriting every table that has a rule, plus `VACUUM FULL` of those tables, refreshing all materialized views, and one `ANALYZE` of the copy.
- **Not everything is copied.** `CREATE DATABASE` copies the contents of the database: schemas, tables, data, extensions, and privileges on objects inside it. Database-level settings (`ALTER DATABASE ... SET ...`) are copied only if you list them in [`copySettings`](#database-level-settings). It does not copy database-level grants (`GRANT CONNECT ON DATABASE ...`). A new database has Postgres's defaults, under which any role that can log in to the server can connect to it. Roles are shared by the whole server, so object ownership and grants inside a branch refer to the same roles as in the source.
- **Branch ages** come from the creation time that `pgbranch create` recorded, using the clock of the machine that ran it.
- **Only one snapshot at a time per template.** A second `pgbranch snapshot` for the same template fails immediately while the first is running (advisory lock in the admin connection's database).

## Safety guarantees

pgbranch drops and renames databases, so the rules for what it may touch are strict and are tested against a real server.

**pgbranch never drops, renames or reconfigures a database it did not create.** When it creates a database it writes a marker into the database's comment (`COMMENT ON DATABASE`): the text `pgbranch:` followed by JSON holding the kind (`branch`, `template` or `build`), the configured prefix, what it was copied from and when. Database comments are not copied by `CREATE DATABASE ... TEMPLATE`, so a database has the marker only if pgbranch put it there. The same marker is where `pgbranch list` gets names and creation times; there is no separate metadata table.

Every destructive operation goes through one function ([`src/guard.ts`](src/guard.ts)), which refuses unless all of the following hold:

- the target is not `postgres`, `template0` or `template1`;
- the target is not the configured source database, even if it somehow carries a marker;
- the target's comment is a well-formed pgbranch marker of the expected kind, written with the same `prefix` as the current config;
- for a branch: the name starts with the prefix, it is not the configured template, and it is not flagged as a template database.

It is the only place in the code that issues `DROP DATABASE`, and a test fails if that statement appears in any other source file.

Consequences:

- `delete`, `create --reset` and `prune` refuse a database that merely has the right prefix. `create --if-not-exists` refuses it too, rather than handing out the URL of a database it does not own. `pgbranch list` shows such databases on a separate "not managed by pgbranch" line.
- `snapshot` refuses to replace a template database that it did not build, and refuses to remove a foreign database that happens to have one of its temporary names (`<template>_pgbranch_new`, `<template>_pgbranch_old`).
- `create` refuses to copy from a template that `snapshot` did not build, since it might not be anonymised.
- The source is only ever read: one connection to list its columns, and the server-side copy. pgbranch does not write to it, comment on it or change its settings. The exception you opt into is `--force-disconnect`, which terminates other sessions connected to the source.
- `delete` and `--reset` use `DROP DATABASE ... WITH (FORCE)`, which ends sessions on that one database only.

What these guarantees do **not** cover:

- The marker is a comment. Anyone who can run `COMMENT ON DATABASE` can add or remove it. It protects against mistakes (a wrong prefix, a mistyped name, a stale config), not against someone with admin rights acting deliberately.
- The ownership check and the `DROP` are two statements. If another admin drops a branch and creates an unrelated database with the same name in the instant between them, the new database would be dropped. Give pgbranch a prefix nothing else uses.
- If the process is killed between creating a database and writing its marker, an unmarked database is left behind. pgbranch will then refuse to touch it and tell you to drop it by hand.

## GitHub Actions

[`examples/workflows/pgbranch.yml`](examples/workflows/pgbranch.yml) is a complete workflow. Copy it to `.github/workflows/` in the repository whose pull requests should get databases. It:

- on `opened`, `synchronize` and `reopened`: runs `pgbranch create "pr-<number>" --reset --output github`, then hands `DATABASE_URL` to your migration and test steps;
- on `closed`: runs `pgbranch delete "pr-<number>" --if-exists`;
- nightly: runs `pgbranch prune`, which catches databases whose pull request closed while the workflow was failing or disabled.

Setup:

1. Commit a `pgbranch.config.json` to the repository.
2. Add the repository secret `PGBRANCH_ADMIN_URL` (and `PGBRANCH_SALT` if a workflow runs `snapshot`).
3. Make sure the runner can reach the database server. GitHub-hosted runners can only reach servers exposed to the internet; otherwise use a self-hosted runner or a tunnel.
4. Check `PGBRANCH_REPOSITORY` and `PGBRANCH_REF` at the top of the workflow. They say where to fetch pgbranch from and which tag or commit to use; pin a tag or SHA you have reviewed.
5. Build the template once (`pgbranch snapshot`) before the first pull request, from a machine that has the salt.

How the workflow keeps the connection string out of sight:

- `--output github` writes the URL to `$GITHUB_OUTPUT` and prints only `::add-mask::` lines, which tell the runner to replace the URL and the password with `***` in all later log output.
- Later steps receive the URL through `env:` (`DATABASE_URL: ${{ steps.db.outputs.url }}`), not by interpolating it into a script.
- Nothing is posted to the pull request. The job summary shows the database *name* only.
- The jobs are skipped for pull requests from forks, which do not receive secrets.

Two things to keep in mind when you adapt it: do not `echo` the URL or write it to a file that gets uploaded as an artifact, and do not pass it between jobs as a job output (GitHub does not pass masked values between jobs; run `pgbranch url` in the job that needs it instead).

## Security notes

- **The admin connection string is powerful.** It can copy and drop databases and, in the usual setup, read the unanonymised source. Keep it in a secret store. pgbranch reads it only from the environment, never accepts it in the config file or on the command line, and does not include it in error messages (connection errors name the host and database only).
- **By default the URL that `create` prints contains the admin credentials.** Any code that receives it, including code from a pull request under test, can then reach every database on that server, including the source. To avoid that, create a less-privileged role and set `branchUrlEnv` to a URL with that role's credentials. pgbranch does not create roles or change grants for you: the role needs privileges on the objects in the source (object privileges are copied into each branch), and remember that a role that can log in can, by default, connect to any database on the server.
- **Prefer a separate server.** Because everything happens on one server, the least risky arrangement is a non-production Postgres server holding a restored copy of production as the *source*. Then nothing pgbranch or a pull request does can touch production, and the copy lock described above affects nobody.
- **Anonymisation is only as good as your rules.** pgbranch applies the rules you wrote and trips on suspicious column names. It does not detect personal data, and its output should not be treated as anonymous in a legal sense without your own review. `mask` and `shuffle` in particular keep real information.
- **The salt** must stay secret (see [above](#anonymisation-strategies)). It is passed to Postgres as a bind parameter, is not part of the SQL text, and is not printed by `--dry-run`.
- **`sql` rules run arbitrary expressions** with the admin role's privileges inside the copy. Protect the config file with code review.
- **TLS** is controlled by the connection string as usual, for example `?sslmode=require`.
- **Pull requests from forks.** The example workflow skips them. Do not switch it to `pull_request_target` to "fix" that without understanding that it would give untrusted code access to your secrets.

## Development

```sh
npm ci
npm run typecheck
npm test                 # unit + integration
npm run test:unit        # no database needed
```

`npm test` needs a real Postgres server, and gets one in either of two ways:

- If `PGBRANCH_TEST_ADMIN_URL` is set, the integration tests use that server (a superuser URL pointing at the `postgres` database). CI does this with a `postgres` service container. The tests create and drop databases whose names start with `pgbt_` and `t<8 hex digits>_`; use a throwaway server.
- Otherwise the test runner starts a temporary cluster with the [`embedded-postgres`](https://www.npmjs.com/package/embedded-postgres) dev dependency (it downloads Postgres binaries from npm), in a temporary directory, and stops and deletes it when the run ends.

The integration tests cover, against a real server: that the source is unchanged after a snapshot; that the template is anonymised, deterministic for a given salt and unique-preserving; create, `--if-not-exists`, `--reset`, list, delete and prune; refusal to touch foreign databases, the source, the template and system databases; the uncovered-sensitive-column failure; a failing rule leaving the previous template intact; and injection attempts through hostile identifiers.

The suite has been run on macOS (arm64) against PostgreSQL 18.7, 17.5, 16.16 and 14.25, using `embedded-postgres` builds of those versions, and passed on each. CI runs it on Linux against the `postgres:13`, `postgres:14`, `postgres:16` and `postgres:18` images.

Source layout:

| File | Purpose |
| --- | --- |
| `src/config.ts` | Config loading and validation; reading secrets from the environment |
| `src/identifiers.ts` | Identifier and literal quoting, reference parsing, branch name sanitising |
| `src/anonymise.ts` | Rules → SQL statements |
| `src/audit.ts` | Column coverage analysis |
| `src/metadata.ts`, `src/guard.ts` | The ownership marker and the rule for what may be dropped |
| `src/snapshot.ts` | Building and swapping the template |
| `src/derived.ts` | Materialized views and planner statistics |
| `src/branches.ts` | create, url, list, delete, prune |
| `src/settings.ts` | Copying database-level settings |
| `src/output.ts`, `src/cli.ts` | Output formats and the command line |

## License

[MIT](LICENSE) © 2026 Milan Gupta
