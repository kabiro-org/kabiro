import { readFile, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { normalizeMCPTools } from "../../apps/kabiro/src/integrations/mcp/controller-library";
import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import type { MonitoringRateLimiter } from "../../apps/kabiro/src/integrations/monitoring/rate-limit";
import { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { seedProjectGraph, withMockHttpServer } from "./integration-helpers";
import { eventually, kabiroProcess } from "./kabiro-process";

export async function monitoringFixture(
  options: { readIssue?: (id: string) => string; rateLimiter?: MonitoringRateLimiter } = {},
) {
  const host = await kabiroProcess();
  const database = host.connect();
  const userId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const hookId = crypto.randomUUID();
  let calls = 0;
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "Owned monitoring source", version: "1" });
    server.registerTool(
      "read_issue",
      {
        description:
          "Read one monitoring incident by its exact issue identifier from the alert reference or context.",
        inputSchema: z.object({
          id: z
            .string()
            .describe("Exact monitoring issue identifier, not a Project ID or file path."),
        }),
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        calls++;
        return {
          content: [
            {
              type: "text",
              text:
                options.readIssue?.(id) ?? `Owned issue ${id}: invoice is null at src/invoice.ts:1`,
            },
          ],
        };
      },
    );
    return server;
  });
  const mcp = createMCPConnections(
    database,
    {
      configured: false,
      read: async () => undefined,
      create: async () => {
        throw new Error("The owned public source has no credentials");
      },
    },
    "owned-monitoring-secret",
    "https://kabiro.example",
    (url, init) => handler.fetch(new Request(url, init)),
  );
  const controller = createMonitoringController(
    database,
    "owned-monitoring-secret",
    "https://kabiro.example",
    () => {},
    options.rateLimiter ? { rateLimiter: options.rateLimiter } : undefined,
  );
  const routes = createMonitoringRoutes(controller);
  async function addSource(scope: "personal" | "project") {
    const id = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    await mcp.library.save(
      {
        libraryId: id,
        revisionId,
        expectedRevision: 0,
        scope,
        ...(scope === "project" ? { projectId } : {}),
        content: {
          name: `Owned ${scope} monitoring source`,
          description: "Owned monitoring fixture",
          endpoint: "https://owned.example/mcp",
          provider: "custom",
          authentication: "none",
          roles: ["planning", "build"],
        },
      },
      userId,
    );
    await mcp.connect(id, userId, {
      commandId: crypto.randomUUID(),
      revisionId,
      expectedVersion: 0,
    });
    const full = await database.client.begin((sql) => mcp.library.connectionIn(sql, id));
    const tool = normalizeMCPTools(full.tools)[0];
    if (!tool) throw new Error("Owned source tool missing");
    await mcp.library.review(id, userId, full.version, [{ name: tool.name, digest: tool.digest }]);
    return { id, revisionId };
  }
  try {
    await seedProjectGraph(database.client, {
      userId,
      userName: "Owned Autofix manager",
      email: `${userId}@monitoring.test`,
      admin: true,
      projectId,
      projectSlug: `monitoring-${projectId}`,
      projectName: "Owned Autofix Project",
      repositoryUrl: "https://forge.example/owned/monitoring.git",
      membership: false,
    });
    const source = await addSource("project");
    const saved = await controller.save(projectId, userId, {
      id: hookId,
      commandId: crypto.randomUUID(),
      expectedVersion: 0,
      name: "Owned Autofix",
      connectionIds: [source.id],
      enabled: true,
    });
    if (!saved.url) throw new Error("Owned webhook URL missing");
    const url = saved.url;
    async function receive(fingerprint = "invoice-error") {
      const response = await routes.intake(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Invoice exception",
            fingerprint,
            url: "https://owned.example/issues/42",
            context: { stack: "src/invoice.ts:1" },
          }),
        }),
      );
      if (response?.status !== 202) throw new Error("Owned webhook delivery failed");
      const [row] = await database.client<{ id: string }[]>`
        SELECT id FROM kabiro.monitoring_incident WHERE hook_id=${hookId} ORDER BY received_at DESC,id DESC LIMIT 1`;
      if (!row) throw new Error("Owned incident missing");
      return row.id;
    }
    return {
      database,
      userId,
      projectId,
      hookId,
      source,
      url,
      mcp,
      controller,
      routes,
      addSource,
      receive,
      sourceCalls: () => calls,
      async dispose() {
        await handler.close();
        await database.client.end();
        await host.dispose();
      },
    };
  } catch (cause) {
    await handler.close();
    await database.client.end();
    await host.dispose();
    throw cause;
  }
}

export async function ownedMonitoringForge(
  directory: string,
  id: string,
  network?: string,
  publicURL?: string,
) {
  z.uuid().parse(id);
  if (publicURL) {
    const url = new URL(publicURL);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error("An exact owned Forge public HTTPS origin is required");
    publicURL = `${url.origin}/`;
  }
  const container = `kabiro-owned-monitoring-forge-${id}`;
  const volumes = [`${container}-data`, `${container}-config`];
  const image =
    "codeberg.org/forgejo/forgejo:17.0.0-rootless@sha256:6554520f7574602100b7d6620c6ac5b18cec30325f823777497eac36234f5cf8";
  const owner = "kabiro-mutation";
  const tokenFile = resolve(directory, "forge-token");
  const originFile = resolve(directory, "forge-origin");
  const publicFile = resolve(directory, "forge-public-origin");
  async function docker(...args: string[]) {
    const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "ignore" });
    const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (status !== 0)
      throw new Error(`Owned monitoring Forge ${args[0]} failed. Sensitive output suppressed.`);
    return output.trim();
  }
  async function requireOwnership() {
    const found = await docker(
      "inspect",
      "--format",
      '{{index .Config.Labels "kabiro.owned-monitoring-forge"}}',
      container,
    );
    if (found !== id) throw new Error("Owned monitoring Forge identity differs");
  }
  const existing = await docker(
    "ps",
    "--all",
    "--filter",
    `name=^${container}$`,
    "--format",
    "{{.Names}}",
  );
  const readOptional = (file: string) =>
    readFile(file, "utf8").catch((cause: unknown) => {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw cause;
    });
  const savedPublic = await readOptional(publicFile);
  if (savedPublic !== undefined && savedPublic !== publicURL)
    throw new Error("Owned Forge public origin differs from retained configuration");
  if (publicURL && savedPublic === undefined) {
    if (existing) throw new Error("Retained Forge has no recorded public HTTPS origin");
    await writeFile(publicFile, publicURL, { mode: 0o600, flag: "wx" });
  }
  let origin = await readOptional(originFile);
  if (!origin) {
    if (existing) throw new Error("Retained monitoring Forge has no recorded origin");
    origin = await withMockHttpServer(
      () => new Response(),
      async ({ server }) => {
        const reserved = `http://127.0.0.1:${server.port}`;
        await writeFile(originFile, reserved, { mode: 0o600, flag: "wx" });
        return reserved;
      },
    );
  }
  const address = new URL(origin.trim());
  if (address.hostname !== "127.0.0.1" || address.protocol !== "http:" || !address.port)
    throw new Error("Invalid owned monitoring Forge origin");
  origin = address.origin;
  if (existing) {
    await requireOwnership();
    const temporary = JSON.parse(
      await docker("inspect", "--format", "{{json .HostConfig.Tmpfs}}", container),
    );
    if (temporary?.["/var/lib/gitea"] || temporary?.["/etc/gitea"])
      throw new Error(
        "Retained monitoring Forge used volatile storage. Preserve it for inspection; do not adopt replacement data.",
      );
    await docker("start", container);
  } else {
    for (const volume of volumes) {
      await docker("volume", "create", "--label", `kabiro.owned-monitoring-forge=${id}`, volume);
      const label = await docker(
        "volume",
        "inspect",
        "--format",
        '{{index .Labels "kabiro.owned-monitoring-forge"}}',
        volume,
      );
      if (label !== id) throw new Error("Owned monitoring Forge volume identity differs");
    }
    await docker(
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "0",
      "--entrypoint",
      "sh",
      "--mount",
      `type=volume,src=${volumes[0]},dst=/var/lib/gitea`,
      "--mount",
      `type=volume,src=${volumes[1]},dst=/etc/gitea`,
      image,
      "-c",
      "chown -R 1000:1000 /var/lib/gitea /etc/gitea",
    );
    await docker(
      "run",
      "--detach",
      "--name",
      container,
      ...(network ? ["--network", network, "--network-alias", "forge"] : []),
      "--label",
      `kabiro.owned-monitoring-forge=${id}`,
      "--mount",
      `type=volume,src=${volumes[0]},dst=/var/lib/gitea`,
      "--mount",
      `type=volume,src=${volumes[1]},dst=/etc/gitea`,
      "--env",
      "FORGEJO__security__INSTALL_LOCK=true",
      "--env",
      "FORGEJO__database__DB_TYPE=sqlite3",
      "--env",
      "FORGEJO__service__DISABLE_REGISTRATION=true",
      "--env",
      "FORGEJO__actions__ENABLED=true",
      ...(publicURL ? ["--env", `FORGEJO__server__ROOT_URL=${publicURL}`] : []),
      "--publish",
      `127.0.0.1:${address.port}:3000`,
      image,
    );
  }
  const port = (await docker("port", container, "3000/tcp")).split(":").at(-1);
  if (!port || !/^\d+$/.test(port)) throw new Error("Owned monitoring Forge port is missing");
  const waitHealthy = (label: string) =>
    eventually(
      () => fetch(`${origin}/api/healthz`, { signal: AbortSignal.timeout(1000) }).catch(() => null),
      (response) => response?.ok === true,
      label,
      30_000,
    );
  await waitHealthy("Owned monitoring Forge did not become healthy");
  let token = await readOptional(tokenFile);
  if (!token) {
    if (existing)
      throw new Error(
        "Retained monitoring Forge has no observed token; do not replace its identity",
      );
    await docker(
      "exec",
      container,
      "forgejo",
      "admin",
      "user",
      "create",
      "--username",
      owner,
      "--random-password",
      "--email",
      `${id}@monitoring.test`,
      "--must-change-password=false",
      "--admin=true",
    );
    token = await docker(
      "exec",
      container,
      "forgejo",
      "admin",
      "user",
      "generate-access-token",
      "--username",
      owner,
      "--token-name",
      `monitoring-${id}`,
      "--scopes",
      "all",
      "--raw",
    );
    await writeFile(tokenFile, token, { mode: 0o600, flag: "wx" });
  }
  return {
    container,
    origin,
    owner,
    token,
    async execute(args: string[]) {
      await requireOwnership();
      return docker("exec", container, "forgejo", ...args);
    },
    async reload() {
      await requireOwnership();
      await docker("restart", container);
      await waitHealthy("Owned monitoring Forge did not restart");
    },
    async api(path: string, method = "GET", body?: unknown) {
      const response = await fetch(`${origin}/api/v1/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok)
        throw new Error(`Owned monitoring Forge API ${method} ${path}: ${response.status}`);
      return response.status === 204 ? null : response.json();
    },
    async dispose() {
      await requireOwnership();
      await docker("rm", "--force", container);
      for (const volume of volumes) {
        const label = await docker(
          "volume",
          "inspect",
          "--format",
          '{{index .Labels "kabiro.owned-monitoring-forge"}}',
          volume,
        );
        if (label !== id) throw new Error("Owned monitoring Forge volume cleanup refused");
        await docker("volume", "rm", volume);
      }
      await unlink(tokenFile);
    },
  };
}
