import { describe, expect, mock, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { createDatabase } from "#db/client";
import {
  authUser,
  monitoringHook,
  monitoringIncident,
  project,
  projectAgent,
  projectAgentEval,
  projectAgentRun,
  projectRelease,
} from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import {
  type AgentVoiceLiveSocketData,
  createAgentVoiceLiveHandler,
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_OPENAI_REALTIME_MODEL,
  DEFAULT_VERTEX_VOICE_MODEL,
  exchangeGoogleServiceAccountToken,
  MAX_AGENT_VOICE_GLOBAL_SESSIONS,
  MAX_AGENT_VOICE_SESSIONS_PER_USER,
  resolveVertexVoiceRegion,
  resolveVoiceModelId,
} from "../../integrations/voice/live";
import { CommandError } from "../../shared/command-error";
import { type EvalImportParseResult, parseEvalImportText } from "./agent-detail-helpers";
import {
  findAwakeWorkspaceID,
  parseWorkspaceAgentStdout,
  type WorkspaceAgentExecutionResult,
} from "./agent-workspace-exec";
import { createProjectAgentsController } from "./controller";
import {
  requireContributorOrHigherAuthority,
  requireDeveloperOrManagerAuthority,
} from "./controller-runs";
import {
  type AgentRow,
  executeAgentTurn,
  type ProjectAgentsContext,
  resolveCompatibleModelId,
} from "./controller-views";

mock.module("@solidjs/web/jsx-dev-runtime", () => ({
  jsxDEV: () => null,
  jsx: () => null,
  jsxs: () => null,
  Fragment: () => null,
}));

const { SANDBOX_CSP_META, withSandboxCsp } = await import("./mcp-app-frame");

function createFakeVoiceSocket(userID: string, sessionID = crypto.randomUUID()) {
  const closedCalls: Array<{ code?: number | undefined; reason?: string | undefined }> = [];
  const sent: string[] = [];
  const socket = {
    data: {
      kind: "agent-voice-live" as const,
      userID,
      sessionID,
      projectID: "proj-1",
      agentID: "agent-1",
    },
    send(payload: string) {
      sent.push(payload);
      return payload.length;
    },
    close(code?: number, reason?: string) {
      closedCalls.push({ code, reason });
    },
  } as unknown as ServerWebSocket<AgentVoiceLiveSocketData>;
  return { socket, closedCalls, sent };
}

function createVoiceHandlerMockDb(options: {
  accessResult?: { develop: boolean; manage: boolean } | { throwError: Error } | null;
  agentRow?: { id: string; capabilities: unknown } | null;
}) {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (options.agentRow ? [options.agentRow] : []),
        }),
      }),
    }),
  };
  const client = {
    begin: async () => {
      if (options.accessResult && "throwError" in options.accessResult) {
        throw options.accessResult.throwError;
      }
      return options.accessResult ?? null;
    },
  };
  return { db, client } as unknown as ReturnType<typeof createDatabase>;
}

describe("Agents Studio security hardening", () => {
  describe("agent-voice-live SSRF & host injection defenses", () => {
    test.each([
      ["AWS IMDS metadata SSRF", "http://169.254.169.254/latest/meta-data"],
      ["arbitrary HTTPS host", "https://evil.example/token"],
      ["query string smuggling", "https://oauth2.googleapis.com/token?redirect=evil"],
      ["userinfo host spoofing", "https://oauth2.googleapis.com/token@evil.example"],
      ["http downgrade", "http://oauth2.googleapis.com/token"],
      ["trailing slash mismatch", "https://oauth2.googleapis.com/token/"],
      ["non-string token_uri", 12345],
    ])(
      "exchangeGoogleServiceAccountToken rejects untrusted token_uri (%s)",
      async (_label, uri) => {
        const sa = JSON.stringify({
          client_email: "svc@project.iam.gserviceaccount.com",
          private_key: "not-used-before-validation",
          token_uri: uri,
          project_id: "demo-project",
        });
        await expect(
          exchangeGoogleServiceAccountToken(sa, AbortSignal.timeout(1_000)),
        ).rejects.toThrow(/token_uri/i);
      },
    );

    test.each([
      [undefined, "europe-west4"],
      ["", "europe-west4"],
      ["  ", "europe-west4"],
      ["europe-west4", "europe-west4"],
      ["us-central1", "us-central1"],
      ["asia-northeast1", "asia-northeast1"],
    ])("resolveVertexVoiceRegion accepts valid GCP region %p", (raw, expected) => {
      expect(resolveVertexVoiceRegion(raw)).toBe(expected);
    });

    test.each([
      ["subdomain injection", "us-central1.evil.example#"],
      ["userinfo injection", "europe-west4@evil.example"],
      ["path injection", "us-central1/../../evil"],
      ["query injection", "us-central1?x=1"],
      ["uppercase", "US-CENTRAL1"],
      ["missing digits", "us-central"],
      ["localhost", "localhost"],
    ])("resolveVertexVoiceRegion rejects injected region (%s)", (_label, raw) => {
      expect(() => resolveVertexVoiceRegion(raw)).toThrow(/Invalid VERTEX_VOICE_REGION/i);
    });

    test.each([
      [
        undefined,
        DEFAULT_OPENAI_REALTIME_MODEL,
        "OPENAI_REALTIME_MODEL",
        DEFAULT_OPENAI_REALTIME_MODEL,
      ],
      ["  ", DEFAULT_VERTEX_VOICE_MODEL, "VERTEX_VOICE_MODEL", DEFAULT_VERTEX_VOICE_MODEL],
      [
        "gpt-realtime-2026",
        DEFAULT_OPENAI_REALTIME_MODEL,
        "OPENAI_REALTIME_MODEL",
        "gpt-realtime-2026",
      ],
      [
        "gemini-2.5-flash-live",
        DEFAULT_GEMINI_LIVE_MODEL,
        "GEMINI_LIVE_MODEL",
        "gemini-2.5-flash-live",
      ],
    ])("resolveVoiceModelId accepts valid/default model %p", (raw, fallback, envKey, expected) => {
      expect(resolveVoiceModelId(raw, fallback, envKey)).toBe(expected);
    });

    test.each([
      ["query smuggling", "gpt-4o&evil=1"],
      ["path traversal", "../secret-model"],
      ["whitespace", "gpt 4o"],
      ["fragment injection", "gemini#evil"],
    ])("resolveVoiceModelId rejects unsafe model id (%s)", (_label, raw) => {
      expect(() =>
        resolveVoiceModelId(raw, DEFAULT_OPENAI_REALTIME_MODEL, "OPENAI_REALTIME_MODEL"),
      ).toThrow(/Invalid OPENAI_REALTIME_MODEL/i);
    });

    test.each([
      {
        label: "OpenAI Realtime ignores process.env.OPENAI_API_KEY when missing from OpenBao env",
        provider: "openai-realtime" as const,
        envKey: "OPENAI_API_KEY",
        envVal: "sk-leaked-process-env-key",
        expectedSnippet: "Missing OPENAI_API_KEY in Project Environment",
      },
      {
        label:
          "Gemini Live ignores process.env.GOOGLE_GENERATIVE_AI_API_KEY when missing from OpenBao env",
        provider: "google-gemini-live" as const,
        envKey: "GOOGLE_GENERATIVE_AI_API_KEY",
        envVal: "AIza-leaked-process-env-key",
        expectedSnippet: "Missing Google Gemini Live credentials in Project Environment",
      },
      {
        label:
          "Gemini Live ignores process.env.GOOGLE_SERVICE_ACCOUNT_JSON when missing from OpenBao env",
        provider: "google-gemini-live" as const,
        envKey: "GOOGLE_SERVICE_ACCOUNT_JSON",
        envVal: '{"client_email":"svc@test","private_key":"key"}',
        expectedSnippet: "Missing Google Gemini Live credentials in Project Environment",
      },
    ])(
      "strict Project Environment credential isolation: $label",
      async ({ provider, envKey, envVal, expectedSnippet }) => {
        const previous = process.env[envKey];
        process.env[envKey] = envVal;
        try {
          let selectCall = 0;
          const db = {
            select: () => ({
              from: () => ({
                where: () => {
                  selectCall += 1;
                  if (selectCall === 1) {
                    return {
                      limit: async () => [
                        {
                          name: "Voice Agent",
                          instructions: "Be concise.",
                          capabilities: { voice: { mode: "realtime", provider } },
                        },
                      ],
                    };
                  }
                  return {
                    limit: async () => [{ environments: {} }],
                  };
                },
              }),
            }),
          };
          const handler = createAgentVoiceLiveHandler({
            database: { db, client: {} } as unknown as ReturnType<typeof createDatabase>,
            environmentSecrets: { configured: true, read: async () => undefined },
          });
          const fake = createFakeVoiceSocket("user-strict-env");
          handler.open(fake.socket);
          await Bun.sleep(25);
          expect(fake.sent.some((msg) => msg.includes(expectedSnippet))).toBe(true);
          expect(fake.closedCalls.length).toBeGreaterThan(0);
        } finally {
          if (previous === undefined) delete process.env[envKey];
          else process.env[envKey] = previous;
        }
      },
    );
  });

  describe("agent-voice-live authorization, concurrency caps, and revocation", () => {
    test.each([
      {
        label: "missing userID returns 401",
        userID: "",
        accessResult: { develop: true, manage: false },
        expected: { ok: false, status: 401 },
      },
      {
        label: "CommandError forbidden returns 403 without throwing",
        userID: "user-disabled",
        accessResult: { throwError: new CommandError("forbidden", "Account access is disabled") },
        expected: { ok: false, status: 403 },
      },
      {
        label: "CommandError not-found returns 404 without throwing",
        userID: "user-outsider",
        accessResult: { throwError: new CommandError("not-found", "Project not found") },
        expected: { ok: false, status: 404 },
      },
      {
        label: "product contributor without develop/manage returns 403",
        userID: "user-contrib",
        accessResult: { develop: false, manage: false },
        expected: { ok: false, status: 403 },
      },
    ])("authorizeUpgrade: $label", async ({ userID, accessResult, expected }) => {
      const handler = createAgentVoiceLiveHandler({
        database: createVoiceHandlerMockDb({
          accessResult,
          agentRow: {
            id: "agent-1",
            capabilities: { voice: { mode: "realtime", provider: "google-gemini-live" } },
          },
        }),
      });
      const res = await handler.authorizeUpgrade(userID, "proj-1", "agent-1");
      expect(res.ok).toBe(expected.ok);
      if (!res.ok) expect(res.status).toBe(expected.status);
    });

    test("enforces per-user cap (2), global cap (32), revokeUser, and sweep", async () => {
      let resolveBootstrap: (() => void) | undefined;
      const pendingAgentQuery = new Promise<Array<{ id: string; capabilities: unknown }>>(
        (resolve) => {
          resolveBootstrap = () => resolve([]);
        },
      );
      let authorizeMode = true;
      const db = {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: () =>
                authorizeMode
                  ? Promise.resolve([
                      {
                        id: "agent-1",
                        capabilities: {
                          voice: { mode: "realtime", provider: "google-gemini-live" },
                        },
                      },
                    ])
                  : pendingAgentQuery,
            }),
          }),
        }),
      };
      const client = {
        begin: async () => ({ develop: true, manage: false }),
      };
      const handler = createAgentVoiceLiveHandler({
        database: { db, client } as unknown as ReturnType<typeof createDatabase>,
      });

      // Open 2 sessions for user-a
      authorizeMode = false;
      const a1 = createFakeVoiceSocket("user-a");
      const a2 = createFakeVoiceSocket("user-a");
      handler.open(a1.socket);
      handler.open(a2.socket);

      // 3rd session for user-a is rejected with 429
      authorizeMode = true;
      const thirdForA = await handler.authorizeUpgrade("user-a", "proj-1", "agent-1");
      expect(thirdForA).toMatchObject({ ok: false, status: 429 });
      expect(MAX_AGENT_VOICE_SESSIONS_PER_USER).toBe(2);

      // Revoking user-a closes both sockets with 1008 and restores capacity
      handler.revokeUser("user-a");
      expect(a1.closedCalls[0]?.code).toBe(1008);
      expect(a2.closedCalls[0]?.code).toBe(1008);
      const afterRevoke = await handler.authorizeUpgrade("user-a", "proj-1", "agent-1");
      expect(afterRevoke).toEqual({ ok: true });

      // Fill global capacity (32 sessions across 16 users)
      authorizeMode = false;
      const sockets: ReturnType<typeof createFakeVoiceSocket>[] = [];
      for (let i = 0; i < MAX_AGENT_VOICE_GLOBAL_SESSIONS; i += 1) {
        const s = createFakeVoiceSocket(`user-${Math.floor(i / 2)}`);
        sockets.push(s);
        handler.open(s.socket);
      }

      // 33rd session for a brand new user is rejected with 429
      authorizeMode = true;
      const overGlobal = await handler.authorizeUpgrade("user-overflow", "proj-1", "agent-1");
      expect(overGlobal).toMatchObject({ ok: false, status: 429 });

      // sweep revokes unauthorized users and leaves authorized users open
      await handler.sweep((data) => data.userID !== "user-0");
      expect(sockets[0]?.closedCalls[0]?.code).toBe(1008);
      expect(sockets[1]?.closedCalls[0]?.code).toBe(1008);
      expect(sockets[2]?.closedCalls).toHaveLength(0);

      // Clean up remaining open sessions
      for (const s of sockets) handler.close(s.socket);
      resolveBootstrap?.();
    });
  });

  describe("mcp-app-frame CSP injection and exfiltration blocking", () => {
    test("CSP tightens img-src to data: blob: without https:", () => {
      expect(SANDBOX_CSP_META).toContain("img-src data: blob:;");
      expect(SANDBOX_CSP_META).not.toContain("https:");
    });

    test.each([
      [
        "HTML comment spoofed <head> before script",
        "<!--<head>--><script>new Image().src='https://evil.example'</script>",
        (out: string) => {
          const cspIdx = out.indexOf(SANDBOX_CSP_META);
          const commentIdx = out.indexOf("<!--<head>-->");
          const scriptIdx = out.indexOf("<script>");
          expect(cspIdx).toBeGreaterThan(-1);
          expect(cspIdx).toBeLessThan(commentIdx);
          expect(cspIdx).toBeLessThan(scriptIdx);
        },
      ],
      [
        "HTML comment spoofed <head> before real <head>",
        "<!doctype html><!--<head>--><html><head><script>ok()</script></head><body>hi</body></html>",
        (out: string) => {
          expect(out).toContain(
            `<!--<head>--><html><head>${SANDBOX_CSP_META}<script>ok()</script>`,
          );
        },
      ],
      [
        "script appearing before real <head>",
        "<!doctype html><html><!--<head>--><script>early()</script><head></head></html>",
        (out: string) => {
          const cspIdx = out.indexOf(SANDBOX_CSP_META);
          const scriptIdx = out.indexOf("<script>");
          expect(cspIdx).toBeGreaterThan(-1);
          expect(cspIdx).toBeLessThan(scriptIdx);
        },
      ],
      [
        "abrupt-closing HTML5 comment before real <head>",
        "<!--><head><script>ok()</script></head>",
        (out: string) => {
          expect(out).toBe(`<!--><head>${SANDBOX_CSP_META}<script>ok()</script></head>`);
        },
      ],
      [
        "<head> tag with quoted > attribute",
        '<head data-x=">"><script>ok()</script></head>',
        (out: string) => {
          expect(out).toBe(`<head data-x=">">${SANDBOX_CSP_META}<script>ok()</script></head>`);
        },
      ],
      [
        "plain HTML fragment without <head>",
        "<div>Hello</div>",
        (out: string) => {
          expect(out).toBe(
            `<!doctype html><html><head>${SANDBOX_CSP_META}</head><body><div>Hello</div></body></html>`,
          );
        },
      ],
    ])("withSandboxCsp handles %s", (_label, html, verify) => {
      verify(withSandboxCsp(html));
    });
  });

  describe("agent-workspace-exec cross-user personal workspace isolation", () => {
    test.each([
      {
        label: "never selects another user's connected personal workspace",
        rows: [
          {
            workspaceId: "ws-other-personal",
            kind: "personal",
            ownerUserId: "user-b",
            attemptId: "att-1",
          },
        ],
        userID: "user-a",
        expected: null,
      },
      {
        label: "selects caller's own connected personal workspace over shared ticket workspace",
        rows: [
          { workspaceId: "ws-ticket", kind: "ticket", ownerUserId: null, attemptId: "att-t" },
          {
            workspaceId: "ws-other-personal",
            kind: "personal",
            ownerUserId: "user-b",
            attemptId: "att-b",
          },
          {
            workspaceId: "ws-own-personal",
            kind: "personal",
            ownerUserId: "user-a",
            attemptId: "att-a",
          },
        ],
        userID: "user-a",
        expected: "ws-own-personal",
      },
      {
        label: "falls back to shared ticket workspace when caller has no personal workspace",
        rows: [
          {
            workspaceId: "ws-other-personal",
            kind: "personal",
            ownerUserId: "user-b",
            attemptId: "att-b",
          },
          { workspaceId: "ws-ticket", kind: "ticket", ownerUserId: null, attemptId: "att-t" },
        ],
        userID: "user-a",
        expected: "ws-ticket",
      },
    ])("findAwakeWorkspaceID: $label", async ({ rows, userID, expected }) => {
      const mockDb = {
        db: {
          select: () => ({
            from: () => ({
              innerJoin: () => ({
                where: () => ({
                  orderBy: () => ({
                    limit: async () => rows,
                  }),
                }),
              }),
            }),
          }),
        },
      } as unknown as ReturnType<typeof createDatabase>;
      const runtimeHub = { connected: () => true };
      const id = await findAwakeWorkspaceID(mockDb, runtimeHub, "proj-1", userID);
      expect(id).toBe(expected);
    });
  });

  describe("Agents Studio RBAC helper", () => {
    test.each([
      ["rejects contributor", { develop: false, manage: false }, false],
      ["allows developer", { develop: true, manage: false }, true],
      ["allows manager", { develop: false, manage: true }, true],
      ["allows developer + manager", { develop: true, manage: true }, true],
    ])("requireDeveloperOrManagerAuthority %s", async (_label, authority, allowed) => {
      const requireMember = async () =>
        authority as Awaited<ReturnType<typeof requireDeveloperOrManagerAuthority>>;
      if (allowed) {
        await expect(
          requireDeveloperOrManagerAuthority(requireMember, "u1", "p1"),
        ).resolves.toMatchObject(authority);
      } else {
        await expect(
          requireDeveloperOrManagerAuthority(requireMember, "u1", "p1"),
        ).rejects.toMatchObject({ code: "forbidden", status: 403 });
      }
    });

    test.each([
      ["rejects no-access member", { contribute: false, develop: false, manage: false }, false],
      ["allows contributor", { contribute: true, develop: false, manage: false }, true],
      ["allows developer", { contribute: true, develop: true, manage: false }, true],
      ["allows manager", { contribute: false, develop: false, manage: true }, true],
    ])("requireContributorOrHigherAuthority %s", async (_label, authority, allowed) => {
      const requireMember = async () =>
        authority as Awaited<ReturnType<typeof requireContributorOrHigherAuthority>>;
      if (allowed) {
        await expect(
          requireContributorOrHigherAuthority(requireMember, "u1", "p1"),
        ).resolves.toMatchObject(authority);
      } else {
        await expect(
          requireContributorOrHigherAuthority(requireMember, "u1", "p1"),
        ).rejects.toMatchObject({ code: "forbidden", status: 403 });
      }
    });
  });

  describe("agent-workspace-exec compile-error preservation", () => {
    test.each<{
      label: string;
      stdout: string;
      stderr: string;
      expected: WorkspaceAgentExecutionResult;
    }>([
      {
        label: "preserves marked compile-error from src/mastra import failure",
        stdout: `__KABIRO_AGENT_RUN_RESULT__:${JSON.stringify({
          found: false,
          reason: "compile-error",
          error: "Cannot find module '@mastra/pg' from 'src/mastra/index.ts'",
        })}`,
        stderr: "",
        expected: {
          executed: false,
          reason: "compile-error",
          error: "Cannot find module '@mastra/pg' from 'src/mastra/index.ts'",
        },
      },
      {
        label: "preserves marked error payload without explicit reason",
        stdout: `__KABIRO_AGENT_RUN_RESULT__:${JSON.stringify({
          found: false,
          error: "SyntaxError: Unexpected token '}' in src/mastra/tools/billing.ts",
        })}`,
        stderr: "",
        expected: {
          executed: false,
          reason: "compile-error",
          error: "SyntaxError: Unexpected token '}' in src/mastra/tools/billing.ts",
        },
      },
      {
        label: "preserves raw stderr when harness crashes before marker",
        stdout: "",
        stderr: "error: Expected ';' but found 'export' at src/mastra/index.ts:12:1",
        expected: {
          executed: false,
          reason: "compile-error",
          error: "error: Expected ';' but found 'export' at src/mastra/index.ts:12:1",
        },
      },
      {
        label: "returns plain executed:false when agent is not found even with stderr noise",
        stdout: `__KABIRO_AGENT_RUN_RESULT__:${JSON.stringify({ found: false, reason: "not-found" })}`,
        stderr: "ExperimentalWarning: something benign",
        expected: { executed: false },
      },
      {
        label: "parses valid workspace agent execution payload",
        stdout: `__KABIRO_AGENT_RUN_RESULT__:${JSON.stringify({
          found: true,
          ok: true,
          outputText: "Order #42 is shipped.",
          modelId: "gpt-4.1-mini",
          durationMs: 120,
          inputTokens: 15,
          outputTokens: 8,
          steps: [],
        })}`,
        stderr: "",
        expected: {
          executed: true,
          outputText: "Order #42 is shipped.",
          modelId: "gpt-4.1-mini",
          durationMs: 120,
          inputTokens: 15,
          outputTokens: 8,
          steps: [],
        },
      },
    ])("parseWorkspaceAgentStdout: $label", ({ stdout, stderr, expected }) => {
      expect(parseWorkspaceAgentStdout(stdout, stderr)).toEqual(expected);
    });

    test.each([
      [
        "missing package import",
        "src/mastra",
        "Cannot find package '@mastra/memory' imported from src/mastra/index.ts",
      ],
      [
        "TypeScript syntax failure",
        "apps/api/src/mastra",
        "SyntaxError: Unexpected identifier in apps/api/src/mastra/agents/support.ts",
      ],
    ])(
      "executeAgentTurn throws conflict CommandError on workspace compile-error (%s)",
      async (_label, mastraRoot, compileError) => {
        const ctx = {
          executeWorkspaceAgent: async () => ({
            executed: false as const,
            reason: "compile-error" as const,
            error: compileError,
          }),
        } as unknown as ProjectAgentsContext;

        await expect(
          executeAgentTurn(ctx, {
            userID: "user-1",
            projectID: "proj-1",
            agentRow: {
              id: "agent-1",
              slug: "support",
              name: "Support",
              instructions: "Help customers.",
              skills: [],
              knowledgeDocs: [],
              reasoningEffort: null,
            } as unknown as AgentRow,
            message: "Check order status",
            history: [],
            memoryEnabled: true,
            modelId: "gpt-4.1-mini",
            connection: {} as never,
            tools: [],
            repoMatch: {
              id: "support",
              name: "Support",
              description: "",
              path: `${mastraRoot}/agents/support.ts`,
              mastraRoot,
              model: null,
              reasoningEffort: null,
              instructions: "",
              instructionsPreview: "",
              skills: [],
              knowledgeDocs: [],
              capabilities: {
                tools: [],
                mcpServers: [],
                voice: null,
                channels: [],
                guardrails: { pii: [], promptInjection: false, customProcessors: [] },
                scorers: [],
                schedules: [],
                a2a: { enabled: false },
              },
              evals: [],
              sourceCode: "",
            },
          }),
        ).rejects.toMatchObject({
          code: "conflict",
          message: expect.stringContaining(compileError),
        });
      },
    );
  });

  describe("Voice speak route, voice stdout bounds, and eval import parsing", () => {
    test.each<[string, string, EvalImportParseResult]>([
      [
        "JSON array",
        JSON.stringify([
          { name: "Refund policy", prompt: "Return after 20 days?", expected: "30-day window" },
        ]),
        {
          ok: true,
          cases: [
            { name: "Refund policy", prompt: "Return after 20 days?", expected: "30-day window" },
          ],
        },
      ],
      [
        "CSV with quoted commas and escaped quotes",
        'name,prompt,expected\nRefund,"Hello, ""damaged"" goods?","30-day window, order ID"\r\n',
        {
          ok: true,
          cases: [
            {
              name: "Refund",
              prompt: 'Hello, "damaged" goods?',
              expected: "30-day window, order ID",
            },
          ],
        },
      ],
      ["blank input", "   \n  ", { ok: false, error: "Paste JSON or CSV rows to import." }],
      [
        "malformed JSON",
        '[{"name":"Broken"',
        { ok: false, error: "Invalid JSON: check brackets and quotes." },
      ],
    ])("parseEvalImportText handles %s", (_label, raw, expected) => {
      expect(parseEvalImportText(raw)).toEqual(expected);
    });

    test.each([
      [
        "strips matching provider prefix",
        "openai/gpt-4.1-mini",
        "openai",
        "gpt-4.1",
        "gpt-4.1-mini",
      ],
      [
        "falls back when preferred mismatches provider",
        "claude-3-7-sonnet",
        "openai",
        "gpt-4.1",
        "gpt-4.1",
      ],
      [
        "accepts bare model matching provider",
        "gemini-2.5-flash",
        "google",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
      ],
      [
        "returns null when neither matches provider",
        "claude-3-7-sonnet",
        "openai",
        "google/gemini-2.5-pro",
        null,
      ],
      [
        "allows custom unprefixed model IDs",
        "custom-local-model",
        "openai",
        "gpt-4.1",
        "custom-local-model",
      ],
    ] as const)(
      "resolveCompatibleModelId: %s",
      (_label, preferred, provider, fallback, expected) => {
        expect(resolveCompatibleModelId(preferred, provider, fallback)).toBe(expected);
      },
    );
  });

  describe("System topology & Agents Studio read caching and transaction-free reads", () => {
    function createTableDispatchDb(tables: Map<unknown, unknown[]>) {
      let beginCalls = 0;
      const makeChain = (rows: unknown[]) => {
        const promise = Promise.resolve(rows);
        const chain = Object.assign(promise, {
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => promise,
        });
        return chain;
      };
      const database = {
        db: {
          select: () => ({
            from: (table: unknown) => makeChain(tables.get(table) ?? []),
          }),
        },
        client: {
          begin: async () => {
            beginCalls += 1;
            throw new Error("Pure read should not open a transaction via client.begin()");
          },
        },
      } as unknown as ReturnType<typeof createDatabase>;
      return { database, getBeginCalls: () => beginCalls };
    }

    test("system-topology caches repo scan by headSha with LRU eviction and avoids begin()", async () => {
      const incidents = Array.from({ length: 12 }, (_, idx) => ({
        id: `inc-${idx}`,
        title: `Incident ${idx}`,
        status: "queued" as const,
        context: JSON.stringify({ service: "api", route: `/r/${idx}` }),
        ticketId: null,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 60 - idx)),
      }));
      const tables = new Map<unknown, unknown[]>([
        [
          authUser,
          [
            {
              disabledAt: null,
              directoryDisabledAt: null,
              administratorSince: null,
              projectId: "proj-1",
              role: "developer",
              manageProject: false,
            },
          ],
        ],
        [
          project,
          [
            {
              id: "proj-1",
              name: "Demo",
              repositoryUrl: "https://forge.local/acme/demo.git",
              otelTopology: {},
            },
          ],
        ],
        [monitoringHook, []],
        [projectAgent, []],
        [projectAgentRun, []],
        [monitoringIncident, incidents],
        [projectRelease, []],
      ]);
      const { database, getBeginCalls } = createTableDispatchDb(tables);

      let headSha = "sha-a";
      let listFilesCalls = 0;
      let getOptionalFileCalls = 0;
      const forge = {
        getDefaultBranchCached: async () => ({ name: "main", headSha }),
        listFiles: async () => {
          listFilesCalls += 1;
          return [{ path: ".kabiro/system.json", size: 64 }];
        },
        getOptionalFile: async () => {
          getOptionalFileCalls += 1;
          return JSON.stringify({ components: [] });
        },
      } as unknown as ReturnType<typeof createForgejoClient>;

      const controller = createSystemTopologyController({
        database,
        forge,
        forgeOwner: "acme",
      });

      const first = await controller.snapshot("user-1", "proj-1");
      const second = await controller.snapshot("user-1", "proj-1");
      expect(listFilesCalls).toBe(1);
      expect(getOptionalFileCalls).toBe(1);
      expect(first.recentIncidents.map((i) => i.id)).toEqual(incidents.map((i) => i.id));
      expect(second.recentIncidents.map((i) => i.id)).toEqual(incidents.map((i) => i.id));

      // Advancing headSha misses cache and re-scans once.
      headSha = "sha-b";
      await controller.snapshot("user-1", "proj-1");
      expect(listFilesCalls).toBe(2);
      expect(getOptionalFileCalls).toBe(2);

      // Filling beyond 64 distinct SHAs evicts the oldest entry (sha-a).
      for (let i = 0; i < 64; i += 1) {
        headSha = `sha-fill-${i}`;
        await controller.snapshot("user-1", "proj-1");
      }
      const callsBeforeEvictedLookup = listFilesCalls;
      headSha = "sha-a";
      await controller.snapshot("user-1", "proj-1");
      expect(listFilesCalls).toBe(callsBeforeEvictedLookup + 1);
      expect(getBeginCalls()).toBe(0);
    });

    test("agents studio controller requireMember reads membership without client.begin()", async () => {
      const tables = new Map<unknown, unknown[]>([
        [
          authUser,
          [
            {
              disabledAt: null,
              directoryDisabledAt: null,
              administratorSince: null,
              projectId: "proj-1",
              role: "developer",
              manageProject: false,
            },
          ],
        ],
        [projectAgent, []],
        [projectAgentEval, []],
        [monitoringHook, []],
        [project, [{ environments: {} }]],
      ]);
      const { database, getBeginCalls } = createTableDispatchDb(tables);
      const controller = createProjectAgentsController({ database });
      const snap = await controller.snapshot("user-1", "proj-1", {
        includeRepo: false,
        includeRuns: false,
      });
      expect(snap.projectId).toBe("proj-1");
      expect(snap.agents).toEqual([]);
      expect(getBeginCalls()).toBe(0);
    });
  });
});
