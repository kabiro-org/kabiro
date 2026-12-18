import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { EMPTY_AGENT_CAPABILITIES, type StudioAgentSummary } from "#domain/project-agents";
import {
  type AgentVoiceLiveSocketData,
  createAgentVoiceLiveHandler,
  MAX_AGENT_VOICE_SESSIONS_PER_USER,
} from "../../integrations/voice/live";
import {
  buildDevelopmentRuntimeAuthHeaders,
  createWorkspaceAgentExecutor,
  readDevelopmentRuntimeEnvValue,
  resolveSystemAppChannel,
} from "./agent-workspace-exec";
import { executeAgentTurn, type ProjectAgentsContext } from "./controller-views";
import { createProjectAgentRepoSync } from "./repo-sync";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function createFakeLiveSocket(userID: string, sessionID = "sess-1") {
  const sent: Array<string | Uint8Array> = [];
  let closed = false;
  const socket = {
    data: {
      kind: "agent-voice-live" as const,
      userID,
      sessionID,
      projectID: PROJECT_ID,
      agentID: "support-agent",
    },
    send: (payload: string | Uint8Array) => {
      sent.push(payload);
      return 1;
    },
    close: () => {
      closed = true;
    },
  } as unknown as ServerWebSocket<AgentVoiceLiveSocketData>;
  return { socket, sent, isClosed: () => closed };
}

describe("Agent Studio thin Voice WebSocket Relay", () => {
  test("authorizes targets, enforces per-user cap, rejects oversized frames, buffers early frames, and revokes cleanly", async () => {
    const closedUpstreams: number[] = [];
    const receivedFrames: Array<{ type: 1 | 2; text: string }> = [];
    let resolveCalls = 0;

    const makeVoiceHandler = (gate?: Promise<void>) =>
      createAgentVoiceLiveHandler({
        runtimeHub: {
          openAppSocket: async () => {
            if (gate) await gate;
            let ctrl: ReadableStreamDefaultController<{
              messageType: 1 | 2;
              data: Uint8Array;
            }> | null = null;
            const messages = new ReadableStream<{ messageType: 1 | 2; data: Uint8Array }>({
              start(c) {
                ctrl = c;
              },
            });
            return {
              protocol: "",
              messages,
              send: async (type, data) =>
                void receivedFrames.push({ type, text: new TextDecoder().decode(data) }),
              close: () => {
                closedUpstreams.push(1);
                try {
                  ctrl?.close();
                } catch {}
              },
            };
          },
        },
        resolveVoiceTarget: async (userID) => {
          resolveCalls += 1;
          return userID === "outsider"
            ? { ok: false, status: 403, error: "Forbidden" }
            : {
                ok: true,
                attemptID: "att-1",
                channel: "app-api",
                path: "/voice/live",
                headers: {},
              };
        },
      });

    const handler = makeVoiceHandler();
    expect(await handler.authorizeUpgrade("", "p1", "support-agent")).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(await handler.authorizeUpgrade("outsider", "p1", "support-agent")).toMatchObject({
      ok: false,
      status: 403,
    });

    resolveCalls = 0;
    const gate = Promise.withResolvers<void>();
    const bufferedHandler = makeVoiceHandler(gate.promise);
    expect(await bufferedHandler.authorizeUpgrade("u1", PROJECT_ID, "support-agent")).toEqual({
      ok: true,
    });
    const early = createFakeLiveSocket("u1", "s-early");
    bufferedHandler.open(early.socket);
    bufferedHandler.message(early.socket, '{"type":"session.start"}');
    bufferedHandler.message(early.socket, '{"type":"audio.chunk","seq":1}');
    gate.resolve();
    await Bun.sleep(20);
    expect(resolveCalls).toBe(1);
    expect(receivedFrames).toEqual([
      { type: 1, text: '{"type":"session.start"}' },
      { type: 1, text: '{"type":"audio.chunk","seq":1}' },
    ]);
    bufferedHandler.message(early.socket, "x".repeat(130 * 1024));
    expect(early.isClosed()).toBe(true);

    expect(await handler.authorizeUpgrade("u1", "p1", "support-agent")).toEqual({ ok: true });
    const sockets = Array.from({ length: MAX_AGENT_VOICE_SESSIONS_PER_USER }, (_, i) =>
      createFakeLiveSocket("u1", `s-${i}`),
    );
    for (const s of sockets) handler.open(s.socket);
    await Bun.sleep(15);
    expect(await handler.authorizeUpgrade("u1", "p1", "support-agent")).toMatchObject({
      ok: false,
      status: 429,
    });
    const extra = createFakeLiveSocket("u1", "s-extra");
    handler.open(extra.socket);
    expect(extra.isClosed()).toBe(true);
    handler.revokeUser("u1");
    expect(sockets.every((s) => s.isClosed())).toBe(true);
    expect(closedUpstreams.length).toBeGreaterThanOrEqual(1);
  });
});

describe("Development runtime secret isolation & sandbox CSP", () => {
  test("reads only development runtime:true secrets and blocks main-preview and runtime:false secrets", async () => {
    const readKeys: string[] = [];
    const secrets = {
      configured: true,
      async read(key: string) {
        readKeys.push(key);
        if (key === "dev-key")
          return {
            bundle: {
              variables: [
                { name: "STUDIO_TOKEN", value: "dev-runtime-secret", runtime: true },
                { name: "BUILD_ONLY_TOKEN", value: "non-runtime-secret", runtime: false },
              ],
            },
          };
        if (key === "preview-key")
          return {
            bundle: {
              variables: [{ name: "PREVIEW_ONLY_TOKEN", value: "staging-secret", runtime: true }],
            },
          };
        return undefined;
      },
    };
    const db = {
      db: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [
                {
                  environments: {
                    development: { secretKey: "dev-key" },
                    "main-preview": { secretKey: "preview-key" },
                  },
                },
              ],
            }),
          }),
        }),
      },
    } as unknown as Parameters<typeof readDevelopmentRuntimeEnvValue>[0];

    expect(await readDevelopmentRuntimeEnvValue(db, secrets, "p1", "STUDIO_TOKEN")).toBe(
      "dev-runtime-secret",
    );
    expect(
      await buildDevelopmentRuntimeAuthHeaders(db, secrets, "p1", "STUDIO_TOKEN", undefined),
    ).toEqual({ authorization: "Bearer dev-runtime-secret" });
    expect(
      await buildDevelopmentRuntimeAuthHeaders(db, secrets, "p1", "STUDIO_TOKEN", "x-api-key"),
    ).toEqual({ "x-api-key": "dev-runtime-secret" });
    expect(
      await readDevelopmentRuntimeEnvValue(db, secrets, "p1", "BUILD_ONLY_TOKEN"),
    ).toBeUndefined();
    expect(
      await buildDevelopmentRuntimeAuthHeaders(db, secrets, "p1", "BUILD_ONLY_TOKEN", undefined),
    ).toEqual({});
    expect(
      await readDevelopmentRuntimeEnvValue(db, secrets, "p1", "PREVIEW_ONLY_TOKEN"),
    ).toBeUndefined();
    expect(readKeys).not.toContain("preview-key");
  });

  test("resolveSystemAppChannel maps primary and secondary apps", () => {
    const sys = {
      version: 1 as const,
      primaryApp: "web",
      apps: [
        { id: "web", label: "Web", command: ["bun", "dev"], port: 3000, healthPath: "/health" },
        { id: "api", label: "API", command: ["bun", "api"], port: 7071, healthPath: "/health" },
      ],
    };
    expect([
      resolveSystemAppChannel("web", sys),
      resolveSystemAppChannel("api", sys),
      resolveSystemAppChannel("api", null),
    ]).toEqual(["app", "app-api", "app-api"]);
  });
});

describe("Workspace execution, eval commands, and repoSync safety", () => {
  test("executeAgentTurn and runEvalCommand surface errors instead of silently succeeding", async () => {
    const agent: StudioAgentSummary = {
      slug: "support",
      id: "support",
      name: "Support",
      description: "",
      path: ".kabiro/agents.json",
      model: "openai/gpt-6.1-sol",
      reasoningEffort: null,
      instructionsPath: "instructions.md",
      instructions: "Help.",
      knowledgeDir: null,
      knowledgeDocs: [],
      evalsPath: null,
      evals: [],
      subAgents: [],
      capabilities: { ...EMPTY_AGENT_CAPABILITIES },
      runtime: { kind: "http", app: "web", chatPath: "/api/chat" },
      hasWorkspaceChanges: false,
      sourceCode: "",
    };
    const ctx = {
      executeWorkspaceAgent: {
        runTurn: async () => ({
          executed: false as const,
          reason: "adapter-error" as const,
          error: "HTTP 502 from app",
        }),
        runEvalCommand: async () => [],
      },
    } as unknown as ProjectAgentsContext;
    await expect(
      executeAgentTurn(ctx, {
        userID: "u1",
        projectID: "p1",
        agent,
        message: "hello",
        history: [],
        modelId: "gpt-6.1-sol",
        connection: {
          provider: "openai",
          endpoint: "https://api.openai.com/v1",
          apiKey: "test",
          modelID: "gpt-6.1-sol",
        } as never,
      }),
    ).rejects.toThrow("HTTP 502 from app");

    const awakeRow = {
      workspaceID: "ws-1",
      projectID: "p1",
      kind: "personal",
      ownerID: "u1",
      attemptID: "att-1",
      accountUserID: "u1",
      role: "developer",
    };
    const awakeChain = {
      innerJoin: () => awakeChain,
      leftJoin: () => awakeChain,
      where: () => ({ orderBy: () => ({ limit: async () => [awakeRow] }) }),
    };
    const fakeAwakeDb = {
      db: { select: () => ({ from: () => awakeChain }) },
      client: { begin: async () => true },
    } as never;
    const makeExec = (read: () => Promise<unknown>) =>
      createWorkspaceAgentExecutor({
        database: fakeAwakeDb,
        runtimeHub: {
          connected: () => true,
          hasAppChannel: () => false,
          requestBrowserApp: async () => new Response("", { status: 404 }),
        },
        workspaceCommands: {
          start: async () => undefined,
          read,
          cancel: async () => undefined,
        } as never,
      });

    await expect(
      makeExec(async () => ({
        state: "exited",
        exitCode: 1,
        stdout: JSON.stringify([{ id: "c1", passed: true }]),
        stderr: "Fatal crash",
      })).runEvalCommand({ userID: "u1", projectID: "p1", command: ["bun", "run", "evals.ts"] }),
    ).rejects.toThrow("exited with code 1");
    await expect(
      makeExec(async () => {
        throw new Error("socket dropped");
      }).runEvalCommand({ userID: "u1", projectID: "p1", command: ["bun", "run", "evals.ts"] }),
    ).rejects.toThrow("read-error");

    let cmdListener: ((attemptID: string, data: string) => void) | undefined;
    let readCount = 0;
    const eventExec = createWorkspaceAgentExecutor({
      database: fakeAwakeDb,
      runtimeHub: {
        connected: () => true,
        hasAppChannel: () => false,
        requestBrowserApp: async () => new Response("", { status: 404 }),
        onCommandState: (listener) => {
          cmdListener = listener;
          return () => {
            cmdListener = undefined;
            return true;
          };
        },
      },
      workspaceCommands: {
        start: async (_uid: string, req: { requestID: string }) => {
          queueMicrotask(() =>
            cmdListener?.("att-1", JSON.stringify({ id: req.requestID, state: "exited" })),
          );
        },
        read: async () => {
          readCount += 1;
          return {
            state: "exited",
            exitCode: 0,
            stdout: JSON.stringify([{ id: "c1", passed: true, score: 1 }]),
            stderr: "",
          };
        },
        cancel: async () => undefined,
      } as never,
    });
    const outcomes = await eventExec.runEvalCommand({
      userID: "u1",
      projectID: "p1",
      command: ["bun", "run", "evals.ts"],
    });
    expect(outcomes).toHaveLength(1);
    expect(readCount).toBe(1);
    expect(cmdListener).toBeUndefined();
  });

  test("repoSync enforces requireFreshOverlay failures and allocates/reuses collision-free suggestion PRs", async () => {
    const wsRow = {
      workspaceID: "22222222-2222-4222-8222-222222222222",
      projectID: "p1",
      attemptID: "33333333-3333-4333-8333-333333333333",
      kind: "personal",
      ownerID: "u1",
      accountUserID: "u1",
      role: "developer",
      defaultBranch: "main",
      repositoryURL: "https://forge.example/kabiro/demo.git",
    };
    const makeFakeDb = (hangOverlayRead: boolean) => {
      let calls = 0;
      const chain = {
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => ({
          orderBy: () => ({
            limit: () => {
              calls += 1;
              if (hangOverlayRead && calls > 1) return new Promise(() => undefined);
              return Promise.resolve([wsRow]);
            },
          }),
        }),
      };
      return {
        db: { select: () => ({ from: () => chain }) },
        client: { begin: () => Promise.resolve(true) },
      } as never;
    };
    const hangHub = {
      connected: () => true,
      parentOperation: () => new Promise<never>(() => undefined),
      request: () => new Promise<never>(() => undefined),
    };
    await expect(
      createProjectAgentRepoSync({
        database: makeFakeDb(true),
        overlayTimeoutMs: 25,
        runtimeHub: hangHub,
      }).inspectProjectRepository("p1", "u1", { fresh: true, requireFreshOverlay: true }),
    ).rejects.toThrow("Timed out reading uncommitted files");
    expect(
      (
        await createProjectAgentRepoSync({
          database: makeFakeDb(true),
          overlayTimeoutMs: 25,
          runtimeHub: hangHub,
        }).inspectProjectRepository("p1", "u1")
      ).repoAgents,
    ).toEqual([]);
    await expect(
      createProjectAgentRepoSync({
        database: makeFakeDb(false),
        overlayTimeoutMs: 25,
        runtimeHub: {
          connected: () => true,
          parentOperation: async () => {
            throw new Error("overlay error");
          },
          request: async () => {
            throw new Error("overlay error");
          },
        },
      }).inspectProjectRepository("p1", "u1", { fresh: true, requireFreshOverlay: true }),
    ).rejects.toThrow("Could not read uncommitted files");

    const headSha = "a".repeat(40);
    const branches = new Map<string, string>([
      ["main", headSha],
      ["kabiro/agent-support", "b".repeat(40)],
    ]);
    const openPrs = new Map<string, { headSha: string; number: number; url: string }>();
    const branchFiles = new Map<string, string>();
    const [probedBranches, upsertBranches, createdPrBranches] = [
      [] as string[],
      [] as string[],
      [] as string[],
    ];
    const repoSync = createProjectAgentRepoSync({
      database: {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [{ repositoryUrl: "https://forge.example/kabiro/demo.git" }],
            }),
          }),
          execute: async () => undefined,
        },
      } as never,
      forgeOwner: "kabiro",
      forge: {
        getDefaultBranch: async () => ({ name: "main", headSha }),
        getDefaultBranchCached: async () => ({ name: "main", headSha }),
        getBranch: async (_r: unknown, name: string) => {
          probedBranches.push(name);
          return branches.has(name) ? { name, headSha: branches.get(name) } : null;
        },
        ensureBranch: async (_r: unknown, name: string, sha: string) =>
          void branches.set(name, sha),
        getPullRequest: async (_r: unknown, baseBranch: string, headBranch: string) => {
          if (headBranch === "kabiro/agent-support") {
            return {
              number: 1,
              url: "https://forge.example/pulls/1",
              state: "closed",
              merged: true,
              baseBranch,
              baseSha: headSha,
              headBranch,
              headSha: "b".repeat(40),
            };
          }
          const open = openPrs.get(headBranch);
          return open
            ? {
                ...open,
                state: "open",
                merged: false,
                baseBranch,
                baseSha: headSha,
                headBranch,
              }
            : null;
        },
        getOptionalFile: async (_r: unknown, path: string, ref: string) =>
          branchFiles.get(`${ref}:${path}`) ?? null,
        upsertFiles: async (input: {
          branch: string;
          files: readonly ({ path: string; content: string } | { path: string; delete: true })[];
        }) => {
          upsertBranches.push(input.branch);
          const nextSha = String(upsertBranches.length).padStart(40, "d");
          branches.set(input.branch, nextSha);
          for (const f of input.files)
            if ("content" in f) branchFiles.set(`${nextSha}:${f.path}`, f.content);
          const existing = openPrs.get(input.branch);
          if (existing) existing.headSha = nextSha;
          return { commitSha: nextSha };
        },
        ensurePullRequest: async (input: { headBranch: string; expectedHeadSha: string }) => {
          createdPrBranches.push(input.headBranch);
          const existing = openPrs.get(input.headBranch);
          if (existing) return { url: existing.url, number: existing.number };
          const next = {
            number: 2,
            url: "https://forge.example/pulls/2",
            headSha: input.expectedHeadSha,
          };
          openPrs.set(input.headBranch, next);
          return { url: next.url, number: next.number };
        },
      } as never,
    });
    const first = await repoSync.writeAgentContentFiles({
      userID: "u1",
      projectID: "p1",
      agentSlug: "support",
      canDevelop: false,
      files: [{ path: "evals.json", content: '[{"id":"from-pr-2"}]' }],
      commitMessage: "Add eval",
      prTitle: "Agent evals: Support",
    });
    expect(first.mode).toBe("pull-request");
    expect(first.branch).toMatch(/^kabiro\/agent-support-[0-9a-f]{6}$/);
    expect(probedBranches).toEqual(["kabiro/agent-support"]);
    expect(await repoSync.readSuggestionFile("p1", "support", "evals.json")).toBe(
      '[{"id":"from-pr-2"}]',
    );
    const second = await repoSync.writeAgentContentFiles({
      userID: "u1",
      projectID: "p1",
      agentSlug: "support",
      canDevelop: false,
      files: [{ path: "instructions.md", content: "Updated\n" }],
      commitMessage: "Update instructions",
      prTitle: "Agent instructions: Support",
    });
    const assignedBranch = first.branch ?? "";
    expect(second).toMatchObject({ mode: "pull-request", branch: assignedBranch });
    expect({ upsertBranches, createdPrBranches }).toEqual({
      upsertBranches: [assignedBranch, assignedBranch],
      createdPrBranches: [assignedBranch, assignedBranch],
    });
  });
});
