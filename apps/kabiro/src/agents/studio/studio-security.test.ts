import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { EMPTY_AGENT_CAPABILITIES, type StudioAgentSummary } from "#domain/project-agents";
import {
  type AgentVoiceLiveSocketData,
  createAgentVoiceLiveHandler,
  MAX_AGENT_VOICE_SESSIONS_PER_USER,
} from "../../integrations/voice/live";
import {
  parseWorkspaceAgentStdout,
  resolveSystemAppChannel,
  type WorkspaceAgentExecutionResult,
} from "./agent-workspace-exec";
import { executeAgentTurn, type ProjectAgentsContext } from "./controller-views";
import { SANDBOX_CSP_META, withSandboxCsp } from "./agent-detail-helpers";

function createFakeLiveSocket(userID: string, sessionID = "sess-1") {
  const sent: Array<string | Uint8Array> = [];
  let closed = false;
  const socket = {
    data: {
      kind: "agent-voice-live" as const,
      userID,
      sessionID,
      projectID: "11111111-1111-4111-8111-111111111111",
      agentID: "support-agent",
    },
    send(payload: string | Uint8Array) {
      sent.push(payload);
      return 1;
    },
    close() {
      closed = true;
    },
  } as unknown as ServerWebSocket<AgentVoiceLiveSocketData>;
  return { socket, sent, isClosed: () => closed };
}

describe("Agent Studio thin Voice WebSocket Relay", () => {
  test("authorizes valid target, enforces per-user cap, and revokes sessions cleanly", async () => {
    const closedUpstreams: number[] = [];
    const hub = {
      openAppSocket: async () => {
        let ctrl: ReadableStreamDefaultController<{ messageType: 1 | 2; data: Uint8Array }> | null =
          null;
        const messages = new ReadableStream<{ messageType: 1 | 2; data: Uint8Array }>({
          start(c) {
            ctrl = c;
          },
        });
        return {
          protocol: "",
          messages,
          send: async () => undefined,
          close: () => {
            closedUpstreams.push(1);
            try {
              ctrl?.close();
            } catch {
              /* already closed */
            }
          },
        };
      },
    };
    const handler = createAgentVoiceLiveHandler({
      runtimeHub: hub,
      resolveVoiceTarget: async (userID) =>
        userID === "outsider"
          ? { ok: false, status: 403, error: "Forbidden" }
          : {
              ok: true,
              attemptID: "att-1",
              channel: "app-api",
              path: "/voice/live",
              headers: {},
            },
    });

    expect(await handler.authorizeUpgrade("", "p1", "support-agent")).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(await handler.authorizeUpgrade("outsider", "p1", "support-agent")).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await handler.authorizeUpgrade("u1", "p1", "support-agent")).toEqual({ ok: true });

    const sockets = Array.from({ length: MAX_AGENT_VOICE_SESSIONS_PER_USER }, (_, i) =>
      createFakeLiveSocket("u1", `s-${i}`),
    );
    for (const s of sockets) handler.open(s.socket);
    await Bun.sleep(15);

    const capped = await handler.authorizeUpgrade("u1", "p1", "support-agent");
    expect(capped).toMatchObject({ ok: false, status: 429 });

    const extra = createFakeLiveSocket("u1", "s-extra");
    handler.open(extra.socket);
    expect(extra.isClosed()).toBe(true);

    handler.revokeUser("u1");
    expect(sockets.every((s) => s.isClosed())).toBe(true);
    expect(closedUpstreams.length).toBeGreaterThanOrEqual(1);
  });

  test("rejects oversized frames (>128 KiB)", async () => {
    const handler = createAgentVoiceLiveHandler({
      runtimeHub: {
        openAppSocket: async () => ({
          protocol: "",
          messages: new ReadableStream(),
          send: async () => undefined,
          close: () => undefined,
        }),
      },
      resolveVoiceTarget: async () => ({
        ok: true,
        attemptID: "att-1",
        channel: "app",
        path: "/voice",
        headers: {},
      }),
    });
    const fake = createFakeLiveSocket("u1");
    handler.open(fake.socket);
    await Bun.sleep(10);
    handler.message(fake.socket, "x".repeat(130 * 1024));
    expect(fake.isClosed()).toBe(true);
  });
});

describe("MCP App sandbox CSP & workspace execution parser", () => {
  test("withSandboxCsp enforces network/navigation isolation while allowing HTTPS images", () => {
    expect(SANDBOX_CSP_META).toContain("img-src data: blob: https:");
    expect(SANDBOX_CSP_META).toContain("connect-src 'none'");
    expect(SANDBOX_CSP_META).toContain("form-action 'none'");
    expect(SANDBOX_CSP_META).toContain("navigate-to 'none'");

    const wrapped = withSandboxCsp("<!doctype html><html><head><title>Card</title></head></html>");
    expect(wrapped).toContain(SANDBOX_CSP_META);
    expect(wrapped.indexOf(SANDBOX_CSP_META)).toBeLessThan(wrapped.indexOf("<title>"));
  });

  test("resolveSystemAppChannel maps primaryApp to app and secondary apps to app-<id>", () => {
    const sys = {
      version: 1 as const,
      primaryApp: "web",
      apps: [
        { id: "web", label: "Web", command: ["bun", "dev"], port: 3000, healthPath: "/health" },
        { id: "api", label: "API", command: ["bun", "api"], port: 7071, healthPath: "/health" },
      ],
    };
    expect(resolveSystemAppChannel("web", sys)).toBe("app");
    expect(resolveSystemAppChannel("api", sys)).toBe("app-api");
    expect(resolveSystemAppChannel("api", null)).toBe("app-api");
  });

  const stdoutCases: Array<{
    label: string;
    stdout: string;
    stderr: string;
    expected: WorkspaceAgentExecutionResult;
  }> = [
    {
      label: "valid Mastra harness payload",
      stdout:
        'log\n__KABIRO_AGENT_RUN_RESULT__:{"found":true,"ok":true,"outputText":"Hi","modelId":"google/gemini-3.5-flash-lite","durationMs":42,"inputTokens":10,"outputTokens":5,"steps":[]}',
      stderr: "",
      expected: {
        executed: true,
        runtimeKind: "mastra",
        outputText: "Hi",
        modelId: "google/gemini-3.5-flash-lite",
        durationMs: 42,
        inputTokens: 10,
        outputTokens: 5,
        steps: [],
      },
    },
    {
      label: "compile error surfaces cleanly",
      stdout:
        '__KABIRO_AGENT_RUN_RESULT__:{"found":false,"reason":"compile-error","error":"SyntaxError"}',
      stderr: "",
      expected: { executed: false, reason: "compile-error", error: "SyntaxError" },
    },
    {
      label: "missing marker with stderr",
      stdout: "",
      stderr: "Cannot find module",
      expected: { executed: false, reason: "compile-error", error: "Cannot find module" },
    },
  ];

  test.each(stdoutCases)("parseWorkspaceAgentStdout: $label", ({ stdout, stderr, expected }) => {
    expect(parseWorkspaceAgentStdout(stdout, stderr)).toEqual(expected);
  });

  test("executeAgentTurn surfaces adapter/compile errors instead of silent fallback", async () => {
    const agent: StudioAgentSummary = {
      slug: "support",
      id: "support",
      name: "Support",
      description: "",
      path: ".kabiro/agents.json",
      source: "manifest",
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
  });
});
