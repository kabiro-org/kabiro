import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { readServerConfig } from "./config";
import { createStaticAssets } from "./static-assets";

describe("server config and static security headers", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    KABIRO_FORGEJO_API_URL: "http://127.0.0.1:3001/api/v1",
    KABIRO_FORGEJO_OWNER: "kabiro-bot",
    KABIRO_FORGEJO_TOKEN: "tok-123",
  };

  test("readServerConfig parses defaults, enforces secrets outside loopback, and applies overrides", () => {
    expect(readServerConfig({ ...baseEnv })).toMatchObject({
      kabiroHost: "127.0.0.1",
      kabiroPort: "3000",
    });
    expect(() => readServerConfig({})).toThrow("Configure Kabiro Forgejo API");
    expect(() => readServerConfig({ KABIRO_FORGEJO_API_URL: "http://127.0.0.1:3001" })).toThrow(
      "owner and token",
    );
    expect(() => readServerConfig({ ...baseEnv, KABIRO_HOST: "0.0.0.0" })).toThrow(
      "KABIRO_AUTH_SECRET",
    );
    expect(
      readServerConfig({
        ...baseEnv,
        KABIRO_HOST: "0.0.0.0",
        KABIRO_AUTH_SECRET: "s",
        KABIRO_ADMIN_PASSWORD: "p",
        KABIRO_BASE_URL: "https://kabiro.example.com/sub",
        KABIRO_MODEL_BASE_URL: "https://m.example.com",
        KABIRO_MODEL_API_KEY: "k",
      }),
    ).toMatchObject({ kabiroOrigin: "https://kabiro.example.com", fallbackModelConfigured: true });
  });

  test("HTML responses set clickjacking and HSTS security headers", () =>
    withTempDir("kabiro-hints-", async (root) => {
      await writeFile(resolve(root, "index.html"), "<!doctype html><html><body></body></html>");
      const res = await createStaticAssets(root, {
        kabiroOrigin: "https://kabiro.example.com",
      })(new Request("https://kabiro.example.com/", { headers: { accept: "text/html" } }));
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
    }));
});
