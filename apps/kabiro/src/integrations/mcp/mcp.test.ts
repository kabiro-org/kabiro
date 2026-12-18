import { describe, expect, spyOn, test } from "bun:test";
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createRoot, createSignal, flush, untrack } from "solid-js";
import { z } from "zod";
import { type MCPDefinition, mcpReviewInput } from "#domain/skills-and-mcp";
import { generateProjectResponse } from "../../agents/orchestrator/adapter";
import { scanRepositoryAdoption, validateAdoptionFiles } from "../../platform/setup/configuration";
import { createSettingsAction } from "../../shared/settings-action";
import { canonicalMCPJSON, mcpDigest } from "./controller-library";
import { createExternalKabiroMCP } from "./external";
import {
  createMCPNavigation,
  initialMCPDetailState,
  type MCPEntry,
  openMCPDraft,
  resolvePendingMCPSave,
  syncMCPDetailAfterLoad,
} from "./library-state";
import { createMCPOAuthCallback } from "./oauth-provider";
import { createRemoteMCP, publicMCPAddress, secureMCPFetch } from "./oauth-provider";
import { compileSourceToolSchema, evictCompiledMCPSchemas, mcpSourceAlias } from "./sources";

function mcpChatReply(
  id: string,
  model: string,
  message: Record<string, unknown>,
  toolCall: boolean,
) {
  const content = typeof message["content"] === "string" ? message["content"] : "";
  const toolCalls = Array.isArray(message["tool_calls"])
    ? (message["tool_calls"] as Array<{
        id: string;
        type: string;
        function: { name: string; arguments: string };
      }>)
    : [];
  const chunks: unknown[] = [];
  if (content) {
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    });
  }
  for (const [index, tc] of toolCalls.entries()) {
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index, id: tc.id, type: "function", function: tc.function }],
          },
          finish_reason: null,
        },
      ],
    });
  }
  chunks.push({
    id,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  });
  return new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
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

    const connId = crypto.randomUUID();
    const tool = {
      name: "source_cached_read",
      schemaKey: `${connId}:rev-1:digest-1`,
      description: "Read item",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      run: async () => ({ content: "", isError: false }),
    };
    const compiledFirst = compileSourceToolSchema(tool);
    expect(compileSourceToolSchema(tool)).toBe(compiledFirst);
    evictCompiledMCPSchemas(connId);
    expect(compileSourceToolSchema(tool)).not.toBe(compiledFirst);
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
      expect(authorized).toBeGreaterThanOrEqual(1);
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

describe("consolidated external Kabiro MCP surface", () => {
  test("exposes the 11 Greenfield Factory tools with instructions, validates adoption configs, and enforces kabiro:work on write actions", async () => {
    const userID = crypto.randomUUID();
    const handler = createExternalKabiroMCP({
      kabiroOrigin: "http://127.0.0.1",
      kabiroAuth: {
        mcpSession: async (request: Request) => {
          if (request.headers.get("x-owned-test-principal") !== userID)
            throw new Error("Unknown owned principal");
          return { userID, scopes: ["kabiro:read"] };
        },
      },
      planning: {
        listProjects: async () => ({
          projects: [{ id: crypto.randomUUID(), name: "Demo Project", slug: "demo" }],
        }),
      },
      setup: {
        readiness: async () => ({ ready: true }),
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
      },
      runtimeController: {
        start: async () => {
          throw new Error("Read actions must not start compute");
        },
        startPersisted: async () => {
          throw new Error("Read actions must not start compute");
        },
      },
    } as unknown as Parameters<typeof createExternalKabiroMCP>[0]);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    const client = new Client({ name: "owned-consolidated-mcp", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/api/mcp`), {
          requestInit: { headers: { "x-owned-test-principal": userID } },
        }),
      );
      expect(client.getInstructions()).toContain("projects({ action: 'overview', projectID })");
      const toolNames = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "agents",
        "conversations",
        "delivery",
        "projects",
        "releases",
        "setup",
        "system",
        "ticket",
        "wiki",
        "workspace",
      ]);

      const listed = await client.callTool({ name: "projects", arguments: { action: "list" } });
      expect(listed.isError).not.toBe(true);

      const badCfg = await client.callTool({
        name: "setup",
        arguments: {
          action: "validate",
          files: [{ path: ".kabiro/system.json", content: "{}" }],
        },
      });
      expect(badCfg.isError).not.toBe(true);
      const badText =
        "content" in badCfg ? badCfg.content.find((p) => p.type === "text") : undefined;
      expect(badText?.type === "text" && JSON.parse(badText.text).valid).toBe(false);

      const deniedWrite = await client.callTool({
        name: "workspace",
        arguments: { action: "pause", workspaceID: crypto.randomUUID() },
      });
      expect(deniedWrite.isError).toBe(true);
      const deniedText =
        "content" in deniedWrite ? deniedWrite.content.find((p) => p.type === "text") : undefined;
      expect(deniedText?.type === "text" && JSON.parse(deniedText.text).error.code).toBe(
        "forbidden",
      );
    } finally {
      await client.close();
      await server.stop(true);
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
  test("draft save idempotency, OAuth detail sync, activity transitions, and setup navigation isolation", async () => {
    const def: MCPDefinition = {
      name: "Sentry",
      description: "Read issues",
      endpoint: "https://mcp.sentry.dev/mcp",
      provider: "sentry",
      authentication: "oauth",
      roles: ["planning", "build"],
    };
    const opened = openMCPDraft(null, {
      content: def,
      monitoringSetup: true,
      projectId: "proj-1",
      projectName: "Demo",
    });
    const first = resolvePendingMCPSave(opened, def);
    const repeat = resolvePendingMCPSave(first.nextState, def);
    expect(repeat.submitted.input.libraryId).toBe(first.submitted.input.libraryId);
    expect(repeat.submitted.input.revisionId).toBe(first.submitted.input.revisionId);
    const edited = {
      ...first.nextState,
      draft: {
        ...first.nextState.draft,
        content: { ...first.nextState.draft.content, description: "Updated" },
      },
    };
    expect(edited.draft.content.description).toBe("Updated");
    expect(resolvePendingMCPSave(edited, edited.draft.content).submitted.input.revisionId).not.toBe(
      first.submitted.input.revisionId,
    );

    const baseEntry: MCPEntry = {
      id: "mcp-1",
      scope: "project",
      ownerId: null,
      projectId: "proj-1",
      editable: true,
      current: { id: "rev-1", revision: 1, digest: "d1", content: def },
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
    const auth = { ...initialMCPDetailState(), authorizationUrl: "https://auth.example/start" };
    expect(auth.authorizationUrl).toBe("https://auth.example/start");
    const sel = { ...auth, allowed: ["list_issues"] };
    if (!baseEntry.connection) throw new Error("expected connection");
    const synced = syncMCPDetailAfterLoad(sel, baseEntry, {
      ...baseEntry,
      connection: {
        ...baseEntry.connection,
        state: "ready",
        version: 2,
        allowedTools: ["get_issue"],
      },
    });
    expect(synced).toEqual({ token: "", allowed: ["get_issue"] });
    expect(synced.authorizationUrl).toBeUndefined();
    expect(
      mcpReviewInput.safeParse({
        expectedVersion: 1,
        tools: [{ name: "list_issues", digest: "a".repeat(64) }],
      }).success,
    ).toBe(true);
    expect(mcpReviewInput.safeParse({ expectedVersion: 1, tools: [] }).success).toBe(false);

    await createRoot(async (dispose) => {
      const action = createSettingsAction({ fallbackError: "Fallback" });
      expect(action.busy()).toBe(false);
      await action.run(async () => {}, { notice: "Saved" });
      expect(action.notice()).toBe("Saved");
      expect(action.error()).toBe("");
      await action.run(async () => {
        throw new Error("boom");
      });
      expect(action.error()).toBe("boom");
      expect(action.notice()).toBe("");
      action.reset();
      expect(action.error()).toBe("");
      dispose();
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
