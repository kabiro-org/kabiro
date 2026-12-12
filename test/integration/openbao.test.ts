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
import { localOpenBao } from "../fixtures/openbao";

test("pinned OpenBao encrypts persistent values, limits Kabiro credentials and survives a sealed restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-owned-openbao-"));
  const service = await localOpenBao(directory);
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
  async function docker(...args: string[]) {
    const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "ignore" });
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) throw new Error("Owned OpenBao test command failed");
    return output;
  }
  try {
    const configuration = await service.start();
    expect(
      (await docker("inspect", "--format", "{{.Config.User}}", service.container)).trim(),
    ).toBe(`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`);
    const adapter = createOpenBaoEnvironmentSecrets({
      address: configuration.KABIRO_OPENBAO_URL,
      tokenFile: configuration.KABIRO_OPENBAO_TOKEN_FILE,
      caFile: configuration.KABIRO_OPENBAO_CA_FILE,
    });
    expect(await adapter.read(key)).toBeUndefined();
    await adapter.create(key, value);
    expect(await adapter.read(key)).toEqual(value);
    await expect(adapter.create(key, value)).rejects.toThrow("unavailable");
    const token = (await readFile(configuration.KABIRO_OPENBAO_TOKEN_FILE, "utf8")).trim();
    const administrative = await fetch(`${configuration.KABIRO_OPENBAO_URL}/v1/sys/mounts`, {
      tls: { ca: await readFile(configuration.KABIRO_OPENBAO_CA_FILE, "utf8") },
      headers: { "X-Vault-Token": token },
    });
    expect(administrative.status).toBe(403);
    const deletion = await fetch(`${configuration.KABIRO_OPENBAO_URL}/v1/kabiro/data/${key}`, {
      tls: { ca: await readFile(configuration.KABIRO_OPENBAO_CA_FILE, "utf8") },
      method: "DELETE",
      headers: { "X-Vault-Token": token },
    });
    expect(deletion.status).toBe(403);
    expect(
      JSON.parse(await readFile(join(service.directory, "bootstrap.json"), "utf8")).root_token ===
        "",
    ).toBe(true);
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
    // Owned policy-version drift exercises the scoped administrator upgrade after root revocation.
    const policyFile = join(service.directory, "kabiro-policy-version");
    const policyVersion = await readFile(policyFile, "utf8");
    const adminFile = join(service.directory, "kabiro-admin-login.json");
    const adminLogin = await readFile(adminFile, "utf8");
    await writeFile(policyFile, "owned-outdated-policy-version", { mode: 0o600 });
    await service.start();
    expect(await readFile(policyFile, "utf8")).toBe(policyVersion);
    expect(await readFile(adminFile, "utf8")).toBe(adminLogin);
    expect(await adapter.read(key)).toEqual(value);
    const kv = createOpenBaoKV({
      address: configuration.KABIRO_OPENBAO_URL,
      tokenFile: configuration.KABIRO_OPENBAO_TOKEN_FILE,
      caFile: configuration.KABIRO_OPENBAO_CA_FILE,
    });
    const modelKey = `models/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    const importKey = `imports/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    const deployTargetKey = `deploy-targets/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    const agentRuntimeKey = `agent-runtimes/${crypto.randomUUID()}/${crypto.randomUUID()}`;
    const secret = z.object({ value: z.string() });
    await kv.create(modelKey, { value: "owned-model-sentinel" }, secret);
    expect(await kv.read(modelKey, secret)).toEqual({ value: "owned-model-sentinel" });
    await kv.create(deployTargetKey, { value: "owned-deploy-target-sentinel" }, secret);
    expect(await kv.read(deployTargetKey, secret)).toEqual({
      value: "owned-deploy-target-sentinel",
    });
    await kv.create(agentRuntimeKey, { value: "owned-agent-runtime-sentinel" }, secret);
    expect(await kv.read(agentRuntimeKey, secret)).toEqual({
      value: "owned-agent-runtime-sentinel",
    });
    await kv.put("deploy-oidc/signing-key", { value: "owned-oidc-key-v1" }, secret);
    expect(await kv.read("deploy-oidc/signing-key", secret)).toEqual({
      value: "owned-oidc-key-v1",
    });
    await kv.put("deploy-oidc/signing-key", { value: "owned-oidc-key-v2" }, secret);
    expect(await kv.read("deploy-oidc/signing-key", secret)).toEqual({
      value: "owned-oidc-key-v2",
    });
    await kv.create(importKey, { value: "owned-import-sentinel" }, secret);
    const mcp = createMCPSecrets({
      address: configuration.KABIRO_OPENBAO_URL,
      tokenFile: configuration.KABIRO_OPENBAO_TOKEN_FILE,
      caFile: configuration.KABIRO_OPENBAO_CA_FILE,
    });
    const connectionId = crypto.randomUUID();
    const mcpCommandId = crypto.randomUUID();
    const mcpKey = `mcp/${connectionId}/${mcpCommandId}`;
    const material = {
      verifier: "owned-verifier",
      tokens: { token_type: "Bearer", access_token: "owned-mcp-encrypted-sentinel" },
    };
    const mcpFingerprint = (value: unknown) =>
      createHmac("sha256", "owned-fingerprint-key").update(canonicalMCPJSON(value)).digest("hex");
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
    const readable = await fetch(`${configuration.KABIRO_OPENBAO_URL}/v1/kabiro/data/${mcpKey}`, {
      tls: { ca: await readFile(configuration.KABIRO_OPENBAO_CA_FILE, "utf8") },
      headers: { "X-Vault-Token": token },
    });
    expect(readable.status).toBe(200);
    await readable.body?.cancel();
    const replacement = await fetch(
      `${configuration.KABIRO_OPENBAO_URL}/v1/kabiro/data/${mcpKey}`,
      {
        tls: { ca: await readFile(configuration.KABIRO_OPENBAO_CA_FILE, "utf8") },
        method: "POST",
        headers: { "X-Vault-Token": token, "content-type": "application/json" },
        body: JSON.stringify({ data: mcpValue }),
      },
    );
    expect(replacement.status).toBe(403);
    await kv.removeImport(importKey);
    expect(await kv.read(importKey, secret)).toBeUndefined();
    await expect(kv.removeImport(modelKey)).rejects.toThrow("Only temporary");
    const unauthenticatedRoot = await fetch(
      `${configuration.KABIRO_OPENBAO_URL}/v1/sys/generate-root/attempt`,
      { tls: { ca: await readFile(configuration.KABIRO_OPENBAO_CA_FILE, "utf8") } },
    );
    expect(unauthenticatedRoot.ok).toBe(false);
    expect(
      JSON.parse(await readFile(join(service.directory, "bootstrap.json"), "utf8")).root_token ===
        "",
    ).toBe(true);
    // The local scoped AppRole renews credentials after a long stopped session.
    await writeFile(configuration.KABIRO_OPENBAO_TOKEN_FILE, "expired-owned-token", {
      mode: 0o600,
    });
    await service.start();
    expect(await adapter.read(key)).toEqual(value);
  } finally {
    await service.dispose();
    await rm(directory, { recursive: true });
  }
}, 60_000);
