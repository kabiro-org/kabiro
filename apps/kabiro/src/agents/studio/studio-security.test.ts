import { describe, expect, mock, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { createDatabase } from "#db/client";
import { CommandError } from "../../shared/command-error";
import {
  type AgentVoiceLiveSocketData,
  createAgentVoiceLiveHandler,
  exchangeGoogleServiceAccountToken,
  MAX_AGENT_VOICE_GLOBAL_SESSIONS,
  MAX_AGENT_VOICE_SESSIONS_PER_USER,
  resolveVertexVoiceRegion,
} from "./agent-voice-live";
import { findAwakeWorkspaceID } from "./agent-workspace-exec";
import { requireDeveloperOrManagerAuthority } from "./controller-runs";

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
  });
});
