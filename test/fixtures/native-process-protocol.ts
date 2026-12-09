import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { runtimeConnectorTokens } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import {
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import { createSubstrateIsolated } from "../../apps/kabiro/src/coding/runtime/substrate-isolated";
import {
  createSubstrateWorkspaces,
  substrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { fixture } from "./change-agent-turns";
import { eventually, type kabiroProcess, ownedKabiroSigningSecret } from "./kabiro-process";
import { nativeProjectTemplate } from "./native-project";

type Host = Awaited<ReturnType<typeof kabiroProcess>>;
type Database = ReturnType<typeof createDatabase>;
const ConnectorSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};

// Process/transport regression peer, never native runtime acceptance. Kabiro
// persists and provisions its normal owners. Its running process observes them
// through the unchanged bridge boundary. Only the RPC peer is controlled; no
// Actor or external write exists.
export async function nativeProcessProtocol(
  host: Host,
  database: Database,
  beforeCall?: (method: string) => Promise<void>,
) {
  const expected = resolve(".kabiro/test-results/kabiro-process", host.id, "substrate.json");
  if (
    host.nativeConfiguration !== expected ||
    host.processes.some((child) => child.exitCode === null && child.signalCode === null)
  )
    throw Error("Controlled native protocol requires its stopped, uncommissioned Kabiro fixture");
  const original = await readFile(expected, "utf8");
  const base = substrateInstallationConfiguration(JSON.parse(original));
  const [scope] = await database.client<{ database: string }[]>`
    SELECT current_database() AS database`;
  if (
    base.deployment !== "owned-test" ||
    base.database !== `owned_${host.id.replaceAll("-", "")}` ||
    scope?.database !== base.database ||
    base.connection.bridge !== join(dirname(expected), "unavailable-native-control") ||
    base.connection.endpoint !== "127.0.0.1:1"
  )
    throw Error("Controlled native protocol requires the exact owned database");

  const resources = new Map<string, Map<string, Record<string, unknown>>>();
  const calls: { method: string; scope: string }[] = [];
  const token = crypto.randomUUID();
  const hub = new RuntimeHub(async () => {});
  const sockets = new Set<WebSocket>();
  const socketOwners = new WeakMap<WebSocket, { attemptID: string; role: "parent" | "child" }>();
  const sourceFences: {
    attemptID: string;
    workspaceID: string;
    writerEpoch: number;
    writable: boolean;
  }[] = [];
  const call: SubstrateCall = async (method, input) => {
    if (
      !/^(Get|Create)(Atespace|AtespaceAccessPolicy|ActorTemplate|ActorEgressPolicy|Actor)$/.test(
        method,
      ) &&
      !["ResumeActor", "DeleteActor"].includes(method)
    )
      throw Error("Uncommissioned controlled native method");
    const request = input as Record<string, Record<string, unknown>>;
    const kind = method.replace(/^(Get|Create|Resume|Delete)/, "");
    const declaration =
      request["accessPolicy"] ??
      request["egressPolicy"] ??
      request[`${kind[0]?.toLowerCase()}${kind.slice(1)}`];
    const metadata = declaration?.["metadata"] as Record<string, unknown> | undefined;
    const scope =
      request["atespace"]?.["name"] ??
      metadata?.["atespace"] ??
      request["actorTemplate"]?.["atespace"] ??
      request["actor"]?.["atespace"] ??
      (kind === "Atespace" ? metadata?.["name"] : undefined);
    if (typeof scope !== "string" || !/^fa-[a-f0-9]{32}$/.test(scope))
      throw Error("Controlled native protocol requires its exact scope");
    calls.push({ method, scope });
    let objects = resources.get(scope);
    if (!objects) {
      objects = new Map();
      resources.set(scope, objects);
    }
    if (method.startsWith("Get")) {
      const saved = objects.get(kind);
      if (!saved) throw new SubstrateRPCError("NotFound", "Controlled native resource absent");
      return structuredClone(saved);
    }
    if (method.startsWith("Create")) {
      if (!declaration || objects.has(kind))
        throw Error("Controlled native Create cannot replace an existing resource");
      const [clock] = await database.client<{ created: string }[]>`
        SELECT clock_timestamp()::text AS created`;
      if (!clock) throw Error("Controlled native protocol clock is unavailable");
      const value = {
        ...declaration,
        metadata: {
          ...metadata,
          uid: crypto.randomUUID(),
          version: "1",
          createTime: new Date(clock.created).toISOString(),
        },
      };
      if (kind === "Actor") Object.assign(value, { status: { state: "ACTOR_STATE_SUSPENDED" } });
      objects.set(kind, value);
      return structuredClone(value);
    }
    const actor = nativeActor.parse(objects.get("Actor"));
    if (request["actor"]?.["name"] !== actor.metadata.name)
      throw Error("Controlled native operation names another Actor");
    if (method === "ResumeActor") {
      actor.metadata.version = String(BigInt(actor.metadata.version) + 1n);
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: base.runtime },
      };
      objects.set("Actor", actor);
      return { actor: structuredClone(actor) };
    }
    if (
      request["options"]?.["uid"] !== actor.metadata.uid ||
      request["options"]?.["version"] !== actor.metadata.version
    )
      throw Error("Controlled native Delete must name its original UID and version");
    objects.delete("Actor");
    return {};
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/rpc" ||
        request.headers.get("authorization") !== `Bearer ${token}`
      )
        return new Response(null, { status: 403 });
      try {
        const input = (await request.json()) as { method: string; request: unknown };
        await beforeCall?.(input.method);
        return Response.json(await call(input.method, input.request));
      } catch (cause) {
        return Response.json({
          error: {
            code: cause instanceof SubstrateRPCError ? cause.code : "Internal",
            message: cause instanceof SubstrateRPCError ? cause.message : "Controlled RPC refused",
          },
        });
      }
    },
  });
  const directory = dirname(expected);
  const tokenFile = join(directory, "controlled-native-peer-token");
  const bridge = join(directory, "controlled-native-bridge");
  try {
    await writeFile(tokenFile, token, { mode: 0o600 });
    await writeFile(
      bridge,
      `#!${process.execPath}
async function dispatch(input) {
  const token = await Bun.file(input.tokenFile).text();
  const response = await fetch("http://" + input.endpoint + "/rpc", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ method: input.method, request: input.request }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("RPC HTTP " + response.status);
  return await response.json();
}
if (process.argv.includes("--serve")) {
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        const req = JSON.parse(line);
        void dispatch(req).then(
          (payload) => {
            const out = payload?.error ? { id: req.id, error: payload.error } : { id: req.id, result: payload };
            process.stdout.write(JSON.stringify(out) + "\\n");
          },
          (err) => {
            process.stdout.write(JSON.stringify({ id: req.id, error: { code: "Internal", message: String(err) } }) + "\\n");
          },
        );
      }
      nl = buffer.indexOf("\\n");
    }
  }
} else {
  const input = await Bun.stdin.json();
  const payload = await dispatch(input);
  process.stdout.write(JSON.stringify(payload));
}
`,
      { mode: 0o700 },
    );
    const connection = { ...base.connection, bridge, tokenFile, endpoint: server.url.host };
    const configuration = {
      ...base,
      connection,
      provisioner: connection,
      egressHosts: ["owned-build.kabiro.invalid"],
    };
    await writeFile(expected, JSON.stringify(configuration), { mode: 0o600 });
    return {
      calls,
      sourceFences,
      async startWorkspace(
        projectID: string,
        userID: string,
        contract: SystemContract,
        changeID?: string,
      ) {
        const owner = createSubstrateWorkspaces(
          database,
          hub,
          ownedKabiroSigningSecret,
          { ...configuration, projectID },
          call,
          call,
          async () => ({ systemContract: contract, actorTemplate: nativeProjectTemplate }),
        );
        const previousImage = process.env["KABIRO_BROWSER_TOOLS_IMAGE"];
        try {
          process.env["KABIRO_BROWSER_TOOLS_IMAGE"] =
            `registry.example.invalid/owned-browser@sha256:${"d".repeat(64)}`;
          return await owner.start(userID, changeID);
        } finally {
          if (previousImage === undefined) delete process.env["KABIRO_BROWSER_TOOLS_IMAGE"];
          else process.env["KABIRO_BROWSER_TOOLS_IMAGE"] = previousImage;
        }
      },
      async startStaging(projectID: string, userID: string, contract: SystemContract) {
        const owner = createSubstrateIsolated(
          database,
          hub,
          ownedKabiroSigningSecret,
          { ...configuration, projectID },
          async () => contract,
          call,
          call,
          undefined,
          async () => ({ systemContract: contract, actorTemplate: nativeProjectTemplate }),
        );
        return owner.stage(userID);
      },
      async connectorHeaders(attemptID: string, role: "parent" | "child") {
        const [attempt] = await database.client<{ actorUID: string; generation: number }[]>`
          SELECT attempt.actor_uid AS "actorUID",attempt.generation::float8 AS generation
          FROM kabiro.runtime_attempt attempt
          WHERE attempt.id=${attemptID} AND attempt.actor_uid IS NOT NULL AND attempt.deleted_at IS NULL`;
        if (!attempt) throw Error("Controlled Connector requires its original Actor binding");
        const tokens = runtimeConnectorTokens(
          ownedKabiroSigningSecret,
          attemptID,
          attempt.generation,
        );
        return {
          authorization: `Bearer ${tokens[role]}`,
          "x-kabiro-connector-role": role,
          "x-kabiro-runtime-attempt": attemptID,
          "x-kabiro-runtime-generation": String(attempt.generation),
          "x-kabiro-runtime-actor-uid": attempt.actorUID,
        };
      },
      async connect(
        attemptID: string,
        role: "parent" | "child",
        receive: (socket: WebSocket) => void,
      ): Promise<WebSocket> {
        const headers = await this.connectorHeaders(attemptID, role);
        const [source] =
          role === "parent"
            ? await database.client<{ id: string }[]>`
          SELECT workspace.id FROM kabiro.development_workspace workspace
          JOIN kabiro.runtime_attempt attempt ON attempt.workspace_id=workspace.id
          WHERE attempt.id=${attemptID} AND attempt.actor_uid=${headers["x-kabiro-runtime-actor-uid"]}`
            : [];
        // Process readiness precedes its asynchronous native recovery. Like a
        // real Connector, retry only this transport upgrade until the original
        // binding is admitted. No native lifecycle operation or input is replayed.
        const deadline = Date.now() + 10_000;
        const connected = await eventually(
          async () => {
            const socket = new ConnectorSocket(
              `${host.base.replace("http:", "ws:")}/internal/runtime-connect`,
              { protocols: [RuntimeHub.protocol()], headers },
            );
            sockets.add(socket);
            socketOwners.set(socket, { attemptID, role });
            socket.addEventListener("close", () => sockets.delete(socket), { once: true });
            receive(socket);
            const opened = await new Promise<boolean>((resolve) => {
              const opened = () => finish(true);
              const failed = () => finish(false);
              const finish = (value: boolean) => {
                clearTimeout(timeout);
                socket.removeEventListener("open", opened);
                socket.removeEventListener("error", failed);
                socket.removeEventListener("close", failed);
                resolve(value);
              };
              // Native authorization may still be reading the original Actor.
              // Keep this upgrade until it settles or the existing overall
              // connection deadline expires, rather than guessing one second.
              const timeout = setTimeout(failed, Math.max(0, deadline - Date.now()));
              socket.addEventListener("open", opened, { once: true });
              socket.addEventListener("error", failed, { once: true });
              socket.addEventListener("close", failed, { once: true });
            });
            if (opened) return socket;
            socket.close();
            return undefined;
          },
          (socket) => socket !== undefined,
          "Original native Connector binding was not admitted after process recovery",
        );
        if (!connected) throw Error("Controlled native Connector is unavailable");
        connected.send(
          JSON.stringify({
            type: "hello",
            role,
            channels: source ? [{ name: "source", kind: "source" }] : [],
          }),
        );
        return connected;
      },
      async sourceFence(socket: WebSocket, value: unknown) {
        const connection = socketOwners.get(socket);
        if (connection?.role !== "parent")
          throw Error("Controlled Source requires its original Parent Connector");
        const frame = z
          .object({
            type: z.literal("http-request"),
            channel: z.literal("source"),
            method: z.literal("POST"),
            path: z.string(),
            streamId: z.uuid(),
            data: z.string(),
          })
          .parse(value);
        const path = /^\/v1\/workspaces\/([a-f0-9-]{36})\/fence$/.exec(frame.path);
        const body = z
          .strictObject({
            writerEpoch: z.number().int().positive(),
            writable: z.boolean(),
          })
          .parse(JSON.parse(Buffer.from(frame.data, "base64").toString()));
        const [owner] = path
          ? await database.client<
              {
                attemptID: string;
                epoch: number;
                state: string;
              }[]
            >`SELECT attempt.id AS "attemptID",writer.writer_epoch::float8 AS epoch,writer.writer_state AS state
          FROM kabiro.development_workspace workspace JOIN kabiro.runtime_attempt attempt
            ON attempt.workspace_id=workspace.id
          JOIN kabiro.change writer ON writer.id=workspace.change_id
          WHERE workspace.id=${path[1] ?? ""}
            AND attempt.id=${connection.attemptID}
            AND attempt.actor_uid IS NOT NULL
            AND attempt.state='ready' AND attempt.stop_intended_at IS NULL
            AND attempt.delete_intended_at IS NULL AND attempt.deleted_at IS NULL`
          : [];
        const confirmed =
          !!owner &&
          body.writerEpoch === owner.epoch &&
          body.writable === (owner.state === "human");
        if (confirmed && owner && path?.[1])
          sourceFences.push({ attemptID: owner.attemptID, workspaceID: path[1], ...body });
        socket.send(
          JSON.stringify({
            type: "http-response",
            streamId: frame.streamId,
            status: confirmed ? 200 : 409,
            headers: { "content-type": "application/json" },
          }),
        );
        socket.send(
          JSON.stringify({
            type: "stream-data",
            streamId: frame.streamId,
            data: Buffer.from(JSON.stringify({ confirmed })).toString("base64"),
          }),
        );
        socket.send(JSON.stringify({ type: "stream-end", streamId: frame.streamId }));
      },
      async close() {
        if (host.processes.some((child) => child.exitCode === null && child.signalCode === null))
          throw Error("Stop the owned Kabiro before closing its controlled native protocol");
        for (const socket of sockets) socket.close();
        await server.stop(true);
        await writeFile(expected, original, { mode: 0o600 });
        await rm(bridge, { force: true });
        await rm(tokenFile, { force: true });
      },
    };
  } catch (cause) {
    await server.stop(true);
    await writeFile(expected, original, { mode: 0o600 });
    await rm(bridge, { force: true });
    await rm(tokenFile, { force: true });
    throw cause;
  }
}

// Controlled prior work, not a live model/runtime proof. The actual admission,
// writer, native provisioning and OpenCode controller establish one completed
// no-change input and its confirmed Session before a process-recovery scenario.
export async function nativeBuildProcessFixture(
  database: ReturnType<typeof createDatabase>,
  native: Awaited<ReturnType<typeof nativeProcessProtocol>>,
) {
  const owned = await fixture(undefined, undefined, database, { runtime: "deferred-native" });
  const revision = "a".repeat(40);
  const originalParent = owned.hub.parentOperation.bind(owned.hub);
  owned.hub.parentOperation = async (...args) => {
    const result = await originalParent(...args);
    return args[1].action === "skills-install"
      ? result
      : { ...result, commitSHA: revision, remoteSHA: revision };
  };
  try {
    const controller = owned.controller(async () => {
      const id = await native.startWorkspace(
        owned.projectID,
        owned.userID,
        {
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Owned Web",
              command: ["node", "web.js"],
              port: 4321,
              healthPath: "/",
            },
          ],
        },
        owned.changeID,
      );
      if (id !== owned.attemptID) throw Error("Controlled native Ticket identity changed");
      // Allocation is not an execution grant.
      expect(owned.requests()).toBe(0);
      // This peer is in-process; the later real process must establish its own
      // transport readiness and cannot inherit these mocked connections.
      await database.client`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${id}`;
      await database.client`UPDATE kabiro.change SET state='active' WHERE id=${owned.changeID}`;
      return null;
    });
    const commandID = crypto.randomUUID();
    await controller.start(owned.changeID, owned.userID, commandID);
    await eventually(
      async () => {
        const turn = await owned.turn(commandID);
        if (turn && ["failed", "uncertain"].includes(turn.state))
          throw Error(`Controlled prior Session failed: ${turn.summary ?? turn.state}`);
        return owned.requests();
      },
      (count) => count === 1,
      "Controlled native prior Session did not submit its input",
    );
    await owned.requested;
    owned.finish();
    owned.release();
    await eventually(
      async () => {
        const [session] = await database.client<
          { state: string; turnState: string; error: string | null }[]
        >`
          SELECT session.session_state AS state,turn.state AS "turnState",session.meta->>'sessionLastError' AS error
          FROM kabiro.change session JOIN kabiro.agent_turn turn
            ON turn.id=session.session_active_turn_id
          WHERE session.id=${owned.changeID}`;
        if (session?.error)
          throw Error(`Controlled prior Session did not settle: ${session.error}`);
        return session;
      },
      (session) => session?.state === "committed" && session.turnState === "completed",
      "Controlled native prior Session did not settle",
    );
    await controller.shutdown();
    const [bound] = await database.client<
      {
        uid: string;
        parentHash: string;
      }[]
    >`SELECT attempt.actor_uid AS uid,attempt.meta->>'parentConnectorTokenHash' AS "parentHash"
      FROM kabiro.runtime_attempt attempt
      JOIN kabiro.development_workspace workspace ON workspace.id=attempt.workspace_id
      WHERE attempt.id=${owned.attemptID} AND attempt.actor_uid IS NOT NULL`;
    const parentHeaders = await native.connectorHeaders(owned.attemptID, "parent");
    const childHeaders = await native.connectorHeaders(owned.attemptID, "child");
    const parentHash = createHash("sha256")
      .update(parentHeaders.authorization.slice(7))
      .digest("hex");
    const childHash = createHash("sha256")
      .update(childHeaders.authorization.slice(7))
      .digest("hex");
    if (!bound?.uid || parentHash === childHash)
      throw Error("Controlled native prior Session has no original Actor/role binding");
    if (parentHash !== bound.parentHash)
      throw Error("Controlled native role capability differs from its admission");
    if (owned.requests() !== 1) throw Error("Controlled prior Session submitted another input");
    owned.hub.parentOperation = originalParent;
    await owned.nextInput();
    return owned;
  } catch (cause) {
    await owned.shutdown();
    owned.restoreEnvironment();
    throw cause;
  }
}
