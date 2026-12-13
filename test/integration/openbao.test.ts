import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createOpenBaoEnvironmentSecrets } from "../../apps/kabiro/src/coding/environments/openbao";
import { canonicalMCPJSON } from "../../apps/kabiro/src/integrations/mcp/controller-library";
import { createMCPSecrets } from "../../apps/kabiro/src/integrations/mcp/secrets";
import { createOpenBaoKV } from "../../apps/kabiro/src/platform/secrets/openbao";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { localOpenBao } from "../fixtures/openbao";

async function docker(...args: string[]) {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "ignore" });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error("Owned OpenBao test command failed");
  return output;
}

test("pinned OpenBao encrypts persistent values, limits Kabiro credentials and survives a sealed restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-owned-openbao-"));
  try {
    await withOwnedResource(
      () => localOpenBao(directory),
      async (service) => {
        const commandID = crypto.randomUUID();
        const key = `projects/${crypto.randomUUID()}/development/${commandID}`;
        const value = {
          commandID,
          fingerprint: "a".repeat(64),
          bundle: {
            variables: [
              {
                name: "API_KEY",
                value: "owned-encrypted-secret-sentinel",
                runtime: true,
                verification: false,
              },
            ],
          },
        };
        const configuration = await service.start();
        const baoOpts = {
          address: configuration.KABIRO_OPENBAO_URL,
          tokenFile: configuration.KABIRO_OPENBAO_TOKEN_FILE,
          caFile: configuration.KABIRO_OPENBAO_CA_FILE,
        };
        const ca = await readFile(configuration.KABIRO_OPENBAO_CA_FILE, "utf8");
        const token = (await readFile(configuration.KABIRO_OPENBAO_TOKEN_FILE, "utf8")).trim();
        const baoFetch = (path: string, init: RequestInit = {}, auth = true) =>
          fetch(`${configuration.KABIRO_OPENBAO_URL}${path}`, {
            ...init,
            tls: { ca },
            headers: {
              ...(auth ? { "X-Vault-Token": token } : {}),
              ...(init.headers as Record<string, string> | undefined),
            },
          });

        expect(
          (await docker("inspect", "--format", "{{.Config.User}}", service.container)).trim(),
        ).toBe(`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`);
        const adapter = createOpenBaoEnvironmentSecrets(baoOpts);
        expect(await adapter.read(key)).toBeUndefined();
        await adapter.create(key, value);
        expect(await adapter.read(key)).toEqual(value);
        await expect(adapter.create(key, value)).rejects.toThrow("unavailable");
        expect((await baoFetch("/v1/sys/mounts")).status).toBe(403);
        expect((await baoFetch(`/v1/kabiro/data/${key}`, { method: "DELETE" })).status).toBe(403);
        expect(
          JSON.parse(await readFile(join(service.directory, "bootstrap.json"), "utf8")).root_token,
        ).toBe("");
        expect(
          (
            await docker(
              "exec",
              service.container,
              "sh",
              "-c",
              "grep -R -l owned-encrypted-secret-sentinel /bao/data || true",
            )
          ).trim(),
        ).toBe("");

        await docker("restart", service.container);
        await service.start();
        expect(await adapter.read(key)).toEqual(value);

        const policyFile = join(service.directory, "kabiro-policy-version");
        const policyVersion = await readFile(policyFile, "utf8");
        const adminFile = join(service.directory, "kabiro-admin-login.json");
        const adminLogin = await readFile(adminFile, "utf8");
        await writeFile(policyFile, "owned-outdated-policy-version", { mode: 0o600 });
        await service.start();
        expect(await readFile(policyFile, "utf8")).toBe(policyVersion);
        expect(await readFile(adminFile, "utf8")).toBe(adminLogin);
        expect(await adapter.read(key)).toEqual(value);

        const kv = createOpenBaoKV(baoOpts);
        const secret = z.object({ value: z.string() });
        for (const [k, v] of [
          [`models/${crypto.randomUUID()}/${crypto.randomUUID()}`, "owned-model-sentinel"],
          [
            `agent-runtimes/${crypto.randomUUID()}/${crypto.randomUUID()}`,
            "owned-agent-runtime-sentinel",
          ],
        ] as const) {
          await kv.create(k, { value: v }, secret);
          expect(await kv.read(k, secret)).toEqual({ value: v });
        }

        const mcp = createMCPSecrets(baoOpts);
        const [connectionId, mcpCommandId] = [crypto.randomUUID(), crypto.randomUUID()];
        const mcpKey = `mcp/${connectionId}/${mcpCommandId}`;
        const material = {
          verifier: "owned-verifier",
          tokens: { token_type: "Bearer", access_token: "owned-mcp-encrypted-sentinel" },
        };
        const mcpFingerprint = (v: unknown) =>
          createHmac("sha256", "owned-fingerprint-key").update(canonicalMCPJSON(v)).digest("hex");
        const mcpValue = {
          connectionId,
          commandId: mcpCommandId,
          digest: mcpFingerprint(material),
          material,
        };
        await mcp.create(mcpKey, mcpValue);
        expect(await mcp.read(mcpKey)).toEqual(mcpValue);
        expect(mcpFingerprint((await mcp.read(mcpKey))?.material)).toBe(mcpValue.digest);
        await expect(mcp.create(mcpKey, mcpValue)).rejects.toThrow("unavailable");

        const readable = await baoFetch(`/v1/kabiro/data/${mcpKey}`);
        expect(readable.status).toBe(200);
        await readable.body?.cancel();
        expect(
          (
            await baoFetch(`/v1/kabiro/data/${mcpKey}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ data: mcpValue }),
            })
          ).status,
        ).toBe(403);
        expect((await baoFetch("/v1/sys/generate-root/attempt", {}, false)).ok).toBe(false);
        expect(
          JSON.parse(await readFile(join(service.directory, "bootstrap.json"), "utf8")).root_token,
        ).toBe("");

        await writeFile(configuration.KABIRO_OPENBAO_TOKEN_FILE, "expired-owned-token", {
          mode: 0o600,
        });
        await service.start();
        expect(await adapter.read(key)).toEqual(value);
      },
    );
  } finally {
    await rm(directory, { recursive: true });
  }
}, 60_000);
