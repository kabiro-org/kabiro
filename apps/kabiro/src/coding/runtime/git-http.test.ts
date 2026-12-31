import { describe, expect, spyOn, test } from "bun:test";
import {
  forgeBinding,
  forgeRepositoryBindingMatrix,
  useForgeBindingEnvironment,
} from "../../../../../test/fixtures/forge-repository-binding";
import { withEnv } from "../../../../../test/fixtures/integration-helpers";
import {
  getRuntimeGitGrant,
  prepareAndPushChangeCommit,
  pushLocalChangeCommits,
  resolveRepositoryRevision,
  runtimeSourceCapability,
  serveRuntimeRepository,
  validRuntimeSourceCapability,
} from "./git-http";

describe("runtime Git HTTP and repository bindings", () => {
  test("rejects malformed bindings and file:// URLs before native calls and streams authenticated Forge reads", async () => {
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        requests.push(path);
        expect(req.headers.get("authorization")).toBe(
          path.includes("/branches/")
            ? "Bearer owned-binding-test-token"
            : `Basic ${Buffer.from("kabiro:owned-binding-test-token").toString("base64")}`,
        );
        return path.includes("/branches/")
          ? Response.json({ name: "main", commit: { id: "a".repeat(40) } })
          : new Response("owned-git");
      },
    });
    const binding = { ...forgeBinding, apiURL: `${server.url}api/v1/` };
    const restore = useForgeBindingEnvironment(binding);
    const { accepted } = forgeRepositoryBindingMatrix(binding);
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("Malformed binding cannot spawn a native command");
    });
    try {
      const req = new Request("https://kabiro.test/source/info/refs?service=git-upload-pack");
      for (const { url, repository } of accepted) {
        expect(await resolveRepositoryRevision(url, "main")).toBe("a".repeat(40));
        expect(await (await serveRuntimeRepository(req, url, "/source")).text()).toBe("owned-git");
        expect(requests.slice(-2)).toEqual([
          `/api/v1/repos/owned/${repository.name}/branches/main`,
          `/owned/${repository.name}.git/info/refs`,
        ]);
      }
      const before = requests.length;
      for (const url of [
        "",
        "not a URL",
        "file:///owned/repo.git",
        "ssh://git.native.test/owned/repo.git",
        "https://git.native.test/repo.git",
      ]) {
        await expect(resolveRepositoryRevision(url, "main")).rejects.toThrow();
        await expect(serveRuntimeRepository(req, url, "/source")).rejects.toThrow();
        expect(requests).toHaveLength(before);
        expect(spawn).not.toHaveBeenCalled();
      }
    } finally {
      spawn.mockRestore();
      restore();
      await server.stop(true);
    }
  });

  test("public Forge source, private reads, write rejection, headers, and injected forgeConfig", async () => {
    const requests: string[] = [];
    const seen = {
      auth: [] as Array<string | null>,
      encoding: [] as Array<string | null>,
      proto: [] as Array<string | null>,
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        requests.push(path);
        seen.auth.push(req.headers.get("authorization"));
        seen.encoding.push(req.headers.get("content-encoding"));
        seen.proto.push(req.headers.get("git-protocol"));
        if (path.includes("/branches/"))
          return Response.json({ name: "main", commit: { id: "a".repeat(40) } });
        return new Response("owned-private-git", {
          headers: {
            "content-type": "application/x-git-upload-pack-advertisement",
            "set-cookie": "must-not-forward=1",
          },
        });
      },
    });
    try {
      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: `${server.url}api/v1/`,
          KABIRO_FORGEJO_PUBLIC_URL: "https://git.owned-kabiro.invalid",
          KABIRO_FORGEJO_OWNER: "owned",
          KABIRO_FORGEJO_TOKEN: "controlled-owned-token",
        },
        async () => {
          const url = "https://git.owned-kabiro.invalid/owned/source.git";
          expect(await resolveRepositoryRevision(url, "main")).toBe("a".repeat(40));
          const readReq = new Request(
            "https://kabiro.test/source/info/refs?service=git-upload-pack",
          );
          const res = await serveRuntimeRepository(readReq, url, "/source");
          expect(await res.text()).toBe("owned-private-git");
          expect(res.headers.get("set-cookie")).toBeNull();
          expect(seen.auth.slice(0, 2)).toEqual([
            "Bearer controlled-owned-token",
            `Basic ${Buffer.from("kabiro:controlled-owned-token").toString("base64")}`,
          ]);
          expect(requests).toEqual([
            "/api/v1/repos/owned/source/branches/main",
            "/owned/source.git/info/refs",
          ]);

          expect(
            (
              await serveRuntimeRepository(
                new Request("https://kabiro.test/source/git-receive-pack", { method: "POST" }),
                url,
                "/source",
              )
            ).status,
          ).toBe(403);
          for (const bad of [
            "",
            "file:///owned/source.git",
            "ssh://git.owned-kabiro.invalid/owned/source.git",
            "https://git.owned-kabiro.invalid/only-one-segment",
          ])
            await expect(resolveRepositoryRevision(bad, "main")).rejects.toThrow(
              "outside the configured forge",
            );
          expect(requests).toHaveLength(2);

          await serveRuntimeRepository(
            new Request("https://kabiro.test/source/git-upload-pack", {
              method: "POST",
              body: Bun.gzipSync("git request"),
              headers: {
                "content-type": "application/x-git-upload-pack-request",
                "content-encoding": "gzip",
                "git-protocol": "version=2",
              },
            }),
            `${server.url}owned/private.git`,
            "/source",
          );
          expect(seen.encoding.at(-1)).toBe("gzip");
          expect(seen.proto.at(-1)).toBe("version=2");
        },
      );

      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: undefined,
          KABIRO_FORGEJO_PUBLIC_URL: undefined,
          KABIRO_FORGEJO_OWNER: undefined,
          KABIRO_FORGEJO_TOKEN: undefined,
        },
        async () => {
          const forgeConfig = {
            apiURL: `${server.url}api/v1/`,
            publicURL: "https://git.injected.invalid",
            owner: "owned",
            token: "injected-token",
          };
          const url = "https://git.injected.invalid/owned/source.git";
          expect(await resolveRepositoryRevision(url, "main", forgeConfig)).toBe("a".repeat(40));
          const res = await serveRuntimeRepository(
            new Request("https://kabiro.test/source/info/refs?service=git-upload-pack"),
            url,
            "/source",
            { forgeConfig },
          );
          expect(await res.text()).toBe("owned-private-git");
        },
      );
    } finally {
      await server.stop(true);
    }
  });

  test("attempt-bound source capability", () => {
    const cap = runtimeSourceCapability("attempt-one");
    expect(validRuntimeSourceCapability("attempt-one", cap)).toBe(true);
    expect(validRuntimeSourceCapability("attempt-two", cap)).toBe(false);
    expect(validRuntimeSourceCapability("attempt-one", "0".repeat(64))).toBe(false);
  });

  test("prepareAndPushChangeCommit routes through credential-free proxy without raw credentials", async () => {
    const [base, next] = ["a".repeat(40), "b".repeat(40)];
    let seenGrantID = "";
    const seenOps: Array<Record<string, string>> = [];
    const sha = await prepareAndPushChangeCommit(
      async (_attemptID, op) => {
        seenOps.push({ ...op });
        if (op.action === "git-push") {
          const m = op["repositoryURL"]?.match(
            /^https:\/\/kabiro\.test\/internal\/personal-git\/([a-f0-9-]{36})\/([a-f0-9]{64})$/,
          );
          expect(m).toBeTruthy();
          seenGrantID = m?.[1] ?? "";
          expect(validRuntimeSourceCapability(`personal-git:${seenGrantID}`, m?.[2] ?? "")).toBe(
            true,
          );
          expect(getRuntimeGitGrant(seenGrantID)).toEqual({
            kind: "ticket",
            workspaceID: "attempt-1",
            attemptID: "attempt-1",
            repository: "https://git.kabiro.test/owned/demo.git",
            allowPush: true,
            pushPolicy: {
              kind: "ticket",
              allowedBranch: "kabiro/change",
              expectedCommitSha: next,
            },
          });
          return { remoteSHA: next };
        }
        return { commitSHA: next };
      },
      {
        attemptID: "attempt-1",
        operationId: crypto.randomUUID(),
        prepareAction: "git-prepare-commit",
        expectedPrepareSha: base,
        commitMessage: "Commit",
        authorName: "Kabiro",
        authorEmail: "kabiro@localhost",
        branch: "kabiro/change",
        repositoryURL: "https://git.kabiro.test/owned/demo.git",
        binding: { connectorURL: "https://kabiro.test/internal/runtime-ready" },
      },
    );
    expect(sha).toBe(next);
    expect(seenGrantID).not.toBe("");
    expect(getRuntimeGitGrant(seenGrantID)).toBeUndefined();
    for (const op of seenOps) {
      expect(op["username"]).toBeUndefined();
      expect(op["password"]).toBeUndefined();
    }
  });

  test.each([
    ["confirmed", "b".repeat(40), true],
    ["unconfirmed", "c".repeat(40), false],
  ] as const)(
    "pushLocalChangeCommits fast-forward pushes SSH commits (%s) and releases grant",
    async (_label, remoteSHA, ok) => {
      const [base, head] = ["a".repeat(40), "b".repeat(40)];
      let seenGrantID = "";
      const run = () =>
        pushLocalChangeCommits(
          async (_attemptID, op) => {
            expect(op.action).toBe("git-push");
            expect(op.expectedSha).toBe(base);
            expect(op.commitSha).toBe(head);
            const m = op["repositoryURL"]?.match(
              /^https:\/\/kabiro\.test\/internal\/personal-git\/([a-f0-9-]{36})\/([a-f0-9]{64})$/,
            );
            seenGrantID = m?.[1] ?? "";
            expect(getRuntimeGitGrant(seenGrantID)?.allowPush).toBe(true);
            return { remoteSHA };
          },
          {
            attemptID: "attempt-1",
            operationId: crypto.randomUUID(),
            expectedPushSha: base,
            commitSha: head,
            branch: "kabiro/change",
            repositoryURL: "https://git.kabiro.test/owned/demo.git",
            binding: { connectorURL: "https://kabiro.test/internal/runtime-ready" },
          },
        );
      if (ok) expect(await run()).toBe(head);
      else await expect(run()).rejects.toThrow("fast-forwarded");
      expect(seenGrantID).not.toBe("");
      expect(getRuntimeGitGrant(seenGrantID)).toBeUndefined();
    },
  );

  test.each([
    [
      "ticket allows exact branch and commit",
      { kind: "ticket", allowedBranch: "kabiro/change-1", expectedCommitSha: "b".repeat(40) },
      [["a".repeat(40), "b".repeat(40), "refs/heads/kabiro/change-1"]],
      200,
    ],
    [
      "ticket rejects mismatched commit SHA",
      { kind: "ticket", allowedBranch: "kabiro/change-1", expectedCommitSha: "b".repeat(40) },
      [["a".repeat(40), "c".repeat(40), "refs/heads/kabiro/change-1"]],
      403,
    ],
    [
      "ticket rejects foreign branch or release tag",
      { kind: "ticket", allowedBranch: "kabiro/change-1", expectedCommitSha: "b".repeat(40) },
      [["0".repeat(40), "b".repeat(40), "refs/tags/v1.0.0"]],
      403,
    ],
    [
      "personal allows feature branch",
      { kind: "personal", defaultBranch: "main", allowDefaultBranch: false },
      [["a".repeat(40), "b".repeat(40), "refs/heads/feat/demo"]],
      200,
    ],
    [
      "personal blocks Ticket branch hijacking",
      { kind: "personal", defaultBranch: "main", allowDefaultBranch: false },
      [["a".repeat(40), "b".repeat(40), "refs/heads/kabiro/change-secret"]],
      403,
    ],
    [
      "personal blocks immutable release tags",
      { kind: "personal", defaultBranch: "main", allowDefaultBranch: false },
      [["0".repeat(40), "b".repeat(40), "refs/tags/v1.2.3"]],
      403,
    ],
    [
      "personal blocks default branch unless explicitly confirmed",
      { kind: "personal", defaultBranch: "main", allowDefaultBranch: false },
      [["a".repeat(40), "b".repeat(40), "refs/heads/main"]],
      403,
    ],
    [
      "personal blocks branch deletion",
      { kind: "personal", defaultBranch: "main", allowDefaultBranch: false },
      [["a".repeat(40), "0".repeat(40), "refs/heads/feat/demo"]],
      403,
    ],
  ] as const)(
    "serveRuntimeRepository enforces git-receive-pack pkt-line push policy: %s",
    async (_label, pushPolicy, commands, expectedStatus) => {
      let forwarded = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          forwarded++;
          const text = await req.text();
          expect(text).toContain("PACK");
          return new Response("ok");
        },
      });
      const pktLine = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
      const payload = `${commands
        .map(([oldOid, newOid, ref], idx) =>
          pktLine(`${oldOid} ${newOid} ${ref}${idx === 0 ? "\0report-status\n" : "\n"}`),
        )
        .join("")}0000PACK-payload`;
      try {
        const res = await serveRuntimeRepository(
          new Request("https://kabiro.test/source/git-receive-pack", {
            method: "POST",
            headers: { "content-type": "application/x-git-receive-pack-request" },
            body: payload,
          }),
          "https://git.kabiro.test/owned/demo.git",
          "/source",
          {
            allowPush: true,
            pushPolicy,
            forgeConfig: {
              apiURL: `${server.url}api/v1/`,
              token: "tok",
              owner: "owned",
            },
          },
        );
        expect(res.status).toBe(expectedStatus);
        expect(forwarded).toBe(expectedStatus === 200 ? 1 : 0);
      } finally {
        await server.stop(true);
      }
    },
  );

  test.each([
    ["plain accepted", false, "refs/heads/feat/stream", 200],
    ["plain rejected", false, "refs/heads/main", 403],
    ["gzip accepted", true, "refs/heads/feat/stream", 200],
    ["gzip rejected", true, "refs/heads/main", 403],
  ] as const)(
    "serveRuntimeRepository handles pull-driven streaming bodies without tee deadlock: %s",
    async (_label, gzip, ref, expectedStatus) => {
      let forwarded = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          forwarded++;
          const buf = new Uint8Array(await req.arrayBuffer());
          const decoded = gzip ? Bun.gunzipSync(buf) : buf;
          expect(new TextDecoder().decode(decoded)).toContain("PACK-stream-payload");
          return new Response("ok");
        },
      });
      const pktLine = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
      const raw = new TextEncoder().encode(
        `${pktLine(`${"a".repeat(40)} ${"b".repeat(40)} ${ref}\0report-status\n`)}0000PACK-stream-payload`,
      );
      const wire = gzip ? Bun.gzipSync(raw) : raw;
      const chunkSize = 16;
      let offset = 0;
      const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull(controller) {
          if (offset >= wire.byteLength) return controller.close();
          const slice = wire.slice(offset, offset + chunkSize);
          offset += chunkSize;
          controller.enqueue(new Uint8Array(slice));
        },
      });
      try {
        const res = await serveRuntimeRepository(
          new Request("https://kabiro.test/source/git-receive-pack", {
            method: "POST",
            headers: {
              "content-type": "application/x-git-receive-pack-request",
              ...(gzip ? { "content-encoding": "gzip" } : {}),
            },
            body: stream,
          }),
          "https://git.kabiro.test/owned/demo.git",
          "/source",
          {
            allowPush: true,
            pushPolicy: { kind: "personal", defaultBranch: "main", allowDefaultBranch: false },
            forgeConfig: { apiURL: `${server.url}api/v1/`, token: "tok", owner: "owned" },
          },
        );
        expect(res.status).toBe(expectedStatus);
        expect(forwarded).toBe(expectedStatus === 200 ? 1 : 0);
      } finally {
        await server.stop(true);
      }
    },
  );
});
