import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkDump, checkSet, checkSnapshot } from "./restore-check";

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const tar = (directory: string, name: string, files: Record<string, string>) =>
  withTempDir("restore-source-", async (source) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(source, path, ".."), { recursive: true });
      await writeFile(join(source, path), content);
    }
    expect(await Bun.spawn(["tar", "-czf", join(directory, name), "-C", source, "."]).exited).toBe(
      0,
    );
  });

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
function snapshotFiles(overrides: Record<string, string> = {}) {
  const meta = '{"Version":1,"ID":"bolt-snapshot","Index":145,"Term":4}';
  const state = randomBytes(2048).toString("hex");
  return {
    "meta.json": meta,
    "state.bin": state,
    SHA256SUMS: `${sha256(meta)}  meta.json\n${sha256(state)}  state.bin\n`,
    ...overrides,
  };
}

async function fakePgRestore(dir: string) {
  const file = join(dir, "pg_restore");
  await writeFile(
    file,
    '#!/bin/sh\nhead -c 5 "$2" | grep -q PGDMP || { echo "pg_restore: error: unsupported version" >&2; exit 1; }\nprintf ";\\n; Selected TOC Entries:\\n215; 1259 16385 TABLE public t kabiro\\n"\n',
  );
  await chmod(file, 0o755);
  return file;
}

async function waitingPgRestore(dir: string) {
  const [ready, joined, pgRestore] = ["ready", "joined", "pg_restore"].map((n) => join(dir, n)) as [
    string,
    string,
    string,
  ];
  await writeFile(
    pgRestore,
    `#!${process.execPath}
const parent = process.ppid; let stopping = false;
async function finish(mode, code) { if (stopping) return; stopping = true; await Bun.write(${JSON.stringify(joined)}, mode); process.stdout.write("215; TABLE public owned kabiro\\n"); process.exit(code); }
process.once("SIGTERM", () => { void finish("joined", 0); });
await Bun.write(${JSON.stringify(ready)}, "ready");
setInterval(() => { try { process.kill(parent, 0); } catch { void finish("orphaned", 1); } }, 20);
`,
    { mode: 0o700 },
  );
  return { ready, joined, pgRestore };
}

async function waitFor(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!(await check()) && Date.now() < deadline) await Bun.sleep(5);
  expect(await check()).toBe(true);
}

test("pg_dump archive, full backup set completeness, and raft snapshot validation", () =>
  withTempDir("restore-check-", async (dir) => {
    const pgRestore = await fakePgRestore(dir);
    await writeFile(join(dir, "good.dump"), "PGDMP-archive");
    await writeFile(join(dir, "bad.dump"), "garbage");
    await writeFile(join(dir, "empty.dump"), "");
    expect(await checkDump(join(dir, "good.dump"), pgRestore)).toMatchObject({ ok: true });
    expect(await checkDump(join(dir, "bad.dump"), pgRestore)).toMatchObject({
      ok: false,
      detail: expect.stringContaining("unsupported version"),
    });
    for (const [f, bin] of [
      ["empty.dump", pgRestore],
      ["none.dump", pgRestore],
      ["good.dump", join(dir, "absent")],
    ] as const)
      expect(await checkDump(join(dir, f), bin)).toMatchObject({ ok: false });

    // Backup set completeness
    const set = join(dir, "20261104T021700Z");
    await mkdir(set);
    await writeFile(join(set, "postgres.dump"), "PGDMP-archive");
    await tar(set, "forgejo.tar.gz", {
      "app.ini": "[database]\nDB_TYPE = postgres\n",
      "data/git": "",
    });
    await writeFile(join(set, "forgejo.dump"), "PGDMP-archive");
    await tar(set, "state.tar.gz", { "openbao/bootstrap.json": "{}" });
    await tar(set, "openbao.snap", snapshotFiles());
    const failed = async () =>
      (await checkSet(set, pgRestore)).filter((r) => !r.ok).map((r) => r.name);
    expect(await failed()).toEqual(["COMPLETE"]);
    await writeFile(join(set, "COMPLETE"), "");
    const complete = await checkSet(set, pgRestore);
    expect(complete.every((r) => r.ok)).toBe(true);
    expect(complete.find((r) => r.name === "forgejo.tar.gz")).toMatchObject({
      ok: true,
      detail: expect.stringContaining("full restore rehearsal still required"),
    });
    // forgejo.dump is required whenever postgres.dump is present
    await rm(join(set, "forgejo.dump"));
    expect(await failed()).toEqual(["forgejo.dump"]);
    await writeFile(join(set, "forgejo.dump"), "garbage");
    expect(await failed()).toEqual(["forgejo.dump"]);
    await writeFile(join(set, "forgejo.dump"), "PGDMP-archive");
    expect(await failed()).toEqual([]);
    await tar(set, "forgejo.tar.gz", { "forgejo-db.sql": "select 1;", "data/git": "" });
    expect((await checkSet(set, pgRestore)).find((r) => r.name === "forgejo.tar.gz")).toMatchObject(
      { ok: false, detail: expect.stringContaining("app.ini") },
    );
    await tar(set, "forgejo.tar.gz", { "app.ini": "[database]\nDB_TYPE = postgres\n" });
    for (const [removed, skipped] of [
      ["openbao.snap", "openbao.skipped"],
      ["postgres.dump", "postgres.skipped"],
    ] as const) {
      await rm(join(set, removed));
      expect(await failed()).toEqual([removed]);
      await writeFile(join(set, skipped), "");
      expect(await failed()).toEqual([]);
    }
    // External PostgreSQL (postgres.skipped) also permits absent forgejo.dump
    await rm(join(set, "forgejo.dump"));
    expect(await failed()).toEqual([]);
    await tar(set, "forgejo.tar.gz", { "other.txt": "x" });
    expect(await failed()).toEqual(["forgejo.tar.gz"]);

    // Raft snapshot gzip header, size, members, and checksums
    const snapCases: Array<[string, () => Promise<void>, Record<string, unknown>]> = [
      [
        "good.snap",
        () => tar(dir, "good.snap", snapshotFiles()),
        { ok: true, detail: expect.stringContaining("match SHA256SUMS") },
      ],
      [
        "corrupt.snap",
        () =>
          tar(
            dir,
            "corrupt.snap",
            snapshotFiles({ "state.bin": randomBytes(2048).toString("hex") }),
          ),
        { ok: false, detail: "state.bin does not match SHA256SUMS" },
      ],
      [
        "nosums.snap",
        () => tar(dir, "nosums.snap", { ...snapshotFiles(), SHA256SUMS: "" }),
        { ok: false },
      ],
      [
        "nostate.snap",
        () =>
          tar(dir, "nostate.snap", {
            "meta.json": Buffer.from(crypto.getRandomValues(new Uint8Array(2048))).toString("hex"),
          }),
        { ok: false, detail: "state.bin is missing" },
      ],
      [
        "tiny.snap",
        () => writeFile(join(dir, "tiny.snap"), "\x1f\x8b"),
        { ok: false, detail: expect.stringContaining("too small") },
      ],
      [
        "plain.snap",
        () => writeFile(join(dir, "plain.snap"), "x".repeat(2048)),
        { ok: false, detail: "does not start with a gzip header" },
      ],
      ["absent.snap", async () => {}, { ok: false }],
    ];
    for (const [name, setup, exp] of snapCases) {
      await setup();
      expect(await checkSnapshot(join(dir, name))).toMatchObject(exp);
    }

    // Already-cancelled check performs no external validation
    const ctrl = new AbortController();
    const reason = new Error("Already interrupted");
    ctrl.abort(reason);
    await expect(checkSet(dir, "missing-pg-restore", ctrl.signal)).rejects.toBe(reason);
    await expect(checkDump(join(dir, "missing.dump"), undefined, ctrl.signal)).rejects.toBe(reason);
    await expect(checkSnapshot(join(dir, "missing.snap"), ctrl.signal)).rejects.toBe(reason);
  }));

test.each(["set", "snapshot-list", "snapshot-extract"] as const)(
  "cancellation joins the actual %s validation client even when its signal handler exits successfully",
  (mode) =>
    withTempDir("restore-check-cancel-", async (dir) => {
      const { ready, joined, pgRestore } = await waitingPgRestore(dir);
      const stdio = { stdin: "ignore", stdout: "pipe", stderr: "pipe" } as const;
      const [dump, snapshot] = [join(dir, "postgres.dump"), join(dir, "openbao.snap")];
      if (mode === "set") await writeFile(dump, "PGDMP-owned-archive");
      else await tar(dir, "openbao.snap", snapshotFiles());
      const waiting = Bun.spawn(mode === "set" ? [pgRestore, "--list", dump] : [pgRestore], stdio);
      const children = [
        ...(mode === "snapshot-extract" ? [Bun.spawn(["tar", "-tzf", snapshot], stdio)] : []),
        waiting,
      ];
      const ctrl = new AbortController();
      const reason = new Error(`Owned ${mode} validation interrupted`);
      let spawn: ReturnType<typeof spyOn> | undefined;
      let completion: Promise<unknown> | undefined;
      try {
        await waitFor(() => Bun.file(ready).exists());
        spawn = spyOn(Bun, "spawn");
        for (const c of children) spawn.mockImplementationOnce(() => c);
        const target =
          mode === "set"
            ? checkSet(dir, pgRestore, ctrl.signal)
            : checkSnapshot(snapshot, ctrl.signal);
        completion = target.then(
          () => ({ status: "resolved" }),
          (error: unknown) => ({ status: "rejected", error }),
        );
        await waitFor(() => (spawn?.mock.calls.length ?? 0) >= children.length);
        ctrl.abort(reason);
        expect(
          await Promise.race([completion, Bun.sleep(2000).then(() => ({ status: "pending" }))]),
        ).toEqual({ status: "rejected", error: reason });
        expect([await Bun.file(joined).text(), waiting.exitCode, spawn.mock.calls.length]).toEqual([
          "joined",
          0,
          children.length,
        ]);
      } finally {
        ctrl.abort(reason);
        for (const c of children)
          if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
        await Promise.all(children.map((c) => c.exited));
        await completion;
        spawn?.mockRestore();
      }
    }),
);

test.each(["SIGINT", "SIGTERM"] as const)(
  "the real backup CLI joins its validation client on %s and never exits successfully",
  (signal) =>
    withTempDir("restore-check-cli-", async (dir) => {
      const { ready, joined, pgRestore } = await waitingPgRestore(dir);
      const dump = join(dir, "postgres.dump");
      await writeFile(dump, "PGDMP-owned-archive");
      const checker = Bun.spawn(
        [process.execPath, "--no-env-file", resolve(import.meta.dir, "restore-check.ts"), dump],
        {
          env: { ...process.env, PG_RESTORE: pgRestore },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const result = Promise.all([
        new Response(checker.stdout).text(),
        new Response(checker.stderr).text(),
        checker.exited,
      ]);
      try {
        await waitFor(() => Bun.file(ready).exists());
        checker.kill(signal);
        const completed = await Promise.race([result, Bun.sleep(2000).then(() => null)]);
        expect(completed).not.toBeNull();
        expect(completed?.[2]).toBe(signal === "SIGINT" ? 130 : 143);
        expect(completed?.[1]).toContain("Backup validation interrupted");
        expect(await Bun.file(joined).text()).toBe("joined");
        expect(completed?.[0]).not.toContain("ok  ");
      } finally {
        if (checker.exitCode === null && checker.signalCode === null) checker.kill("SIGKILL");
        await result;
        if (await Bun.file(ready).exists()) await waitFor(() => Bun.file(joined).exists());
      }
    }),
);
