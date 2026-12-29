import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { deriveWorkspaceID } from "./client";
import {
  boundedSourceBody,
  createWorkspaceSourceController,
  createWorkspaceSourceProtocol,
} from "./source-controller";

test("unstarted Workspace Source is paused, not permanently preparing", async () => {
  const row = {
    workspaceID: "workspace",
    projectID: "project",
    projectName: "Project",
    kind: "personal",
    ownerID: "user",
    accountID: "user",
    disabledAt: null,
    administratorSince: null,
    role: "developer",
    manageProject: false,
    actorUid: null,
  };
  const q = {
    from: () => q,
    innerJoin: () => q,
    leftJoin: () => q,
    where: () => q,
    limit: async () => [row],
  };
  const source = createWorkspaceSourceController(
    { db: { select: () => q } } as unknown as ReturnType<typeof createDatabase>,
    {
      sourceConnected: () => false,
      ready: () => false,
      request: async () => {
        throw new Error("Passive Source does not start compute");
      },
    },
  );
  expect((await source.ensure("workspace", "user")).state).toBe("paused");
  await source.close();
});

describe("workspace ID derivation", () => {
  test("derives deterministic personal and ticket workspace IDs", async () => {
    const projectID = "11111111-2222-3333-4444-555555555555";
    const userID = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const changeID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    expect(await deriveWorkspaceID("personal", `${projectID}:${userID}`)).toBe(
      personalWorkspaceIdentity(projectID, userID).workspaceID,
    );
    expect(await deriveWorkspaceID("ticket", changeID)).toBe(
      ticketWorkspaceIdentity(changeID).workspaceID,
    );
  });
});

describe("source protocol routing and body bounds", () => {
  test("source protocol routes only file/watch ops and boundedSourceBody enforces 4MiB limit and cancellation", async () => {
    const workspace = crypto.randomUUID();
    const actor = crypto.randomUUID();
    const calls: unknown[][] = [];
    const response = new Response(new Uint8Array([1, 2, 3]));
    const protocol = createWorkspaceSourceProtocol({
      forward: async (...args) => {
        calls.push(args);
        return response;
      },
    });
    for (const op of ["", "/ensure", "/stop", "/unknown"])
      expect(
        await protocol(
          new Request(`https://kabiro.test/api/workspaces/${workspace}/source${op}`),
          actor,
        ),
      ).toBeUndefined();
    for (const path of [
      `/api/projects/${crypto.randomUUID()}/source-workspace/ensure`,
      `/api/changes/${crypto.randomUUID()}/source-workspace/ensure`,
      "/api/developer-ide",
      "/api/developer-ide/stop",
    ])
      expect(
        await protocol(new Request(`https://kabiro.test${path}`, { method: "POST" }), actor),
      ).toBeUndefined();
    expect(calls).toEqual([]);
    for (const op of [
      "stat",
      "list",
      "files",
      "read",
      "write",
      "mkdir",
      "rename",
      "delete",
      "search",
      "events",
    ]) {
      const req = new Request(`https://kabiro.test/api/workspaces/${workspace}/source/${op}`, {
        method: op === "events" ? "GET" : "POST",
        ...(op === "events" ? {} : { body: new Uint8Array([4, 5, 6]) }),
      });
      expect(await protocol(req, actor)).toBe(response);
      expect(calls.at(-1)).toEqual([workspace, actor, op, req]);
    }

    let canceledOver = false;
    await expect(
      boundedSourceBody(
        new Request("http://kabiro.invalid/write", {
          method: "POST",
          headers: { "Content-Length": "1" },
          body: new ReadableStream<Uint8Array>({
            start: (c) => c.enqueue(new Uint8Array((4 << 20) + 1)),
            cancel: () => {
              canceledOver = true;
            },
          }),
        }),
      ),
    ).rejects.toThrow("4 MiB");
    expect(canceledOver).toBe(true);
    expect(
      await boundedSourceBody(
        new Request("http://kabiro.invalid/stat", { method: "POST", body: '{"path":"app.ts"}' }),
      ),
    ).toEqual(new TextEncoder().encode('{"path":"app.ts"}'));

    let canceledAbort = false;
    const ctrl = new AbortController();
    const pending = boundedSourceBody(
      new Request("http://kabiro.invalid/search", {
        method: "POST",
        body: new ReadableStream<Uint8Array>({
          cancel: () => {
            canceledAbort = true;
          },
        }),
      }),
      ctrl.signal,
    );
    ctrl.abort(new Error("Source upload canceled"));
    await expect(pending).rejects.toThrow("Source upload canceled");
    expect(canceledAbort).toBe(true);
  });
});
