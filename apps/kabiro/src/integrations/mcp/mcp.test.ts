import { describe, expect, spyOn, test } from "bun:test";
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createRoot, createSignal, flush, untrack } from "solid-js";
import { z } from "zod";
import type { MCPDefinition } from "#domain/conversation/mcp-library";
import { generateProjectResponse } from "../../agents/project-agent/adapter";
import { canonicalMCPJSON, mcpDigest } from "./controller";
import { createExternalKabiroMCP } from "./external";
import type { MCPEntry } from "./library-shared";
import {
  activeMCPDraft,
  applyMCPConnectResult,
  beginMCPLoad,
  finishMCPLoad,
  finishMCPMutation,
  initialMCPActivity,
  initialMCPDetailInteraction,
  initialMCPDraftState,
  isMCPBusy,
  isMCPLoading,
  mcpAuthorizationUrl,
  mcpStatusText,
  openMCPDraft,
  patchMCPDraftContent,
  patchMCPDraftScope,
  resolvePendingMCPSave,
  syncMCPDetailAfterLoad,
  toggleMCPToolSelection,
} from "./library-state";
import { createMCPNavigation } from "./navigation";
import { publicMCPAddress, secureMCPFetch } from "./network";
import { createMCPOAuthCallback } from "./oauth-callback";
import { createRemoteMCP } from "./remote";
import { mcpSourceAlias } from "./sources";

function mcpChatReply(
  id: string,
  model: string,
  message: Record<string, unknown>,
  toolCall: boolean,
) {
  return Response.json({
    id,
    object: "chat.completion",
    created: 1,
    model,
    choices: [{ index: 0, message, finish_reason: toolCall ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  });
}

describe("MCP planning, sources, network egress, canonical digests, and OAuth callback", () => {
  test("source aliases fit engine limits without collisions; canonical JSON & digests preserve array order", () => {
    const name = "a".repeat(128);
    const first = mcpSourceAlias("faca0001-0000-4000-8000-000000000001", name);
    const second = mcpSourceAlias("faca0001-0000-4000-8000-000000000002", name);
    expect(`kabiro_sources_${first}`.length).toBeLessThanOrEqual(64);
    expect(first).not.toBe(second);
    expect(first).not.toBe(
      mcpSourceAlias("faca0001-0000-4000-8000-000000000001", `${name.slice(0, 127)}b`),
    );
    const punctuated = mcpSourceAlias("owned", "logs.search/älerts");
    expect(punctuated).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(punctuated).not.toBe(mcpSourceAlias("owned", "logs_search_älerts"));

    const material = {
      verifier: "owned",
      tokens: { token_type: "Bearer", access_token: "owned", scope: ["read", "inspect"] },
    };
    const stored = {
      tokens: { scope: ["read", "inspect"], access_token: "owned", token_type: "Bearer" },
      verifier: "owned",
    };
    expect(canonicalMCPJSON(material)).toBe(canonicalMCPJSON(stored));
    expect(mcpDigest(material)).toBe(mcpDigest(stored));
    expect(mcpDigest(material)).not.toBe(
      mcpDigest({ ...stored, tokens: { ...stored.tokens, scope: ["inspect", "read"] } }),
    );
    expect(canonicalMCPJSON({ omitted: undefined, value: [undefined, null] })).toBe(
      '{"value":[null,null]}',
    );
  });

  test("Mastra planning consumes approved MCP tools and enforces required source before input requirements", async () => {
    let reqs = 0;
    let calls = 0;
    let authorized = 0;
    const planProvider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = await request.json();
        reqs++;
        const tool = body.tools?.find(
          (t: { function: { name: string } }) => t.function.name === "source_owned_read",
        );
        expect(tool?.function.parameters.properties.id.type).toBe("string");
        if (reqs === 2) expect(JSON.stringify(body.messages)).toContain("Owned external issue 42");
        return mcpChatReply(
          `owned-mcp-plan-${reqs}`,
          "owned-mcp-planning",
          reqs === 1
            ? {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "owned-read-call",
                    type: "function",
                    function: {
                      name: "source_owned_read",
                      arguments: JSON.stringify({ id: "42" }),
                    },
                  },
                ],
              }
            : {
                role: "assistant",
                content: JSON.stringify({
                  output: {
                    kind: "answer",
                    message: "The owned external issue was read.",
                    citations: [],
                  },
                }),
              },
          reqs === 1,
        );
      },
    });
    try {
      const result = await generateProjectResponse({
        mode: "plan",
        modelId: "owned-mcp-planning",
        connection: {
          baseURL: `http://127.0.0.1:${planProvider.port}/v1`,
          apiKey: "owned-model-fixture",
        },
        prompt: "Read the owned external issue",
        history: [],
        signal: AbortSignal.timeout(5000),
        research: {
          authorize: async () => void authorized++,
          search: async () => [],
          read: async () => {
            throw new Error("Not needed");
          },
        },
        mcpTools: [
          {
            name: "source_owned_read",
            description: "Read an owned issue",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
              additionalProperties: false,
            },
            run: async (args) => {
              expect(args).toEqual({ id: "42" });
              calls++;
              return { content: "Owned external issue 42", isError: false };
            },
          },
        ],
      });
      expect(result.kind).toBe("answer");
      expect({ calls, reqs }).toEqual({ calls: 1, reqs: 2 });
      expect(authorized).toBeGreaterThanOrEqual(2);
    } finally {
      await planProvider.stop(true);
    }

    let inputReqs = 0;
    let consulted = false;
    const inputProvider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = await request.json();
        inputReqs++;
        expect(JSON.stringify(body)).not.toContain("UNTRUSTED_MANUAL_GUIDANCE");
        expect(JSON.stringify(body)).not.toContain("The human explicitly invoked these skills");
        if (inputReqs === 1) {
          expect(body.tool_choice).toBe("required");
          expect(body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual([
            "source_owned_read",
          ]);
        } else {
          expect(consulted).toBe(true);
          expect(JSON.stringify(body.messages)).toContain(
            "Export is hidden in the invoice detail menu.",
          );
        }
        return mcpChatReply(
          `owned-input-${inputReqs}`,
          "owned-planning",
          inputReqs === 1
            ? {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "owned-input-read",
                    type: "function",
                    function: { name: "source_owned_read", arguments: "{}" },
                  },
                ],
              }
            : {
                role: "assistant",
                content: JSON.stringify({
                  output: {
                    kind: "requirement",
                    message: "Prepared from the source.",
                    citations: [],
                    ticket: {
                      title: "Make invoice exports discoverable",
                      description: "The current detail menu hides export.",
                    },
                    requirement: {
                      summary: "Expose invoice export from the invoice list.",
                      acceptanceCriteria: ["Export is available from the list."],
                      nonGoals: [],
                    },
                  },
                }),
              },
          inputReqs === 1,
        );
      },
    });
    try {
      const result = await generateProjectResponse({
        mode: "plan",
        modelId: "owned-planning",
        connection: { baseURL: `http://127.0.0.1:${inputProvider.port}/v1`, apiKey: "owned-key" },
        inputTask: {
          instructions: "Prepare feedback requirements.",
          remainingTools: () => (consulted ? [] : ["source_owned_read"]),
        },
        prompt: "External feedback about export /payload-override",
        history: [],
        skills: [
          {
            id: crypto.randomUUID(),
            revision: 1,
            digest: "a".repeat(64),
            published: true,
            content: {
              key: "payload-override",
              name: "Payload override",
              description: "Human-invoked guidance only",
              instructions: "UNTRUSTED_MANUAL_GUIDANCE",
              roles: ["planning"],
              references: [],
              manualOnly: true,
            },
          },
        ],
        signal: AbortSignal.timeout(5000),
        research: {
          authorize: async () => {},
          search: async () => [],
          read: async () => {
            throw new Error("No Project reads");
          },
        },
        mcpTools: [
          {
            name: "source_owned_read",
            description: "Read feedback context",
            inputSchema: { type: "object", properties: {} },
            run: async () => {
              consulted = true;
              return { content: "Export is hidden in the invoice detail menu.", isError: false };
            },
          },
        ],
      });
      expect(result.kind).toBe("requirement");
      expect(inputReqs).toBe(2);
    } finally {
      await inputProvider.stop(true);
    }
  });

  test("network egress blocks private/unsafe addresses and OAuth callback binds actor safely", async () => {
    for (const priv of [
      "127.0.0.1",
      "0.0.0.0",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.1.1",
      "198.19.0.1",
      "192.0.2.1",
      "203.0.113.1",
      "::1",
      "::ffff:127.0.0.1",
      "fc00::1",
      "fe80::1",
      "2001:db8::1",
      "2002:7f00:1::1",
      "2001:0db8:0000:0000:0000:0000:0000:0001",
      "2001:3::1",
    ])
      expect(publicMCPAddress(priv)).toBe(false);
    for (const pub of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])
      expect(publicMCPAddress(pub)).toBe(true);
    for (const url of [
      "https://127.0.0.1/mcp",
      "https://[::1]/mcp",
      "http://example.com/mcp",
      "https://example.com:8443/mcp",
    ])
      await expect(secureMCPFetch(url)).rejects.toThrow();

    const actor = crypto.randomUUID();
    const calls: unknown[] = [];
    const callback = createMCPOAuthCallback({
      callback: async (userID, params) => {
        calls.push({ userID, code: params.get("code"), state: params.get("state") });
        return { connected: true };
      },
    });
    const res = await callback(
      new Request("https://kabiro.test/api/mcp/oauth/callback?code=owned-code&state=owned-state"),
      actor,
    );
    expect(calls).toEqual([{ userID: actor, code: "owned-code", state: "owned-state" }]);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(res?.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await res?.text()).not.toContain("owned-code");
    expect(
      (
        await callback(
          new Request("https://kabiro.test/api/mcp/oauth/callback", { method: "POST" }),
          actor,
        )
      )?.status,
    ).toBe(405);
    for (const path of ["/api/mcp", "/api/mcp/choices", `/api/mcp/${crypto.randomUUID()}/connect`])
      expect(await callback(new Request(`https://kabiro.test${path}`), actor)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe("external MCP file paging", () => {
  async function withCheckoutPages<T>(
    content: Uint8Array,
    fn: (f: {
      reads: () => number;
      changeVersion: () => void;
      read: (
        offset: number,
        limit: number,
        expectedVersion?: string,
      ) => Promise<{
        result: { isError?: boolean };
        page: Record<string, unknown>;
      }>;
    }) => Promise<T>,
  ) {
    const workspaceID = crypto.randomUUID();
    const userID = crypto.randomUUID();
    let version = "owned-version";
    let reads = 0;
    const handler = createExternalKabiroMCP({
      kabiroOrigin: "http://127.0.0.1",
      kabiroAuth: {
        mcpSession: async (request: Request) => {
          if (request.headers.get("x-owned-test-principal") !== userID)
            throw new Error("Unknown owned principal");
          return { userID, scopes: ["kabiro:read"] };
        },
      },
      workspaceSources: {
        forward: async (id: string, actor: string, op: string, request: Request) => {
          expect([id, actor, op]).toEqual([workspaceID, userID, "read"]);
          expect(await request.json()).toEqual({ path: "text.txt" });
          reads++;
          return Response.json({ content: Buffer.from(content).toString("base64"), version });
        },
      },
      runtimeController: {
        start: async () => {
          throw new Error("Checkout paging must not start compute");
        },
        startPersisted: async () => {
          throw new Error("Checkout paging must not start compute");
        },
      },
    } as unknown as Parameters<typeof createExternalKabiroMCP>[0]);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    const client = new Client({ name: "owned-checkout-pages", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/api/mcp`), {
          requestInit: { headers: { "x-owned-test-principal": userID } },
        }),
      );
      return await fn({
        reads: () => reads,
        changeVersion: () => {
          version = "changed-version";
        },
        async read(offset, limit, expectedVersion) {
          const result = await client.callTool({
            name: "readFile",
            arguments: { workspaceID, path: "text.txt", offset, limit, expectedVersion },
          });
          if (!("content" in result)) throw new Error("Missing MCP content");
          const text = result.content.find((p) => p.type === "text");
          if (text?.type !== "text") throw new Error("Missing MCP text");
          return { result: result as { isError?: boolean }, page: JSON.parse(text.text) };
        },
      });
    } finally {
      await client.close();
      await server.stop(true);
    }
  }

  test("reconstructs multibyte text, respects 16KB split boundary, detects version conflicts, and rejects bad offsets/UTF-8", async () => {
    await withCheckoutPages(Buffer.from("A€B"), async (f) => {
      const p1 = await f.read(0, 2);
      expect(p1.result.isError).not.toBe(true);
      expect(p1.page).toMatchObject({ content: "A", nextOffset: 1, bytes: 5 });
      const p2 = await f.read(Number(p1.page["nextOffset"]), 3, String(p1.page["version"]));
      expect(p2.page).toMatchObject({ content: "€", nextOffset: 4, bytes: 5 });
      const p3 = await f.read(Number(p2.page["nextOffset"]), 1, String(p1.page["version"]));
      expect(p3.page).toMatchObject({ content: "B", nextOffset: null, bytes: 5 });
      expect(`${p1.page["content"]}${p2.page["content"]}${p3.page["content"]}`).toBe("A€B");

      f.changeVersion();
      const conflict = await f.read(1, 3, String(p1.page["version"]));
      expect(conflict.result.isError).toBe(true);
      expect(conflict.page["error"]).toEqual({
        code: "conflict",
        message: "File changed between pages",
      });
      expect(f.reads()).toBe(4);
    });

    const bigText = `A${"😀".repeat(4096)}B`;
    await withCheckoutPages(Buffer.from(bigText), async (f) => {
      const p1 = await f.read(0, 16384);
      expect(p1.result.isError).not.toBe(true);
      expect(Buffer.byteLength(String(p1.page["content"]))).toBe(16381);
      expect(p1.page["nextOffset"]).toBe(16381);
      const p2 = await f.read(16381, 4, String(p1.page["version"]));
      const p3 = await f.read(Number(p2.page["nextOffset"]), 1, String(p1.page["version"]));
      expect(p2.page["content"]).toBe("😀");
      expect(p3.page["nextOffset"]).toBeNull();
      expect(`${p1.page["content"]}${p2.page["content"]}${p3.page["content"]}`).toBe(bigText);
    });

    const bomText = "\ufeffA¢€😀B\ufeff\x00é界🦊";
    const bomBytes = Buffer.byteLength(bomText);
    await withCheckoutPages(Buffer.from(bomText), async (f) => {
      for (const limit of [4, 5, 6, 7]) {
        let offset = 0;
        let out = "";
        let version: string | undefined;
        for (;;) {
          const { result, page } = await f.read(offset, limit, version);
          expect(result.isError).not.toBe(true);
          expect(page["bytes"]).toBe(bomBytes);
          version ??= String(page["version"]);
          expect(page["version"]).toBe(version);
          const chunk = String(page["content"]);
          const len = Buffer.byteLength(chunk);
          expect(len).toBeLessThanOrEqual(limit);
          out += chunk;
          if (page["nextOffset"] === null) {
            expect(offset + len).toBe(bomBytes);
            break;
          }
          expect(page["nextOffset"]).toBe(offset + len);
          offset = Number(page["nextOffset"]);
        }
        expect(out).toBe(bomText);
      }
      expect((await f.read(bomBytes, 1)).page).toMatchObject({ content: "", nextOffset: null });
      const pastEnd = await f.read(bomBytes + 1, 1);
      expect(pastEnd.result.isError).toBe(true);
      expect((pastEnd.page["error"] as { code: string }).code).toBe("invalid");
    });

    await withCheckoutPages(Buffer.from("A¢€😀B"), async (f) => {
      for (const offset of [2, 4, 5, 7, 8, 9]) {
        const { result, page } = await f.read(offset, 4);
        expect(result.isError).toBe(true);
        expect(page["error"]).toMatchObject({ code: "invalid" });
        expect((page["error"] as { message: string }).message).toContain("character boundary");
      }
      for (const [offset, limit] of [
        [1, 1],
        [3, 2],
        [6, 3],
      ] as const) {
        const { result, page } = await f.read(offset, limit);
        expect(result.isError).toBe(true);
        expect((page["error"] as { message: string }).message).toContain("increase limit");
      }
    });

    for (const badBytes of [
      [0x80],
      [0xc0, 0xaf],
      [0xe0, 0x80, 0x80],
      [0xed, 0xa0, 0x80],
      [0xf0, 0x80, 0x80, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xf5, 0x80, 0x80, 0x80],
      [0xff],
      [0x41, 0xe2, 0x82],
      [0x41, 0xe2, 0x28, 0xa1],
      [0x41, 0xe2, 0x82, 0x42],
    ]) {
      await withCheckoutPages(Uint8Array.from(badBytes), async (f) => {
        const { result, page } = await f.read(0, 2);
        expect(result.isError).toBe(true);
        const err = page["error"] as { code: string; message: string };
        expect(err.code).toBe("invalid");
        expect(err.message).toContain("invalid encoding");
        expect(err.message).toContain("binary file transfer");
      });
    }
  });
});

describe("remote MCP cancellation", () => {
  test.each([
    "initialize",
    "notifications/initialized",
    "tools/list",
    "next-page",
    "catalogue-deadline",
    "oauth-discovery",
    "oauth-close",
  ] as const)("aborts %s and closes transport", async (phase) => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<Request>();
    const release = Promise.withResolvers<Response>();
    const methods: string[] = [];
    const oauth = phase.startsWith("oauth");
    const paginated = phase === "next-page" || phase === "catalogue-deadline";
    const deadlines: AbortController[] = [];
    const timeout =
      phase === "catalogue-deadline"
        ? spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
            expect(ms).toBe(30_000);
            const d = new AbortController();
            deadlines.push(d);
            return d.signal;
          })
        : undefined;
    const provider: OAuthClientProvider = {
      redirectUrl: "https://kabiro.example/callback",
      clientMetadata: { redirect_uris: ["https://kabiro.example/callback"] },
      state: () => "owned-state",
      clientInformation: () => undefined,
      tokens: () => undefined,
      saveTokens: async () => {},
      redirectToAuthorization: async () => {},
      saveCodeVerifier: async () => {},
      codeVerifier: () => "owned-verifier",
    };
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "Owned cancellation source", version: "1" });
      server.registerTool(
        "read",
        { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
        async () => ({ content: [{ type: "text", text: "Owned read" }] }),
      );
      return server;
    });
    const remote = createRemoteMCP(
      "https://source.example/mcp",
      oauth ? provider : undefined,
      async (input, init) => {
        const req = new Request(input, init);
        const block = () => {
          entered.resolve(req);
          req.signal.addEventListener("abort", () => release.reject(req.signal.reason), {
            once: true,
          });
          return release.promise;
        };
        if (oauth && req.url.includes(".well-known")) return block();
        if (req.method === "POST") {
          const msg = await req.clone().json();
          methods.push(msg.method);
          if (oauth)
            return new Response(null, {
              status: 401,
              headers: {
                "www-authenticate":
                  'Bearer resource_metadata="https://source.example/.well-known/oauth-protected-resource"',
              },
            });
          if (paginated && msg.method === "tools/list" && !msg.params?.cursor)
            return Response.json({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: [], nextCursor: "owned-next-page" },
            });
          if (
            msg.method === phase ||
            (paginated && msg.method === "tools/list" && msg.params?.cursor)
          )
            return block();
        }
        return handler.fetch(req);
      },
      controller.signal,
    );
    const closeSpy = spyOn(remote.transport, "close");
    const reqSpy = spyOn(remote.client, "request");
    const work = (async () => {
      try {
        await remote.connect();
        await remote.tools();
      } finally {
        await remote.close();
      }
    })();
    void work.catch(() => {});
    try {
      const req = await entered.promise;
      if (phase === "oauth-close") await remote.close();
      else if (phase === "catalogue-deadline") {
        expect(deadlines).toHaveLength(2);
        const pages = reqSpy.mock.calls.filter(([r]) => r.method === "tools/list");
        expect(pages).toHaveLength(2);
        const signals = pages.map(([, opts]) =>
          opts && "signal" in opts ? opts.signal : undefined,
        );
        expect(signals[0]).toBeInstanceOf(AbortSignal);
        expect(signals[0]).toBe(signals[1]);
        deadlines[1]?.abort(new Error("Owned catalogue deadline elapsed"));
      } else controller.abort(new Error("Owned caller stopped"));
      if (phase !== "catalogue-deadline") expect(req.signal.aborted).toBe(true);
      await expect(work).rejects.toThrow();
      expect(req.signal.aborted).toBe(true);
      expect(closeSpy).toHaveBeenCalled();
      expect(methods).not.toContain("tools/call");
      if (paginated) expect(methods.filter((m) => m === "tools/list")).toHaveLength(2);
    } finally {
      release.reject(new Error("Owned fixture released"));
      await remote.close();
      await work.catch(() => {});
      closeSpy.mockRestore();
      reqSpy.mockRestore();
      await handler.close();
      timeout?.mockRestore();
    }
  });

  test("refuses already-cancelled lifetime before sending a request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Owned caller already stopped"));
    let reqs = 0;
    const remote = createRemoteMCP(
      "https://source.example/mcp",
      undefined,
      async () => {
        reqs++;
        throw new Error("Must not dispatch");
      },
      controller.signal,
    );
    try {
      await expect(remote.connect()).rejects.toThrow();
      await expect(remote.tools()).rejects.toThrow();
      expect(reqs).toBe(0);
    } finally {
      await remote.close();
    }
  });
});

describe("MCP library state and navigation", () => {
  test("draft save idempotency, OAuth detail sync, activity transitions, and setup navigation isolation", () => {
    const def: MCPDefinition = {
      name: "Sentry",
      description: "Read issues",
      endpoint: "https://mcp.sentry.dev/mcp",
      provider: "sentry",
      authentication: "oauth",
      roles: ["planning", "build"],
    };
    const opened = openMCPDraft(initialMCPDraftState(), {
      content: def,
      monitoringSetup: true,
      projectId: "proj-1",
      projectName: "Demo",
    });
    if (opened.kind !== "draft") throw new Error("expected draft");
    const first = resolvePendingMCPSave(opened, def);
    const repeat = resolvePendingMCPSave(first.nextState, def);
    expect(repeat.submitted.input.libraryId).toBe(first.submitted.input.libraryId);
    expect(repeat.submitted.input.revisionId).toBe(first.submitted.input.revisionId);
    const edited = patchMCPDraftContent(first.nextState, { description: "Updated" });
    expect(activeMCPDraft(edited)?.content.description).toBe("Updated");
    if (edited.kind !== "draft") throw new Error("expected draft");
    expect(resolvePendingMCPSave(edited, edited.draft.content).submitted.input.revisionId).not.toBe(
      first.submitted.input.revisionId,
    );
    expect(activeMCPDraft(patchMCPDraftScope(edited, "system"))?.scope).toBe("system");

    const baseEntry: MCPEntry = {
      id: "mcp-1",
      scope: "project",
      ownerId: null,
      projectId: "proj-1",
      cover: null,
      editable: true,
      revisions: [{ id: "rev-1", revision: 1, digest: "d1", content: def }],
      connection: {
        id: "conn-1",
        revisionId: "rev-1",
        state: "authorizing",
        version: 1,
        tools: [],
        allowedTools: ["list_issues"],
        projectGrants: [],
        editable: true,
      },
    };
    const auth = applyMCPConnectResult(initialMCPDetailInteraction(), "https://auth.example/start");
    expect(auth.kind).toBe("authorizing");
    expect(mcpAuthorizationUrl(auth)).toBe("https://auth.example/start");
    const sel = toggleMCPToolSelection(auth, "list_issues", true);
    expect({ allowed: sel.allowed, confirmed: sel.confirmed }).toEqual({
      allowed: ["list_issues"],
      confirmed: false,
    });
    if (!baseEntry.connection) throw new Error("expected connection");
    const synced = syncMCPDetailAfterLoad({ ...sel, confirmed: true }, baseEntry, {
      ...baseEntry,
      connection: {
        ...baseEntry.connection,
        state: "review",
        version: 2,
        allowedTools: ["get_issue"],
      },
    });
    expect(synced).toMatchObject({ kind: "idle", confirmed: false, allowed: ["get_issue"] });
    expect(mcpAuthorizationUrl(synced)).toBeUndefined();

    const idle = initialMCPActivity();
    expect(beginMCPLoad(idle, true)).toBe(idle);
    const loading = beginMCPLoad(idle, false);
    expect(isMCPLoading(loading)).toBe(true);
    expect(mcpStatusText(loading)).toBe("Loading connections…");
    expect(finishMCPLoad(loading, false).kind).toBe("idle");
    const mutating = {
      kind: "mutating" as const,
      refreshing: false,
      message: "Saved",
      error: "",
      readError: "",
    };
    expect(isMCPBusy(mutating)).toBe(true);
    const refreshing = beginMCPLoad(mutating, false);
    expect(isMCPLoading(refreshing)).toBe(true);
    expect(finishMCPMutation(finishMCPLoad(refreshing, false))).toEqual({
      kind: "idle",
      message: "Saved",
      error: "",
      readError: "",
    });

    createRoot((dispose) => {
      const [setup, setSetup] = createSignal<string>();
      const nav = createMCPNavigation(setup);
      nav.setQuery("retained search");
      nav.setSelected("retained connection");
      nav.setFilters(true);
      flush();
      setSetup("first");
      flush();
      expect(untrack(nav.scope)).toBe("project");
      expect(untrack(nav.query)).toBe("");
      expect(untrack(nav.selected)).toBeUndefined();
      nav.setSelected("setup connection");
      flush();
      setSetup(undefined);
      flush();
      expect(untrack(nav.query)).toBe("retained search");
      expect(untrack(nav.selected)).toBe("retained connection");
      expect(untrack(nav.filters)).toBe(true);
      setSetup("second");
      flush();
      expect(untrack(nav.selected)).toBeUndefined();
      dispose();
    });
  });
});
