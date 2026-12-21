import { describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import { mcpReviewInput } from "#domain/skills-and-mcp";
import { createSettingsAction } from "../../shared/settings-action";
import { createMCPOAuthCallback, publicMCPAddress, secureMCPFetch } from "./connections";
import { compileSourceToolSchema, mcpSourceAlias } from "./sources";

describe("MCP source aliases, schema compilation, SSRF egress, and OAuth callback", () => {
  test("validates aliases, schemas, private address blocks, and OAuth callback secrecy", async () => {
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
      mcpReviewInput.safeParse({ tools: ["list"] }).success,
      mcpReviewInput.safeParse({ tools: [] }).success,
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
});
