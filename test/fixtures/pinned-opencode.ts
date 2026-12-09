import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { requirePublishedRuntimeArtifacts } from "../../scripts/kabiro/artifacts";
import upstream from "../../upstream.json";
import { buildModelID } from "./change-agent-turns";

export async function docker(...args: string[]) {
  const process = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, error, status] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (status !== 0) throw new Error(`Owned process fixture failed: ${args[0]}: ${error}`);
  return (args[0] === "logs" ? out + error : out).trim();
}

export async function observe<T>(
  read: () => Promise<T>,
  accepts: (value: T) => boolean,
  failure = "Owned process assertion did not become true",
  timeout = 15_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (accepts(value)) return value;
    await Bun.sleep(50);
  }
  throw new Error(failure);
}

export async function pinnedOpenCode(
  artifactImage?: string,
  serverBinary = process.env["KABIRO_OPENCODE_SERVER_TEST_BINARY"],
  providerBaseURL?: string,
  retainedProject?: string,
  expectedVersion = upstream.openCode.version,
  skillManifest?: {
    digest: string;
    files: Array<{ path: string; body: string; digest: string; executable: boolean }>;
  },
  nativeProvider?: {
    modelID: string;
    package: string;
    settings: Record<string, unknown>;
    model?: Record<string, unknown>;
  },
  directory = "/workspace/project",
) {
  artifactImage ??=
    process.env["KABIRO_OPENCODE_TEST_IMAGE"] ??
    (await requirePublishedRuntimeArtifacts(".kabiro"))["runtime-host"];
  // The default proof runs the same packaged OpenCode 2 server as Build.
  // Only an explicitly supplied candidate binary uses the upgrade harness.
  const packaged = !serverBinary;
  if (!/^(?:[a-zA-Z0-9.:/-]+@)?sha256:[a-f0-9]{64}$/.test(artifactImage))
    throw new Error("Owned OpenCode artifact requires an exact image digest");
  if (artifactImage.includes("@")) {
    // Publication uses a host port-forward alias. The identical manifest can
    // already be local without its cluster-only DNS name being a local alias.
    // Resolve only the exact digest, never a mutable tag or an older artifact.
    const digest = artifactImage.split("@").at(-1);
    const images = (await docker("image", "ls", "--digests", "--format", "{{json .}}"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { Repository: string; Digest: string });
    const local = images.find((image) => image.Digest === digest && image.Repository !== "<none>");
    if (!local)
      throw new Error(
        "Publish the exact OpenCode runtime artifact into local Docker before this native proof",
      );
    artifactImage = `${local.Repository}@${digest}`;
  }
  const id = crypto.randomUUID();
  const source = `kabiro-owned-opencode-artifact-${id}`;
  const container = `kabiro-owned-opencode-process-${id}`;
  const network = `kabiro-owned-opencode-network-${id}`;
  const scratch = await realpath(await mkdtemp(resolve(tmpdir(), "kabiro-opencode-process-")));
  const project = retainedProject ?? resolve(scratch, "project");
  await mkdir(project, { recursive: true });
  const evidence = resolve(".kabiro/test-results/opencode-process", id);
  await mkdir(evidence, { recursive: true });
  const created: string[] = [];
  const acknowledged = new Set<string>();
  let networkIntended = false;
  let networkAcknowledged = false;
  async function create(name: string, ...args: string[]) {
    created.push(name);
    await writeFile(
      resolve(evidence, "intent.json"),
      JSON.stringify({
        id,
        source,
        container,
        artifactImage,
        scratch,
        directory,
        ownerProcessID: process.pid,
        attempted: created,
        network,
      }),
      { mode: 0o600 },
    );
    await docker(...args);
    acknowledged.add(name);
  }
  async function dispose() {
    for (const name of [...created].reverse()) {
      const owner = await docker(
        "inspect",
        "--format",
        '{{index .Config.Labels "kabiro.owned-process-test"}}',
        name,
      ).catch((cause: unknown) => {
        if (cause instanceof Error && /no such (?:object|container)/i.test(cause.message)) {
          if (acknowledged.has(name)) return null;
          throw new Error(`Owned create outcome is unconfirmed; retain ${evidence}/intent.json`);
        }
        throw cause;
      });
      if (owner === null) {
        created.splice(created.indexOf(name), 1);
        continue;
      }
      if (owner !== id) throw new Error("Owned process cleanup refused");
      await docker("rm", "--force", "--volumes", name);
      created.splice(created.indexOf(name), 1);
    }
    if (networkIntended) {
      const owner = await docker(
        "network",
        "inspect",
        "--format",
        '{{index .Labels "kabiro.owned-process-test"}}',
        network,
      ).catch((cause: unknown) => {
        if (
          networkAcknowledged &&
          cause instanceof Error &&
          /(?:no such|not found)/i.test(cause.message)
        )
          return null;
        throw cause;
      });
      if (owner !== null) {
        if (owner !== id) throw new Error("Owned process network cleanup refused");
        await docker("network", "rm", network);
      }
      networkIntended = false;
    }
    await writeFile(resolve(evidence, "cleanup.json"), JSON.stringify({ removed: true }));
  }
  try {
    const label = `kabiro.owned-process-test=${id}`;
    await create(
      source,
      "create",
      "--pull=never",
      "--name",
      source,
      "--label",
      label,
      artifactImage,
    );
    networkIntended = true;
    await writeFile(
      resolve(evidence, "network-intent.json"),
      JSON.stringify({ network, owner: id }),
    );
    await docker("network", "create", "--label", label, network);
    networkAcknowledged = true;
    if (skillManifest)
      await Bun.write(resolve(scratch, "admitted-skills.json"), JSON.stringify(skillManifest));
    if (serverBinary) {
      const { copyFile } = await import("node:fs/promises");
      await copyFile(serverBinary, resolve(scratch, "opencode"));
    }
    await create(
      container,
      "run",
      "--detach",
      "--name",
      container,
      "--label",
      label,
      "--network",
      network,
      "--workdir",
      directory,
      "--env",
      `KABIRO_PROCESS_DIRECTORY=${directory}`,
      "--env",
      `KABIRO_PROCESS_MODEL_ID=${nativeProvider?.modelID ?? buildModelID}`,
      ...(nativeProvider
        ? ["--env", `KABIRO_PROCESS_NATIVE_PROVIDER=${JSON.stringify(nativeProvider)}`]
        : []),
      ...(providerBaseURL ? ["--env", `KABIRO_PROCESS_PROVIDER_URL=${providerBaseURL}`] : []),
      "--env",
      "KABIRO_PROCESS_NATIVE_SERVER=1",
      ...(skillManifest
        ? [
            "--env",
            "KABIRO_PROCESS_SKILL_MANIFEST=/owned-skills.json",
            "--mount",
            `type=bind,src=${resolve(scratch, "admitted-skills.json")},dst=/owned-skills.json,readonly`,
          ]
        : []),
      ...(packaged ? ["--env", "KABIRO_PROCESS_PACKAGED_SERVER=1"] : []),
      "--publish",
      "127.0.0.1::4096",
      "--publish",
      "127.0.0.1::4097",
      ...(!packaged
        ? [
            "--mount",
            `type=bind,src=${resolve(scratch, "opencode")},dst=/opt/kabiro/opencode,readonly`,
          ]
        : []),
      ...(!packaged
        ? [
            "--mount",
            `type=bind,src=${resolve("deploy/opencode-server")},dst=/owned-server,readonly`,
          ]
        : []),
      "--mount",
      `type=bind,src=${project},dst=${directory}`,
      "--mount",
      `type=bind,src=${resolve("test/fixtures")},dst=/owned-fixture,readonly`,
      ...(packaged ? ["--entrypoint", "node"] : []),
      packaged ? artifactImage : upstream.nodeDevelopment.image,
      ...(!packaged ? ["node"] : []),
      "/owned-fixture/opencode-process.mjs",
    );
    const port = (await docker("port", container, "4096/tcp")).split(":").at(-1);
    const controlPort = (await docker("port", container, "4097/tcp")).split(":").at(-1);
    const transport = (request: Request, path: string) => {
      const target = new Request(`http://127.0.0.1:${port}${path}`, request);
      target.headers.set(
        "authorization",
        `Basic ${Buffer.from("opencode:owned-opencode-server-password").toString("base64")}`,
      );
      return fetch(target, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
      });
    };
    const client = createOpenCodeClient(transport);
    // Read native identity for either the retained source or the upgraded artifact.
    const nativeInfo = async () => {
      const path = "/api/info";
      const response = await transport(new Request(`http://owned${path}`), path);
      if (!response.ok) throw new Error(`Owned server readiness failed: ${response.status}`);
      return response.json() as Promise<{ version: string }>;
    };
    const control = async (action = "", method = "GET") => {
      const response = await fetch(`http://127.0.0.1:${controlPort}/control${action}`, {
        method,
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`Owned process control failed: ${response.status}`);
      return response.json() as Promise<{
        pid: number;
        generation: number;
        running: boolean;
        providerRequests: number;
        heldRequests: number;
        heldCodingRequests: number;
        browserTools: string[];
        imageRequests: number;
        browserContextRequests: number;
        kabiroPolicyRequests: number;
        requiredSkillRequests: number;
        summaryRequests: number;
      }>;
    };
    await observe(
      async () => {
        try {
          await nativeInfo();
          return true;
        } catch {
          return false;
        }
      },
      (ready) => ready,
      "Owned native server did not become ready",
      45_000,
    );
    // Both readiness paths are read-only. Candidate discovery can return 503
    // during activation; observe this location without restarting or prompting.
    await observe(
      () =>
        client.model
          .list({ location: { directory } }, { signal: AbortSignal.timeout(10_000) })
          .then(() => true)
          .catch(() => false),
      (ready) => ready,
      "Owned native location did not become ready",
      45_000,
    );
    const version = `opencode v${(await nativeInfo()).version}`;
    if (version !== `opencode v${expectedVersion}`)
      throw new Error(`Pinned OpenCode version differs: ${version}`);
    console.log("Owned pinned process", { version, scratch });
    return {
      client,
      container,
      artifactImage,
      control,
      transport,
      dispose,
      scratch,
      diagnostics: async () => ({
        state: await docker("inspect", "--format", "{{json .State}}", container),
        logs: (await docker("logs", container)).slice(-4000),
      }),
    };
  } catch (cause) {
    if (acknowledged.has(container))
      console.log("Owned native server startup", (await docker("logs", container)).slice(-3000));
    try {
      await dispose();
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], "Owned process failed and cleanup is unconfirmed");
    }
    throw cause;
  }
}

type Loss = "none" | "stream-close" | "reconnect";

// fetch has already decoded the body. Do not serve it with the upstream wire
// encoding or length: the native Go client would try to decode it again.
function forwardedResponse(response: Response, body: BodyInit | null = response.body) {
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Response(body, { status: response.status, headers });
}

async function cleanupDeadline(work: Promise<unknown>, stage: string) {
  let timer: Timer | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Owned Connector ${stage} did not stop`)), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Actual Kabiro HTTP/WebSocket forwarding and the source-built Go child, with
// a held local HTTP hop before the unmodified pinned OpenCode process admits input.
export async function connectorBoundary(
  process: Awaited<ReturnType<typeof pinnedOpenCode>>,
  attemptID: string = crypto.randomUUID(),
) {
  const binary = resolve(process.scratch, "owned-connector");
  const build = Bun.spawn(
    ["mise", "exec", "--", "go", "build", "-o", binary, "./cmd/kabiro-runtime-connector"],
    {
      cwd: resolve("services/runtime-connector"),
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const [buildError, buildStatus] = await Promise.all([
    new Response(build.stderr).text(),
    build.exited,
  ]);
  if (buildStatus !== 0) throw new Error(`Owned Connector build failed: ${buildError}`);
  const token = crypto.randomUUID();
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const hub = new RuntimeHub(async () => {});
  hub.allow(attemptID, 1, hash(token), hash(token));
  let child: ServerWebSocket<RuntimeSocketData> | undefined;
  const sockets = new Set<ServerWebSocket<RuntimeSocketData>>();
  let connections = 0;
  let held:
    | {
        entered: ReturnType<typeof Promise.withResolvers<void>>;
        release: ReturnType<typeof Promise.withResolvers<void>>;
        admitted: boolean;
        interrupted: ReturnType<typeof Promise.withResolvers<boolean>>;
        mutation: "prompt" | "session-create";
      }
    | undefined;
  let heldRead:
    | {
        entered: ReturnType<typeof Promise.withResolvers<void>>;
        release: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = `${url.pathname}${url.search}`;
      const reading = heldRead;
      if (request.method === "GET" && url.pathname.endsWith("/message") && reading) {
        reading.entered.resolve();
        await reading.release.promise;
        if (request.signal.aborted) return new Response(null, { status: 499 });
        return forwardedResponse(await process.transport(request, path));
      }
      const current = held;
      if (
        request.method === "POST" &&
        current &&
        (current.mutation === "prompt" ? path.endsWith("/prompt") : path === "/api/session")
      ) {
        const body = await request.arrayBuffer();
        current.entered.resolve();
        // Do not propagate browser/control loss as proof of upstream rejection.
        await current.release.promise;
        const response = await process.transport(
          new Request(request.url, { method: "POST", headers: request.headers, body }),
          path,
        );
        const admitted = await response.arrayBuffer();
        if (!response.ok) throw new Error("Owned delayed OpenCode admission failed");
        current.admitted = true;
        return forwardedResponse(response, admitted);
      }
      if (request.method === "POST" && path.endsWith("/interrupt") && current) {
        current.interrupted.resolve(!current.admitted);
      }
      return forwardedResponse(await process.transport(request, path));
    },
  });
  let control: Bun.Server<RuntimeSocketData> | undefined;
  let connector: ReturnType<typeof Bun.spawn> | undefined;
  async function dispose() {
    held?.release.resolve();
    heldRead?.release.resolve();
    try {
      connector?.kill("SIGTERM");
      if (connector) await cleanupDeadline(connector.exited, "child");
    } finally {
      // A child-join failure must still close the servers and reach the outer
      // owner-checked OpenCode disposal. Kill only this fixture's child handle.
      if (connector?.exitCode === null) connector.kill("SIGKILL");
      hub.revoke(attemptID);
      for (const socket of sockets) socket.terminate();
      await cleanupDeadline(Promise.all([control?.stop(true), proxy.stop(true)]), "servers");
    }
  }
  const assignment = resolve(process.scratch, "connector-assignment.json");
  try {
    control = Bun.serve<RuntimeSocketData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        const data = hub.authorize(request, hash);
        if (!data) return new Response(null, { status: 401 });
        if (
          server.upgrade(request, {
            data,
            headers: { "sec-websocket-protocol": RuntimeHub.protocol() },
          })
        )
          return;
        return new Response(null, { status: 400 });
      },
      websocket: {
        open(socket) {
          sockets.add(socket);
          hub.open(socket);
          child = socket;
        },
        message(socket, message) {
          hub.message(socket, message);
          if (JSON.parse(String(message)).type === "hello") connections += 1;
        },
        close(socket) {
          sockets.delete(socket);
          hub.close(socket);
          // This fixture has no parent process. Release pending HTTP as the
          // production Hub does when the other role stays connected.
          hub.suspend(attemptID);
          if (child === socket) child = undefined;
        },
      },
    });
    await Bun.write(
      assignment,
      JSON.stringify({
        version: 1,
        runtimeAttemptId: attemptID,
        generation: 1,
        workspaceFolder: resolve(process.scratch, "project"),
        remoteWorkspaceFolder: "/workspace/project",
        repositoryUrl: "https://example.invalid/owned-connector.git",
        repositoryIdentity: "owned-connector",
        revision: "main",
        actorTemplatePath: ".kabiro/actor-template.json",
        controlUrl: `ws://127.0.0.1:${control.port}`,
        channels: [
          { name: "agent", kind: "agent", target: proxy.url.origin, healthPath: "/api/info" },
        ],
        processes: [],
      }),
    );
    connector = Bun.spawn([binary, "child", "--assignment", assignment, "--token-stdin"], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    });
    if (!connector.stdin || typeof connector.stdin === "number")
      throw new Error("Owned Connector token input required");
    connector.stdin.write(JSON.stringify({ token, environment: {} }));
    connector.stdin.end();
    await observe(
      async () => connections,
      (count) => count === 1,
    );
    return {
      hub,
      client: createOpenCodeClient((request, path) =>
        hub.request(attemptID, "agent", request, path),
      ),
      async delayRead(loss: Exclude<Loss, "none">) {
        const current = {
          entered: Promise.withResolvers<void>(),
          release: Promise.withResolvers<void>(),
        };
        heldRead = current;
        const generation = connections;
        const abort = new AbortController();
        return {
          ...current,
          client: createOpenCodeClient((request, path) =>
            hub.request(attemptID, "agent", new Request(request, { signal: abort.signal }), path),
          ),
          async detach() {
            await current.entered.promise;
            if (loss === "stream-close") abort.abort();
            else {
              child?.send("{");
              await observe(
                async () => connections,
                (count) => count > generation,
              );
            }
          },
          finish() {
            if (heldRead === current) heldRead = undefined;
            current.release.resolve();
          },
        };
      },
      async delay(loss: Loss, mutation: "prompt" | "session-create" = "prompt") {
        const current = {
          entered: Promise.withResolvers<void>(),
          release: Promise.withResolvers<void>(),
          admitted: false,
          interrupted: Promise.withResolvers<boolean>(),
          mutation,
        };
        held = current;
        const generation = connections;
        const abort = new AbortController();
        const client = createOpenCodeClient((request, path) =>
          hub.request(attemptID, "agent", new Request(request, { signal: abort.signal }), path),
        );
        return {
          ...current,
          client,
          signal: abort.signal,
          async detach() {
            await current.entered.promise;
            if (loss === "stream-close") abort.abort();
            if (loss === "reconnect") {
              // A malformed control frame makes the actual Go read loop drop
              // and reconnect its socket while the admitted HTTP observation lives.
              child?.send("{");
              await observe(
                async () => connections,
                (count) => count > generation,
              );
            }
          },
        };
      },
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}
