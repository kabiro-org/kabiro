import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import postgres from "postgres";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { ownedPostgresServer } from "../fixtures/postgres-server";

test("pinned Linux backup exec preserves writer stdin and isolates watchdog descriptors", async () => {
  const id = crypto.randomUUID();
  const name = `kabiro-backup-stdin-${id}`;
  const input = Buffer.concat([
    Buffer.from("PGDMP\0"),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  ]);
  const label = "kabiro.backup-stdin-proof";
  const errors: unknown[] = [];
  function cleanup() {
    const inspect = Bun.spawnSync(["docker", "inspect", name], { stdout: "pipe", stderr: "pipe" });
    if (inspect.exitCode === 0) {
      const [container] = JSON.parse(inspect.stdout.toString());
      if (container?.Config?.Labels?.[label] !== id)
        throw new Error("Backup stdin fixture ownership changed; container was not removed");
      const remove = Bun.spawnSync(["docker", "rm", "--force", name], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (remove.exitCode !== 0) throw new Error("Owned backup stdin fixture cleanup failed");
    } else if (!/no such (object|container):/i.test(inspect.stderr.toString()))
      throw new Error("Backup stdin fixture cleanup could not be confirmed");
  }
  try {
    const child = Bun.spawn(
      [
        "docker",
        "run",
        "--rm",
        "--interactive",
        "--name",
        name,
        "--label",
        `${label}=${id}`,
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--user",
        "1000:1000",
        "--pids-limit",
        "32",
        "--cpus",
        "0.25",
        "--memory",
        "32m",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=8m,uid=1000,gid=1000",
        "--mount",
        `type=bind,src=${resolve("deploy/helm/kabiro/files/backup")},dst=/scripts,readonly`,
        "--entrypoint",
        "sh",
        imagePins.rclone,
        "-c",
        `set -eu
       exec 9>/tmp/writer.lock
       flock -n 9
       cat > /tmp/input
       sh /scripts/run.sh exec binary-input sh -c 'test -e /proc/self/fd/9; cat' < /tmp/input
       sh /scripts/run.sh exec watchdog-fds sh -c 'touch /tmp/ready; while ! test -f /tmp/release; do sleep 0.02; done' > /tmp/output 2> /tmp/diagnostics &
       call=$!
       timer=''
       n=0
       while [ -z "$timer" ]; do
         n=$((n + 1)); test "$n" -lt 200
         for pid in $(cat "/proc/$call/task/$call/children"); do
           case "$(tr '\\0' ' ' < "/proc/$pid/cmdline")" in
             *'sleep "$1"; kill -USR1 "$2"'*) timer=$pid ;;
           esac
         done
         [ -n "$timer" ] || sleep 0.02
       done
       test ! -e "/proc/$timer/fd/9"
       test "$(readlink "/proc/$timer/fd/1")" = /dev/null
       test "$(readlink "/proc/$timer/fd/2")" = /dev/null
       touch /tmp/release
       wait "$call"`,
      ],
      { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe", timeout: 15_000 },
    );
    const [code, output, diagnostics] = await Promise.all([
      child.exited,
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(Buffer.from(output)).toEqual(input);
    expect(diagnostics).toContain("Backup exec binary-input exited with status 0");
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Pinned backup stdin proof failed");
}, 20_000);

test("Forgejo PostgreSQL backup dumps and restores forgejo.dump cleanly via pg_dump/pg_restore", async () => {
  const script = await readFile("deploy/helm/kabiro/files/backup/forgejo.sh", "utf8");
  expect(script).toContain(
    "pg_dump --format=custom --no-password --username=kabiro --dbname=forgejo",
  );
  expect(script).toContain("pg_restore --list > /dev/null");
  expect(script).not.toContain("forgejo.sqlite3");
  expect(script).not.toContain("kabiro-sqlite");

  const server = await ownedPostgresServer();
  const container = `kabiro-test-postgres-${server.identity.owner}`;
  const admin = postgres(server.identity.url, { max: 1 });
  const forgejoUrl = new URL(server.identity.url);
  forgejoUrl.pathname = "/forgejo";
  const restoreUrl = new URL(server.identity.url);
  restoreUrl.pathname = "/forgejo_restore";
  const forgejoDb = postgres(forgejoUrl.toString(), { max: 1 });
  const restoreDb = postgres(restoreUrl.toString(), { max: 1 });
  try {
    await admin.unsafe("CREATE DATABASE forgejo");
    await admin.unsafe("CREATE DATABASE forgejo_restore");
    await forgejoDb.unsafe(`
      CREATE TABLE forgejo_version(id integer PRIMARY KEY, version integer NOT NULL);
      INSERT INTO forgejo_version VALUES (1, 42);
      CREATE TABLE forgejo_migration(id text PRIMARY KEY, created bigint NOT NULL);
      INSERT INTO forgejo_migration VALUES ('original-migration', 1700000000);
      CREATE TABLE repository_sentinel(id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO repository_sentinel VALUES (1, 'preserved-across-pg-dump');
    `);

    const dumpProc = Bun.spawn(
      [
        "docker",
        "exec",
        container,
        "sh",
        "-c",
        'export PGPASSWORD="$POSTGRES_PASSWORD"\nexec pg_dump --format=custom --no-password --username=kabiro --dbname=forgejo',
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    const [dumpCode, dumpBytes, dumpErr] = await Promise.all([
      dumpProc.exited,
      new Response(dumpProc.stdout).arrayBuffer(),
      new Response(dumpProc.stderr).text(),
    ]);
    expect({ code: dumpCode, stderr: dumpErr }).toEqual({ code: 0, stderr: "" });
    const dumpBuffer = new Uint8Array(dumpBytes);
    expect(dumpBuffer.byteLength).toBeGreaterThan(0);

    // Run the exact pg_restore --list stdin validation pipeline from forgejo.sh.
    const listProc = Bun.spawn(
      [
        "docker",
        "exec",
        "-i",
        container,
        "sh",
        "-c",
        'pg_restore --list > /dev/null\nstatus=$?\ncat > /dev/null || exit 1\nexit "$status"',
      ],
      { stdin: new Blob([dumpBuffer]), stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    const [listCode, listErr] = await Promise.all([
      listProc.exited,
      new Response(listProc.stderr).text(),
    ]);
    expect({ code: listCode, stderr: listErr }).toEqual({ code: 0, stderr: "" });

    // Restore into a fresh database and verify all tables and rows survive round-trip.
    const restoreProc = Bun.spawn(
      [
        "docker",
        "exec",
        "-i",
        container,
        "sh",
        "-c",
        'export PGPASSWORD="$POSTGRES_PASSWORD"\nexec pg_restore --no-password --username=kabiro --dbname=forgejo_restore --no-owner --no-acl',
      ],
      { stdin: new Blob([dumpBuffer]), stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    const [restoreCode, restoreErr] = await Promise.all([
      restoreProc.exited,
      new Response(restoreProc.stderr).text(),
    ]);
    expect({ code: restoreCode, stderr: restoreErr }).toEqual({ code: 0, stderr: "" });

    expect([...(await restoreDb`SELECT id, version FROM forgejo_version`)]).toEqual([
      { id: 1, version: 42 },
    ]);
    expect([...(await restoreDb`SELECT id, created FROM forgejo_migration`)]).toEqual([
      { id: "original-migration", created: "1700000000" },
    ]);
    expect([...(await restoreDb`SELECT id, value FROM repository_sentinel`)]).toEqual([
      { id: 1, value: "preserved-across-pg-dump" },
    ]);
  } finally {
    await Promise.all([
      restoreDb.end({ timeout: 2 }).catch(() => {}),
      forgejoDb.end({ timeout: 2 }).catch(() => {}),
      admin.end({ timeout: 2 }).catch(() => {}),
    ]);
    await server.dispose();
  }
}, 60_000);
