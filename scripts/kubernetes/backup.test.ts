import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const source = "deploy/helm/kabiro";
const evidence = resolve(".kabiro/test-results/backup-serialization");
const firstSet = "20261115T100000Z";
const secondSet = "20261115T100001Z";
const pipefailShell = Bun.which("ash") ?? Bun.which("bash") ?? "sh";
const set = (s: string) => s.split(" ").flatMap((p) => ["--set", p]);

async function renderBackup(extra: string[] = []) {
  const defaults = set(
    "image=registry.example/kabiro:fixture development=true publicURL=http://127.0.0.1:58000 forgejoPublicURL=https://git.example.com substrate.workspaceConfigurationSecret=native-workspaces substrate.provisionerTokenSecret=native-provisioner",
  );
  const child = Bun.spawn(["helm", "template", "portable", source, ...defaults, ...extra], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return parseAllDocuments(stdout)
    .map((d) => d.toJSON())
    .find((r) => r.kind === "CronJob");
}

const rendered = renderBackup();
const entrypoints = rendered.then((cron) => {
  const pod = cron.spec.jobTemplate.spec.template.spec;
  return [...pod.initContainers, ...pod.containers]
    .map((c) => c.command as string[])
    .filter((cmd) => cmd[0] === "sh" && cmd[1]?.startsWith("/scripts/"))
    .map((cmd) => cmd[1] as string);
});

async function until(check: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error("backup fixture did not reach its checkpoint");
    await Bun.sleep(10);
  }
}

const expectProcessGone = (pid: number) =>
  until(async () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 1_500);

async function fixture() {
  await mkdir(evidence, { recursive: true });
  const root = await mkdtemp(`${evidence}/test-`);
  const [backup, scripts, bin] = ["backup", "scripts", "bin"].map((d) => `${root}/${d}`) as [
    string,
    string,
    string,
  ];
  for (const dir of [
    backup,
    scripts,
    bin,
    `${root}/state/openbao`,
    `${root}/openbao-login`,
    `${root}/tmp`,
    `${root}/tools`,
  ])
    await mkdir(dir, { recursive: true });
  await writeFile(`${root}/state/openbao/bootstrap.json`, "{}");
  await writeFile(`${root}/openbao-login/role-id`, "fixture-role-id");
  await writeFile(`${root}/openbao-login/secret-id`, "fixture-credential");
  for (const name of await readdir(`${source}/files/backup`)) {
    const text = await readFile(`${source}/files/backup/${name}`, "utf8");
    const rewritten = text.replace(
      /\/scripts\/|\/backup(?=["/\s])|\/state(?=["/\s])|\/tmp\/|\/tools\/|\/openbao-login\/|\/openbao-token\//g,
      (p) => (p === "/scripts/" ? `${scripts}/` : `${root}${p}`),
    );
    await writeFile(`${scripts}/${name}`, rewritten);
  }
  const cmds = (await entrypoints).map((p) => p.replace("/scripts/", `${scripts}/`));
  const entryScript = cmds
    .map(
      (p, i) =>
        `${i === cmds.length - 1 ? "exec " : ""}sh '${p}'${i === cmds.length - 1 ? "" : " || exit $?"}`,
    )
    .join("\n");
  await writeFile(`${root}/entry.sh`, entryScript);
  const execBin = (name: string, text: string) =>
    writeFile(`${bin}/${name}`, text, { mode: 0o755 });
  await execBin("date", '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_SET"\n');
  await execBin(
    "sh",
    `#!/bin/sh\nif [ "\${1:-}" = '${scripts}/run.sh' ] && [ "\${2:-}" = exec ]; then export FIXTURE_EXEC_PHASE="$3"; fi\nexec /bin/sh "$@"\n`,
  );
  if (!Bun.which("flock"))
    await execBin(
      "flock",
      `#!/usr/bin/env python3\nimport fcntl, sys\ntry: fcntl.flock(int(sys.argv[-1]), fcntl.LOCK_EX | (fcntl.LOCK_NB if "-n" in sys.argv else 0))\nexcept BlockingIOError: sys.exit(1)\n`,
    );
  if (!Bun.which("setsid"))
    await execBin(
      "setsid",
      "#!/usr/bin/env python3\nimport os, sys\nos.setsid()\nos.execvp(sys.argv[1], sys.argv[1:])\n",
    );
  const sleep = Bun.which("sleep");
  if (!sleep) throw new Error("The backup fixture requires sleep");
  await writeFile(`${root}/watchdog-owner`, "");
  await execBin(
    "sleep",
    `#!/bin/sh
case "$1" in 0|*.*) exec '${sleep}' "$@" ;; esac
exec 7>"$FIXTURE/watchdog-owner"
printf '%s\\n' "$$" >> "$FIXTURE/watchdogs.pid"
if [ -n "\${FIXTURE_TIMEOUT_PHASE:-}" ] && [ "\${FIXTURE_EXEC_PHASE:-}" = "$FIXTURE_TIMEOUT_PHASE" ]; then
  printf '%s %s\\n' "$$" "$1" >> "$FIXTURE/$FIXTURE_ID.timeouts"
  while [ ! -f "$FIXTURE/$FIXTURE_ID.timeout.$$" ] && [ ! -f "$FIXTURE/$FIXTURE_ID.release" ]; do '${sleep}' 0.02; done
  exit 0
fi
[ "\${DETACH_WATCHDOG:-0}" = 1 ] && exec setsid '${sleep}' "$@"
exec '${sleep}' "$@"
`,
  );
  await writeFile(`${root}/tmp/forgejo-db.sql`, "fixture forgejo database");
  await writeFile(`${root}/tmp/forgejo.sqlite3`, "fixture full SQLite snapshot");
  await writeFile(`${root}/tmp/app.ini`, "fixture original configuration");
  await writeFile(`${root}/tmp/meta.json`, "{}");
  await writeFile(
    `${root}/tools/kabiro-sqlite`,
    `#!/bin/sh\nfor last do :; done\ncase "$last" in ".backup "*) printf snapshot > "\${last#.backup }" ;; *journal_mode*) printf delete ;; *integrity_check*) printf ok ;; *foreign_key_check*) ;; *) exit 2 ;; esac\n`,
    { mode: 0o755 },
  );
  for (const [out, files] of [
    ["forgejo.tar.gz", ["forgejo-db.sql", "forgejo.sqlite3", "app.ini"]],
    ["snapshot.tar.gz", ["meta.json"]],
  ] as const) {
    const res = Bun.spawnSync(["tar", "-C", `${root}/tmp`, "-czf", `${root}/${out}`, ...files]);
    if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  }
  await execBin(
    "kubectl",
    `#!/bin/sh
container=''
while [ "$1" != -- ]; do [ "$1" = --container ] && { container=$2; shift; }; shift; done
shift
printf '%s\\n' "$*" >> "$FIXTURE/kubectl.calls"
stall_exec() {
  echo closed > "$FIXTURE/$FIXTURE_ID.exec-bytes-ended"
  exec 1>&- 2>&-
  trap '' TERM
  sh -c 'trap "" TERM; echo "$$" >> "$FIXTURE/$FIXTURE_ID.exec-descendant.pid"; while [ ! -f "$FIXTURE/$FIXTURE_ID.release" ]; do sleep 0.02; done' &
  wait
}
if [ "$container" = postgres ]; then
  case "$*" in *'exec pg_dump '*) phase=postgres.dump ;; *'pg_restore --list'*) phase=postgres.validate ;; *'exec psql '*) phase=postgres.orphans ;; *) exit 2 ;; esac
  if [ "\${STALL_EXEC_PHASE:-}" = "$phase" ]; then POSTGRES_PASSWORD=fixture-postgres-password "$@" || exit $?; stall_exec; exit 0; fi
  if [ "$phase" = postgres.validate ] && [ "\${REQUIRE_VALIDATION_EOF:-0}" = 1 ]; then
    POSTGRES_PASSWORD=fixture-postgres-password "$@"; status=$?
    [ -n "$(cat)" ] && { echo "CONTROL validation left unread input; exec completion is unconfirmed" >&2; exit 124; }
    exit "$status"
  fi
  POSTGRES_PASSWORD=fixture-postgres-password exec "$@"
fi
case "$1" in
  sh)
    printf '%s' "$3" > "$FIXTURE/remote.sh"
    if [ "\${FAIL_FORGEJO:-0}" = 1 ]; then printf invalid; else cat "$FIXTURE/forgejo.tar.gz"; fi
    if [ "\${STALL_EXEC_PHASE:-}" = forgejo.dump ]; then stall_exec; fi ;;
  *) exit 2 ;;
esac
`,
  );
  await execBin(
    "pg_dump",
    `#!/bin/sh\n[ "$PGPASSWORD" = fixture-postgres-password ] || exit 2\n[ "\${FAIL_POSTGRES:-0}" = 0 ] || exit 1\nprintf 'fixture postgres dump'\n`,
  );
  await execBin(
    "pg_restore",
    `#!/bin/sh\nif [ "\${EARLY_RESTORE_READER:-0}" = 1 ]; then dd bs=1 count=5 of=/dev/null 2>/dev/null; [ "\${FAIL_POSTGRES_RESTORE:-0}" = 0 ]; exit $?; fi\n[ "\${FAIL_POSTGRES_RESTORE:-0}" = 0 ] && [ "$(cat)" = 'fixture postgres dump' ]\n`,
  );
  await execBin(
    "psql",
    `#!/bin/sh\n[ "$PGPASSWORD" = fixture-postgres-password ] || exit 2\ncat > /dev/null\nprintf 'foreign_key|kabiro.child|1\\n'\n`,
  );
  await execBin(
    "rclone",
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE/rclone.calls"
if [ "\${FIXTURE_BLOCK:-}" = "$1" ]; then
  echo "$$" > "$FIXTURE/$FIXTURE_ID.writer.pid"
  trap 'echo terminated > "$FIXTURE/$FIXTURE_ID.terminated"; exit 143' TERM
  echo "CONTROL blocked $1"
  while [ ! -f "$FIXTURE/$FIXTURE_ID.release" ]; do sleep 0.02; done
fi
case "$1" in
  sync) mkdir -p "$3"; printf object > "$3/object"; while [ "$1" != --backup-dir ]; do shift; done; mkdir -p "$2"; printf prior > "$2/prior-object" ;;
  copy) [ "\${FAIL_REMOTE:-0}" = 0 ] || exit 1 ;;
esac
`,
  );
  await execBin(
    "bao",
    `#!/bin/sh\ncase "$1" in write) printf fixture-login-token ;; token) exit 0 ;; operator) cp "$FIXTURE/snapshot.tar.gz" "$5" ;; *) exit 2 ;; esac\n`,
  );

  const children: Array<{
    child: Pick<Bun.Subprocess, "exitCode" | "exited" | "kill">;
    result: Promise<[number, string, string]>;
  }> = [];
  function start(
    id: string,
    extra: Record<string, string> = {},
    command?: string[],
    input?: string,
  ) {
    const child = Bun.spawn(command ?? ["sh", `${root}/entry.sh`], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env["PATH"]}`,
        FIXTURE: root,
        FIXTURE_ID: id,
        FIXTURE_SET: id === "first" ? firstSet : secondSet,
        BACKUP_POD_UID: `uid-${id}`,
        BACKUP_NAMESPACE: "fixture",
        POSTGRES_POD: "portable-postgres-0",
        FORGEJO_POD: "portable-forgejo-0",
        BACKUP_RETENTION: "1",
        BACKUP_REMOTE: "offsite:fixture",
        BACKUP_RETRY_SECONDS: "0",
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
      stdin: input === undefined ? "ignore" : new Blob([input]),
    });
    let output = "";
    const checkpoint = Promise.withResolvers<void>();
    void checkpoint.promise.catch(() => {});
    const marker = `CONTROL blocked ${extra["FIXTURE_BLOCK"]}\n`;
    const stdout = (async () => {
      const dec = new TextDecoder();
      for await (const chunk of child.stdout) {
        output += dec.decode(chunk, { stream: true });
        if (output.includes(marker)) checkpoint.resolve();
      }
      return output;
    })();
    const result = Promise.all([child.exited, stdout, new Response(child.stderr).text()]);
    void result.then(
      ([c, out, err]) =>
        checkpoint.reject(new Error(`backup exited before checkpoint: ${c}\n${out}\n${err}`)),
      checkpoint.reject,
    );
    const running = { child, result, blocked: () => checkpoint.promise };
    children.push(running);
    return running;
  }

  const exists = (path: string) => Bun.file(`${backup}/${path}`).exists();
  const release = (id: string) => writeFile(`${root}/${id}.release`, "");
  async function execTimeout(id: string, attempt: number) {
    const [timers, descendants] = [`${root}/${id}.timeouts`, `${root}/${id}.exec-descendant.pid`];
    await until(async () => {
      if (!(await Bun.file(timers).exists()) || !(await Bun.file(descendants).exists()))
        return false;
      const tLines = (await readFile(timers, "utf8")).trim().split("\n").length;
      const dLines = (await readFile(descendants, "utf8")).trim().split("\n").length;
      return tLines >= attempt && dLines >= attempt;
    });
    const record = (await readFile(timers, "utf8")).trim().split("\n")[attempt - 1];
    if (!record) throw new Error("Missing owned exec timeout");
    const [pid, seconds] = record.split(" ");
    if (!pid || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 1)
      throw new Error("Invalid owned exec timeout PID");
    return { seconds, expire: () => writeFile(`${root}/${id}.timeout.${pid}`, "") };
  }
  const unlocked = async () => {
    const res = await start("probe", {}, ["sh", "-c", `exec 9>>'${backup}/.lock'; flock 9`]).result;
    expect(res[0]).toBe(0);
  };
  async function stopWatchdogs() {
    const journal = Bun.file(`${root}/watchdogs.pid`);
    if (!(await journal.exists())) return;
    for (const pid of new Set((await journal.text()).trim().split("\n").map(Number))) {
      if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid owned watchdog PID");
      try {
        process.kill(pid, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH") continue;
        throw e;
      }
      const lsofArgs = ["-b", "-w", "-n", "-P", "-a", "-p", String(pid), "-d", "7", "-Fn"];
      const owned =
        process.platform === "linux"
          ? (await readlink(`/proc/${pid}/fd/7`).catch(() => "")) === `${root}/watchdog-owner`
          : Bun.spawnSync(["lsof", ...lsofArgs])
              .stdout.toString()
              .split("\n")
              .includes(`n${root}/watchdog-owner`);
      if (owned) process.kill(pid, "SIGKILL");
    }
  }
  return {
    root,
    backup,
    scripts,
    bin,
    start,
    exists,
    release,
    execTimeout,
    unlocked,
    current: () => readFile(`${backup}/.current`, "utf8"),
    rcloneCalls: () => readFile(`${root}/rclone.calls`, "utf8"),
    kubectlCalls: () => readFile(`${root}/kubectl.calls`, "utf8"),
    async expectSet(spec: string, set = firstSet) {
      for (const token of spec.split(" ").filter(Boolean)) {
        const absent = token.startsWith("!");
        const name = absent ? token.slice(1) : token;
        expect(await exists(`${set}/${name}`)).toBe(!absent);
      }
    },
    async close() {
      await Promise.all(["first", "second"].map(release));
      for (const r of children) if (r.child.exitCode === null) r.child.kill("SIGTERM");
      await Promise.all(children.map((r) => r.child.exited));
      await stopWatchdogs();
      await Promise.all(children.map((r) => r.result));
      await unlocked();
      await rm(root, { recursive: true, force: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function withFixture(fn: (f: Fixture) => Promise<void>) {
  const f = await fixture();
  try {
    await fn(f);
  } finally {
    await f.close();
  }
}

test("an orphaned exec watchdog cannot retain the writer lock or output streams", async () => {
  const f = await fixture();
  const unrelated = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    const cmd = `exec 9>>'${f.backup}/.lock'\nflock -n 9\nexec sh '${f.scripts}/run.sh' exec watchdog-isolation sh -c 'while [ ! -f "$FIXTURE/first.release" ]; do sleep 0.02; done'`;
    const first = f.start("first", { DETACH_WATCHDOG: "1" }, ["sh", "-c", cmd]);
    await until(() => Bun.file(`${f.root}/watchdogs.pid`).exists());
    await f.release("first");
    const outcome = await Promise.race([first.result, Bun.sleep(750).then(() => null)]);
    const probe = await f.start("probe", {}, [
      "sh",
      "-c",
      `exec 9>>'${f.backup}/.lock'; flock -n 9`,
    ]).result;
    expect(outcome?.[0] ?? null).toBe(0);
    expect(probe[0]).toBe(0);
  } finally {
    try {
      await f.close();
      expect(() => process.kill(unrelated.pid, 0)).not.toThrow();
    } finally {
      unrelated.kill("SIGKILL");
      await unrelated.exited;
    }
  }
}, 10_000);

test.each(["sync", "copy"])(
  "overlapping backup entry cannot change .current or objects during %s",
  (phase) =>
    withFixture(async (f) => {
      await mkdir(`${f.backup}/objects`);
      await writeFile(`${f.backup}/objects/object`, "retained object");
      const first = f.start("first", { FIXTURE_BLOCK: phase });
      await first.blocked();
      expect(first.child.exitCode).toBeNull();
      const objects = await readFile(`${f.backup}/objects/object`, "utf8");
      const calls = await f.rcloneCalls();
      const sets = await readdir(f.backup);
      const second = await f.start("second").result;
      expect(first.child.exitCode).toBeNull();
      expect(await f.current()).toBe(firstSet);
      expect(await readFile(`${f.backup}/objects/object`, "utf8")).toBe(objects);
      expect(await f.rcloneCalls()).toBe(calls);
      expect(await readdir(f.backup)).toEqual(sets);
      expect(second[0]).not.toBe(0);
      expect(second[2]).toContain("Another backup holds");
      expect(await f.exists(`${secondSet}/COMPLETE`)).toBe(false);
      await f.release("first");
      expect((await first.result)[0]).toBe(0);
      expect(await f.exists(`${firstSet}/COMPLETE`)).toBe(true);
    }),
  15_000,
);

test("surviving local child holds lock after SIGKILL; runner SIGTERM stops cleanly without upload", async () => {
  await withFixture(async (f) => {
    const first = f.start("first", { FIXTURE_BLOCK: "sync" });
    await first.blocked();
    const writer = Number(await readFile(`${f.root}/first.writer.pid`, "utf8"));
    first.child.kill("SIGKILL");
    await first.child.exited;
    expect(() => process.kill(writer, 0)).not.toThrow();
    expect((await f.start("second").result)[0]).not.toBe(0);
    expect(await f.current()).toBe(firstSet);
    await f.release("first");
    await first.result;
    await f.unlocked();
    expect(await f.exists(`${firstSet}/COMPLETE`)).toBe(false);
    expect((await f.start("second").result)[0]).toBe(0);
  });

  await withFixture(async (f) => {
    const first = f.start("first", { FIXTURE_BLOCK: "sync" });
    await first.blocked();
    first.child.kill("SIGTERM");
    expect((await first.result)[0]).toBe(143);
    expect(await Bun.file(`${f.root}/first.terminated`).exists()).toBe(true);
    expect(await f.exists(`${firstSet}/COMPLETE`)).toBe(false);
    expect(await f.rcloneCalls()).not.toContain("copy ");
    await f.unlocked();
  });
}, 20_000);

test.each([false, true])(
  "validation drains early-reader stdin without hiding pg_restore failure=%p",
  (fail) =>
    withFixture(async (f) => {
      const env = {
        REQUIRE_VALIDATION_EOF: "1",
        EARLY_RESTORE_READER: "1",
        FAIL_POSTGRES_RESTORE: fail ? "1" : "0",
      };
      const [code, , diagnostics] = await f.start("first", env).result;
      expect(diagnostics).not.toContain("CONTROL validation left unread input");
      expect(code === 0).toBe(!fail);
      await f.expectSet(
        fail ? "!postgres.ok postgres.failed !COMPLETE" : "postgres.ok !postgres.failed COMPLETE",
      );
      await f.unlocked();
    }),
  10_000,
);

test.each([
  ["postgres.dump", "postgres", 5],
  ["postgres.validate", "postgres", 5],
  ["postgres.orphans", "postgres", 1],
  ["forgejo.dump", "forgejo", 3],
] as const)(
  "closed %s bytes without exec completion terminate owned descendants and fail closed",
  async (phase, step, attempts) => {
    const unrelated = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await withFixture(async (f) => {
        const env = {
          STALL_EXEC_PHASE: phase,
          FIXTURE_TIMEOUT_PHASE: phase,
          BACKUP_EXEC_TIMEOUT_SECONDS: "1",
        };
        const first = f.start("first", env);
        await until(() => Bun.file(`${f.root}/first.exec-descendant.pid`).exists());
        const completion = Promise.race([first.result, Bun.sleep(8_500).then(() => null)]);
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          const timeout = await f.execTimeout("first", attempt);
          expect(timeout.seconds).toBe("1");
          expect(first.child.exitCode).toBeNull();
          expect(await Bun.file(`${f.root}/first.exec-bytes-ended`).exists()).toBe(true);
          await timeout.expire();
        }
        const outcome = await completion;
        expect(outcome).not.toBeNull();
        expect(outcome?.[0]).not.toBe(0);
        const descendants = (await readFile(`${f.root}/first.exec-descendant.pid`, "utf8"))
          .trim()
          .split("\n")
          .map(Number);
        expect(descendants).toHaveLength(attempts);
        for (const d of descendants) await expectProcessGone(d);
        expect(() => process.kill(unrelated.pid, 0)).not.toThrow();
        expect(outcome?.[2]).toContain(`Backup exec ${phase} timed out after 1s`);
        if (attempts > 1)
          expect(outcome?.[2]).toContain(`Attempt ${attempts - 1} of ${attempts} failed`);
        await f.expectSet(`${step}.failed !${step}.ok state.tar.gz !COMPLETE`);
        if (phase === "postgres.dump" || phase === "postgres.validate") {
          expect(await f.exists(`${firstSet}/postgres.dump`)).toBe(false);
          expect(await readFile(`${f.backup}/${firstSet}/postgres.dump.part`, "utf8")).toBe(
            "fixture postgres dump",
          );
        }
        if (step === "postgres") expect(await f.exists(`${firstSet}/forgejo.tar.gz`)).toBe(true);
        expect(await f.rcloneCalls()).not.toContain("copy ");
        await f.unlocked();
      });
    } finally {
      unrelated.kill("SIGKILL");
      await unrelated.exited;
    }
  },
  15_000,
);

test("real exec deadline, larger deadline, and runner cancellation on TERM-ignoring descendants", async () => {
  await withFixture(async (f) => {
    const started = performance.now();
    const cmd = `exec 9>>'${f.backup}/.lock'\nflock -n 9\nexec sh '${f.scripts}/run.sh' exec real-deadline sh -c 'exec 1>&- 2>&-; trap "" TERM; echo "$$" > "$FIXTURE/first.exec-descendant.pid"; while [ ! -f "$FIXTURE/first.release" ]; do sleep 0.02; done'`;
    const first = f.start("first", { BACKUP_EXEC_TIMEOUT_SECONDS: "1" }, ["sh", "-c", cmd]);
    await until(() => Bun.file(`${f.root}/first.exec-descendant.pid`).exists());
    expect(first.child.exitCode).toBeNull();
    const outcome = await Promise.race([first.result, Bun.sleep(8_500).then(() => null)]);
    expect(outcome?.[0]).toBe(124);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(outcome?.[2]).toContain("Backup exec real-deadline timed out after 1s");
    await expectProcessGone(Number(await readFile(`${f.root}/first.exec-descendant.pid`, "utf8")));
    await f.unlocked();
  });

  await withFixture(async (f) => {
    const first = f.start("first", {
      STALL_EXEC_PHASE: "postgres.dump",
      BACKUP_EXEC_TIMEOUT_SECONDS: "3",
    });
    await until(() => Bun.file(`${f.root}/first.exec-descendant.pid`).exists());
    await Bun.sleep(1_100);
    expect(await f.exists(`${firstSet}/COMPLETE`)).toBe(false);
    await f.release("first");
    const [code, , stderr] = await first.result;
    expect(code).toBe(0);
    expect(stderr).toContain("Backup exec postgres.dump started; deadline 3s");
    expect(stderr).toContain("Backup exec postgres.dump exited with status 0");
    expect(await f.exists(`${firstSet}/COMPLETE`)).toBe(true);
    await f.unlocked();
  });

  await withFixture(async (f) => {
    const first = f.start("first", { STALL_EXEC_PHASE: "postgres.dump" });
    await until(() => Bun.file(`${f.root}/first.exec-descendant.pid`).exists());
    first.child.kill("SIGTERM");
    const outcome = await Promise.race([first.result, Bun.sleep(1_500).then(() => null)]);
    expect(outcome?.[0]).toBe(143);
    await expectProcessGone(Number(await readFile(`${f.root}/first.exec-descendant.pid`, "utf8")));
    await f.expectSet("!COMPLETE !postgres.ok");
    expect(await Bun.file(`${f.root}/rclone.calls`).exists()).toBe(false);
    await f.unlocked();
  });
}, 20_000);

test("the chart exposes a positive per-exec deadline without changing the Job ceiling", async () => {
  const job = (await rendered).spec.jobTemplate.spec;
  expect(job.activeDeadlineSeconds).toBe(21600);
  expect(job.template.spec.containers[0].env).toContainEqual({
    name: "BACKUP_EXEC_TIMEOUT_SECONDS",
    value: "1800",
  });
  const custom = await renderBackup(set("backup.execTimeoutSeconds=7200"));
  expect(custom.spec.jobTemplate.spec.template.spec.containers[0].env).toContainEqual({
    name: "BACKUP_EXEC_TIMEOUT_SECONDS",
    value: "7200",
  });
  for (const invalid of ["0", "-1", "1.5", "never", ""])
    await expect(
      renderBackup(["--set-string", `backup.execTimeoutSeconds=${invalid}`]),
    ).rejects.toThrow("backup.execTimeoutSeconds must be a positive whole number");
});

test("complete backup, OpenBao AppRole, external Postgres/S3, and duplicate timestamp protection", async () => {
  await withFixture(async (f) => {
    for (const s of ["20261113T100000Z", "20261114T100000Z"]) {
      await mkdir(`${f.backup}/${s}`);
      await mkdir(`${f.backup}/objects-changed/${s}`, { recursive: true });
    }
    await writeFile(`${f.backup}/20261113T100000Z/COMPLETE`, "");
    const [code, , stderr] = await f.start("first").result;
    expect(code).toBe(0);
    expect(stderr).toContain("database has rows without a parent");
    expect(stderr).toContain("state.tar.gz (containing openbao/bootstrap.json unseal key)");
    await f.expectSet(
      "postgres.dump forgejo.tar.gz state.tar.gz openbao.snap openbao.ok !openbao.skipped COMPLETE",
    );
    const entries = await readdir(f.backup);
    expect(entries).not.toContain("20261113T100000Z");
    expect(entries).not.toContain("20261114T100000Z");
    expect(await readdir(`${f.backup}/objects-changed`)).toEqual([firstSet]);
    const calls = await f.rcloneCalls();
    for (const sub of [firstSet, "objects", `objects-changed/${firstSet}`])
      expect(calls).toContain(`copy ${f.backup}/${sub} offsite:fixture/${sub}`);
    const pg = await f.kubectlCalls();
    expect(pg).toContain("pg_dump --format=custom");
    expect(pg).toContain("pg_restore --list");

    const archive = await Bun.file(`${f.backup}/${firstSet}/postgres.dump`).bytes();
    expect((await f.start("first").result)[0]).not.toBe(0);
    expect(await f.current()).toBe(firstSet);
    expect(await f.rcloneCalls()).toBe(calls);
    expect(await Bun.file(`${f.backup}/${firstSet}/postgres.dump`).bytes()).toEqual(archive);
  });

  // Missing OpenBao credentials must fail loudly instead of silently skipping OpenBao.
  await withFixture(async (f) => {
    await rm(`${f.root}/openbao-login`, { recursive: true, force: true });
    const [code, , stderr] = await f.start("first").result;
    expect(code).not.toBe(0);
    expect(stderr).toContain("OpenBao snapshot credentials are missing");
    await f.expectSet("openbao.failed !openbao.ok !openbao.skipped !COMPLETE state.tar.gz");
  });

  // BACKUP_EXCLUDE_OPENBAO_KEY=true excludes openbao/bootstrap.json from state.tar.gz.
  await withFixture(async (f) => {
    const [code, , stderr] = await f.start("first", { BACKUP_EXCLUDE_OPENBAO_KEY: "true" }).result;
    expect(code).toBe(0);
    expect(stderr).not.toContain("containing openbao/bootstrap.json unseal key");
    await f.expectSet("openbao.snap openbao.ok state.tar.gz COMPLETE");
    const list = Bun.spawnSync(["tar", "-tzf", `${f.backup}/${firstSet}/state.tar.gz`]);
    expect(list.exitCode).toBe(0);
    expect(list.stdout.toString()).not.toContain("openbao/bootstrap.json");
  });

  await withFixture(async (f) => {
    const [code, , stderr] = await f.start("first", {
      POSTGRES_POD: "",
      OBJECTS_BUCKET: "kabiro-prod",
    }).result;
    expect(code).toBe(0);
    expect(stderr).toContain("PostgreSQL is managed externally");
    await f.expectSet("postgres.skipped !postgres.dump forgejo.tar.gz state.tar.gz COMPLETE");
    expect(await f.kubectlCalls()).not.toContain("pg_dump");
    const rclone = await f.rcloneCalls();
    expect(rclone).toContain(`sync objects:kabiro-prod ${f.backup}/objects`);
    expect(rclone).toContain(`check objects:kabiro-prod ${f.backup}/objects`);
  });
});

test.each<[string, Record<string, string>, string, string]>([
  [
    "postgres dump failure",
    { FAIL_POSTGRES: "1" },
    "postgres.failed forgejo.tar.gz state.tar.gz !COMPLETE",
    "",
  ],
  [
    "invalid postgres archive",
    { FAIL_POSTGRES_RESTORE: "1" },
    "postgres.failed !postgres.ok !COMPLETE",
    "",
  ],
  ["invalid forgejo archive", { FAIL_FORGEJO: "1" }, "forgejo.failed !forgejo.ok !COMPLETE", ""],
  [
    "failed offsite copy",
    { FAIL_REMOTE: "1" },
    "COMPLETE",
    "complete locally but the upload to the remote failed",
  ],
])("backup failure mode %s behaves fail-closed", (_label, env, fileSpec, expectedErr) =>
  withFixture(async (f) => {
    await mkdir(`${f.backup}/20261114T100000Z`);
    await writeFile(`${f.backup}/20261114T100000Z/COMPLETE`, "");
    const [code, , stderr] = await f.start("first", env).result;
    expect(code).not.toBe(0);
    await f.expectSet(fileSpec);
    if (expectedErr) expect(stderr).toContain(expectedErr);
    else {
      expect(await f.exists("20261114T100000Z/COMPLETE")).toBe(true);
      expect(await f.rcloneCalls()).not.toContain("copy ");
    }
  }),
);

test.each(["uid-first", "uid-second"])(
  "a surviving remote Forgejo dump cannot share temp files with a retry or Job using %s",
  (nextUID) =>
    withFixture(async (f) => {
      expect((await f.start("capture").result)[0]).toBe(0);
      const remote = (await readFile(`${f.root}/remote.sh`, "utf8")).replace(
        "/var/lib/gitea/git/repositories",
        `${f.root}/repositories`,
      );
      await writeFile(`${f.root}/remote.sh`, remote);
      await writeFile(
        `${f.bin}/forgejo`,
        `#!/bin/sh
while [ "$#" -gt 0 ]; do case "$1" in --tempdir) temporary=$2; shift ;; --file) archive=$2; shift ;; esac; shift; done
printf '%s' "$temporary" > "$FIXTURE/$FIXTURE_ID.remote-dir"
printf '%s' "$BACKUP_POD_UID" > "$temporary/forgejo-db.sql"
if [ "$FIXTURE_ID" = first ]; then touch "$FIXTURE/first.remote-blocked"; while [ ! -f "$FIXTURE/first.release" ]; do sleep 0.02; done; fi
tar -b 1 -cf "$archive" -C "$temporary" forgejo-db.sql
`,
        { mode: 0o755 },
      );
      const input = await readFile(`${f.root}/tools/kabiro-sqlite`, "utf8");
      const first = f.start(
        "first",
        {},
        [pipefailShell, `${f.root}/remote.sh`, "uid-first"],
        input,
      );
      await until(() => Bun.file(`${f.root}/first.remote-blocked`).exists());
      const firstDir = await readFile(`${f.root}/first.remote-dir`, "utf8");
      const secondRun = f.start(
        "second",
        { BACKUP_POD_UID: nextUID },
        [pipefailShell, `${f.root}/remote.sh`, nextUID],
        input,
      );
      expect((await secondRun.result)[0]).toBe(0);
      const nextDir = await readFile(`${f.root}/second.remote-dir`, "utf8");
      expect(nextDir).not.toBe(firstDir);
      expect(firstDir).toContain("kabiro-backup.uid-first.");
      expect(nextDir).toContain(`kabiro-backup.${nextUID}.`);
      expect(await readFile(`${firstDir}/forgejo-db.sql`, "utf8")).toBe("uid-first");
      expect(await Bun.file(`${nextDir}/forgejo-db.sql`).exists()).toBe(false);
      await f.release("first");
      expect((await first.result)[0]).toBe(0);
      expect(await Bun.file(`${firstDir}/forgejo-db.sql`).exists()).toBe(false);
    }),
  15_000,
);
