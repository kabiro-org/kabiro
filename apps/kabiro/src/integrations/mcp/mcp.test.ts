import { describe, expect, spyOn, test } from "bun:test";
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createRoot } from "solid-js";
import { z } from "zod";
import { mcpReviewInput } from "#domain/skills-and-mcp";
import { chatCompletionResponse } from "../../../../../test/fixtures/integration-helpers";
import { generateProjectResponse } from "../../agents/orchestrator/adapter";
import { scanRepositoryAdoption, validateAdoptionFiles } from "../../platform/setup/configuration";
import { createSettingsAction } from "../../shared/settings-action";
import {
  createMCPOAuthCallback,
  createRemoteMCP,
  publicMCPAddress,
  secureMCPFetch,
} from "./connections";
import { createExternalKabiroMCP } from "./external";
import { compileSourceToolSchema, mcpSourceAlias } from "./sources";

const reply = (
  id: string,
  msg: { content?: string | null; tool_calls?: Record<string, unknown>[] },
) =>
  chatCompletionResponse(
    true,
    { id, model: "m" },
    {
      ...(msg.content ? { content: msg.content } : {}),
      ...(msg.tool_calls ? { toolCalls: msg.tool_calls } : {}),
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    },
  );

describe("MCP sources, planning integration, egress, OAuth, external surface & cancellation", () => {
  test("source aliases, schema compilation, network egress, OAuth callback, and settings action lifecycle", async () => {
    const name = "a".repeat(128);
    const a1 = mcpSourceAlias("faca0001-0000-4000-8000-000000000001", name);
    expect([
      `kabiro_sources_${a1}`.length <= 64,
      a1 !== mcpSourceAlias("faca0001-0000-4000-8000-000000000002", name),
    ]).toEqual([true, true]);
    const compiled = compileSourceToolSchema({
      name: "source_read",
      description: "Read",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      run: async () => ({ content: "", isError: false }),
    });
    expect([compiled.safeParse({ id: "42" }).success, compiled.safeParse({}).success]).toEqual([
      true,
      false,
    ]);

    for (const priv of [
      "127.0.0.1",
      "10.1.2.3",
      "169.254.169.254",
      "::1",
      "::ffff:127.0.0.1",
      "fe80::1",
    ])
      expect(publicMCPAddress(priv)).toBe(false);
    expect([publicMCPAddress("1.1.1.1"), publicMCPAddress("2606:4700:4700::1111")]).toEqual([
      true,
      true,
    ]);
    for (const url of [
      "https://127.0.0.1/mcp",
      "http://example.com/mcp",
      "https://example.com:8443/mcp",
    ])
      await expect(secureMCPFetch(url)).rejects.toThrow();

    const actor = crypto.randomUUID();
    const calls: unknown[] = [];
    const cb = createMCPOAuthCallback({
      callback: async (userID, p) => {
        calls.push([userID, p.get("code"), p.get("state")]);
        return { connected: true };
      },
    });
    const res = await cb(
      new Request("https://kabiro.test/api/mcp/oauth/callback?code=c1&state=s1"),
      actor,
    );
    expect([
      calls,
      res?.status,
      res?.headers.get("cache-control"),
      (await res?.text())?.includes("c1"),
    ]).toEqual([[[actor, "c1", "s1"]], 200, "no-store", false]);
    expect([
      (
        await cb(
          new Request("https://kabiro.test/api/mcp/oauth/callback", { method: "POST" }),
          actor,
        )
      )?.status,
      await cb(new Request("https://kabiro.test/api/mcp"), actor),
    ]).toEqual([405, undefined]);

    expect([
      mcpReviewInput.safeParse({ expectedVersion: 1, tools: ["list"] }).success,
      mcpReviewInput.safeParse({ expectedVersion: 1, tools: [] }).success,
    ]).toEqual([true, false]);
    await createRoot(async (dispose) => {
      const action = createSettingsAction({ fallbackError: "Fallback" });
      await action.run(async () => {}, { notice: "Saved" });
      expect([action.notice(), action.error()]).toEqual(["Saved", ""]);
      await action.run(async () => {
        throw new Error("boom");
      });
      expect([action.error(), action.notice()]).toEqual(["boom", ""]);
      dispose();
    });
  });

  test("Orchestrator consumes approved MCP tools and enforces required input tools", async () => {
    let [calls, consulted] = [0, false];
    let step = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (r) => {
        const body = (await r.json()) as Record<string, unknown>;
        step++;
        if (step === 1) {
          expect(body["tool_choice"]).toBe("required");
          return reply("i1", {
            content: null,
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "source_owned_read", arguments: '{"id":"42"}' },
              },
            ],
          });
        }
        expect([consulted, JSON.stringify(body["messages"]).includes("Hidden export.")]).toEqual([
          true,
          true,
        ]);
        return reply("i2", {
          content: null,
          tool_calls: [
            {
              id: "obj",
              type: "function",
              function: {
                name: "generate_object",
                arguments: JSON.stringify({
                  output: {
                    kind: "requirement",
                    message: "Prepared.",
                    citations: [],
                    ticket: { title: "Expose export", description: "Hidden." },
                    requirement: {
                      summary: "Expose export.",
                      acceptanceCriteria: ["Visible."],
                      nonGoals: [],
                    },
                  },
                }),
              },
            },
          ],
        });
      },
    });
    try {
      const result = await generateProjectResponse({
        mode: "plan",
        modelId: "m",
        connection: { baseURL: `http://127.0.0.1:${srv.port}/v1`, apiKey: "k" },
        prompt: "Feedback",
        history: [],
        signal: AbortSignal.timeout(5000),
        research: {
          search: async () => [],
          read: async () => {
            throw new Error("Unused");
          },
        },
        inputTask: {
          instructions: "Prepare feedback.",
          remainingTools: () => (consulted ? [] : ["source_owned_read"]),
        },
        mcpTools: [
          {
            name: "source_owned_read",
            description: "Read",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
            run: async (a) => {
              expect(a).toEqual({ id: "42" });
              calls++;
              consulted = true;
              return { content: "Hidden export.", isError: false };
            },
          },
        ],
      });
      expect([result.kind, calls, step]).toEqual(["requirement", 1, 2]);
    } finally {
      await srv.stop(true);
    }
  });

  test("consolidated external MCP exposes 9 tools, validates adoption, and enforces kabiro:work", async () => {
    const userID = crypto.randomUUID();
    const handler = createExternalKabiroMCP({
      kabiroOrigin: "http://127.0.0.1",
      kabiroAuth: {
        mcpSession: async (r: Request) => {
          if (r.headers.get("x-p") !== userID) throw new Error("Denied");
          return { userID, scopes: ["kabiro:read"] };
        },
      },
      planning: {
        listProjects: async () => ({
          projects: [{ id: crypto.randomUUID(), name: "Demo", slug: "demo" }],
        }),
      },
      setup: {
        readiness: async () => ({ ready: true }),
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
      },
      runtimeController: {
        start: async () => {
          throw new Error("No compute");
        },
        startPersisted: async () => {
          throw new Error("No compute");
        },
      },
    } as unknown as Parameters<typeof createExternalKabiroMCP>[0]);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    const client = new Client({ name: "test-mcp", version: "1.0.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/api/mcp`), {
          requestInit: { headers: { "x-p": userID } },
        }),
      );
      expect(client.getInstructions()).toContain("projects({ action: 'overview', projectID })");
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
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
      const badCfg = await client.callTool({
        name: "setup",
        arguments: { action: "validate", files: [{ path: ".kabiro/system.json", content: "{}" }] },
      });
      const badText =
        "content" in badCfg ? badCfg.content.find((p) => p.type === "text") : undefined;
      expect(badText?.type === "text" && JSON.parse(badText.text).valid).toBe(false);
      const denied = await client.callTool({
        name: "workspace",
        arguments: { action: "pause", workspaceID: crypto.randomUUID() },
      });
      const deniedText =
        "content" in denied ? denied.content.find((p) => p.type === "text") : undefined;
      expect([
        denied.isError,
        deniedText?.type === "text" && JSON.parse(deniedText.text).error.code,
      ]).toEqual([true, "forbidden"]);
    } finally {
      await client.close();
      await server.stop(true);
    }
  });

  test.each(["initialize", "tools/list", "oauth-discovery"] as const)(
    "remote MCP aborts %s cleanly",
    async (phase) => {
      const [controller, entered, release] = [
        new AbortController(),
        Promise.withResolvers<Request>(),
        Promise.withResolvers<Response>(),
      ];
      const oauth = phase === "oauth-discovery";
      const provider: OAuthClientProvider = {
        redirectUrl: "https://kabiro.example/cb",
        clientMetadata: { redirect_uris: ["https://kabiro.example/cb"] },
        state: () => "s",
        clientInformation: () => undefined,
        tokens: () => undefined,
        saveTokens: async () => {},
        redirectToAuthorization: async () => {},
        saveCodeVerifier: async () => {},
        codeVerifier: () => "v",
      };
      const handler = createMcpHandler(() => {
        const s = new McpServer({ name: "Owned", version: "1" });
        s.registerTool(
          "read",
          { inputSchema: z.object({}), annotations: { readOnlyHint: true } },
          async () => ({ content: [{ type: "text", text: "ok" }] }),
        );
        return s;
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
            if (oauth)
              return new Response(null, {
                status: 401,
                headers: {
                  "www-authenticate":
                    'Bearer resource_metadata="https://source.example/.well-known/oauth-protected-resource"',
                },
              });
            if (msg.method === phase) return block();
          }
          return handler.fetch(req);
        },
        controller.signal,
      );
      const closeSpy = spyOn(remote.transport, "close");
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
        controller.abort(new Error("Stopped"));
        await expect(work).rejects.toThrow();
        expect([req.signal.aborted, closeSpy.mock.calls.length > 0]).toEqual([true, true]);
      } finally {
        release.reject(new Error("Done"));
        await remote.close();
        await work.catch(() => {});
        closeSpy.mockRestore();
        await handler.close();
      }
    },
  );
});
