import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { RepositoryMirror } from "#domain/project";
import { ForgeMirrorWriteError } from "#forge/mirrors";
import { CommandError } from "../../shared/command-error";
import { createRepositoryMirrorController } from "./controller";
import {
  clearMirrorToken,
  describeMirrorStatus,
  emptyMirrorDraft,
  formatMirrorTimestamp,
} from "./mirror-state";

describe("repository mirror state machine", () => {
  test("clears credentials from draft and formats mirror status/timestamp", () => {
    const draft = { ...emptyMirrorDraft(true), target: "https://example.com/a.git", token: "sec" };
    expect(clearMirrorToken(draft)).toEqual({ ...draft, token: "" });
    expect(formatMirrorTimestamp(null)).toBe("No attempt observed");

    const base: RepositoryMirror = {
      remoteName: "mirror-1",
      targetURL: "https://example.com/a.git",
      syncOnCommit: true,
      interval: "1h0m0s",
      branchFilter: "",
      lastAttempt: null,
      failed: false,
    };
    expect(describeMirrorStatus(base)).toBe("No successful synchronization confirmed yet.");
    expect(describeMirrorStatus({ ...base, lastAttempt: "2026-01-01T00:00:00Z" })).toBe(
      "Last observed attempt succeeded.",
    );
    expect(
      describeMirrorStatus({ ...base, lastAttempt: "2026-01-01T00:00:00Z", failed: true }),
    ).toBe("Last attempt failed. Check the target's access and protection rules.");
  });

  test("controller manages mirrors lock-free without operation ledger and serializes per-project writes in memory", async () => {
    const actor = crypto.randomUUID();
    const outsider = crypto.randomUUID();
    const projectID = crypto.randomUUID();
    const executedSQL: string[] = [];
    const mirrors: RepositoryMirror[] = [];
    let creates = 0;
    let syncs = 0;
    let removes = 0;

    const fakeClient = Object.assign(
      () => {
        throw new Error("Unexpected tagged template SQL");
      },
      {
        unsafe(query: string, params: unknown[] = []) {
          executedSQL.push(query);
          const rows =
            query.includes("repository_url") && params.includes(projectID)
              ? [["https://forge.kabiro.test/kabiro/source"]]
              : query.includes('"project"') && !query.includes("repository_url")
                ? [[projectID, "Alpha"]]
                : [];
          const enc = new TextEncoder();
          const raw = Object.assign(
            rows.map((row) =>
              row.map((v) =>
                v == null ? null : enc.encode(typeof v === "string" ? v : JSON.stringify(v)),
              ),
            ),
            {
              columns: (rows[0] ?? []).map((v, i) => ({
                name: `c${i}`,
                type: typeof v === "string" || v == null ? 25 : 3802,
                parser:
                  typeof v === "string" || v == null ? undefined : (s: string) => JSON.parse(s),
              })),
            },
          );
          return {
            values: () => Promise.resolve(rows),
            raw: () => Promise.resolve(raw),
          };
        },
      },
    );
    const makeSelect = (rows: unknown[]) => ({
      from: () => ({
        where: () => Promise.resolve(rows),
        orderBy: () => Promise.resolve(rows),
      }),
    });
    const database = {
      client: fakeClient,
      db: {
        select(fields: Record<string, unknown>) {
          return "url" in fields
            ? makeSelect([{ url: "https://forge.kabiro.test/kabiro/source" }])
            : makeSelect([{ id: projectID, name: "Alpha" }]);
        },
      },
    } as unknown as ReturnType<typeof createDatabase>;
    const controller = createRepositoryMirrorController({
      database,
      apiURL: "https://forge.kabiro.test/api/v1/",
      publicURL: "https://forge.kabiro.test",
      owner: "kabiro",
      allowedOrigins: ["https://github.com"],
      access: {
        async requireSystemManager(id: string) {
          if (id !== actor) throw new CommandError("forbidden", "System Manager access required");
        },
      },
      forge: {
        pushMirrors: {
          async list() {
            return mirrors.map((item) => ({ ...item }));
          },
          async create(_repo, value) {
            creates += 1;
            const created: RepositoryMirror = {
              remoteName: `remote_${creates}`,
              targetURL: value.targetURL,
              syncOnCommit: true,
              interval: "1h0m0s",
              branchFilter: "",
              lastAttempt: null,
              failed: false,
            };
            await Bun.sleep(10);
            mirrors.push(created);
            return created;
          },
          async sync() {
            syncs += 1;
          },
          async remove(_repo, name) {
            removes += 1;
            const idx = mirrors.findIndex((item) => item.remoteName === name);
            if (idx >= 0) mirrors.splice(idx, 1);
          },
        },
      },
    });

    expect(await controller.projects(actor)).toEqual([{ id: projectID, name: "Alpha" }]);
    await expect(controller.get(outsider, projectID)).rejects.toThrow("System Manager");
    await expect(controller.sync(actor, projectID, crypto.randomUUID())).rejects.toThrow(
      "Configure a mirror",
    );

    const input = {
      commandID: crypto.randomUUID(),
      targetURL: "https://github.com/team/backup.git",
      username: "git-user",
      token: "tok",
      confirmOverwrite: true as const,
    };
    await expect(
      controller.create(actor, projectID, {
        ...input,
        targetURL: "https://evil.example/team/backup.git",
      }),
    ).rejects.toThrow("HTTPS");

    // Concurrent creates for the same project are serialized in-memory: 1 succeeds, 1 conflicts.
    const concurrent = await Promise.allSettled([
      controller.create(actor, projectID, { ...input, commandID: crypto.randomUUID() }),
      controller.create(actor, projectID, { ...input, commandID: crypto.randomUUID() }),
    ]);
    expect(concurrent.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(creates).toBe(1);

    const view = await controller.sync(actor, projectID, crypto.randomUUID());
    expect(syncs).toBe(1);
    expect(view.mirrors).toHaveLength(1);

    await expect(
      controller.remove(actor, projectID, {
        commandID: crypto.randomUUID(),
        remoteName: "remote_1",
        targetURL: "https://github.com/wrong/repo.git",
      }),
    ).rejects.toThrow("identity changed");
    const afterRemove = await controller.remove(actor, projectID, {
      commandID: crypto.randomUUID(),
      remoteName: "remote_1",
      targetURL: input.targetURL,
    });
    expect(removes).toBe(1);
    expect(afterRemove.mirrors).toEqual([]);

    // Refused vs unconfirmed Forgejo write errors are mapped distinctly.
    const failing = createRepositoryMirrorController({
      database,
      apiURL: "https://forge.kabiro.test/api/v1/",
      publicURL: "https://forge.kabiro.test",
      owner: "kabiro",
      allowedOrigins: ["https://github.com"],
      access: { async requireSystemManager() {} },
      forge: {
        pushMirrors: {
          async list() {
            return [];
          },
          async create() {
            throw new ForgeMirrorWriteError(false);
          },
          async sync() {},
          async remove() {},
        },
      },
    });
    await expect(failing.create(actor, projectID, input)).rejects.toThrow("Forgejo refused");

    expect(
      executedSQL.every(
        (sql) =>
          !sql.toLowerCase().includes("operation") && !sql.toLowerCase().includes("advisory"),
      ),
    ).toBe(true);
  });
});
