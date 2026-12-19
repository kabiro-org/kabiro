import { chmod, lstat, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import type { ServerWebSocket } from "bun";
import type postgres from "postgres";
import { createDatabase } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import type { ProjectEnvironment } from "#domain/project";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  runtimeIdentity,
  runtimeProjectEntryTokenV2,
  runtimeProjectParentBootstrapToken,
} from "#domain/runtime";
import {
  type NativeActor,
  type NativeRuntime,
  type NativeSnapshot,
  type NativeTag,
  type SubstrateCall,
  type SubstrateConnection,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import { createCodingRuntimeShutdown } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import {
  createSubstrateLifecycle,
  substrateActorSelector,
  substrateTemplateSHA256,
} from "../../apps/kabiro/src/coding/runtime/substrate";
import {
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { createSubstrateProvisioner } from "../../apps/kabiro/src/coding/runtime/substrate-provision";
import { renderSubstrateTemplate } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import { envForgejoClient } from "./forge";
import {
  applyEnv,
  approveTicketRequirement,
  seedProjectGraph,
  sha256,
  uid,
  withEnv,
} from "./integration-helpers";
import {
  nativeProjectBootstrap,
  nativeProjectTemplate,
  ownedRuntimeConfiguration,
} from "./native-project";
import { ownedTestDatabase, resolveTestPostgres } from "./postgres-server";

export { withEnv };

export const fixtureRuntime: NativeRuntime = {
  sandboxClass: "gvisor",
  version: {
    schemaVersion: "v1",
    attributes: [
      { key: "architecture", value: "amd64" },
      { key: "sandbox_bundle_hash", value: `sha256:${"a".repeat(64)}` },
    ],
  },
};

const DEFAULT_CONN = {
  bridge: "/unused-injected-bridge",
  endpoint: "127.0.0.1:1",
  caFile: "/unused/ca",
  tokenFile: "/unused/token",
};
const SNAPSHOT_CFG = {
  preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
  goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
};
const COMPLETED = "SNAPSHOT_STORAGE_STATE_COMPLETED";
const SECRET = "owned-native-secret";
const EDITOR_PRINCIPAL = "user:system:serviceaccount:owned:kabiro-control";

const mkMeta = (
  name: string,
  id: string,
  atespace?: string,
  createTime = new Date().toISOString(),
) => ({ name, uid: id, version: "1", createTime, ...(atespace && { atespace }) });

const stampMeta = (base: unknown, createTime: string) => ({
  ...(base as object),
  uid: uid(),
  version: "1",
  createTime,
});

const dbClock = async (sql: ReturnType<typeof createDatabase>["client"]) => {
  const [row] = await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
  return new Date(row?.at ?? Date.now()).toISOString();
};

const egressReply = (atespace: string, createTime?: string) => ({
  metadata: mkMeta("default", uid(), atespace, createTime),
  rules: [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }],
});

const rpcErr = (code: ConstructorParameters<typeof SubstrateRPCError>[0], msg: string): never => {
  throw new SubstrateRPCError(code, msg);
};

type FixtureConfig = {
  projectID: string;
  workspaceID: string;
  generation: number;
  connection: SubstrateConnection;
  connectorURL: string;
  templateSHA256: string;
  profile: string;
  runtime: NativeRuntime;
  workerSelector?: Record<string, string>;
  egressHosts?: string[];
  resources?: { cpuMilli: number; memoryMiB: number };
  environment?: { version: number; secretKey: string | null };
};

const buildInstallConfig = (
  cfg: FixtureConfig,
  {
    tokenFile,
    ...rest
  }: Partial<SubstrateInstallationConfiguration> & {
    tokenFile: string;
    workerSelector: Record<string, string>;
  },
): SubstrateInstallationConfiguration => ({
  connection: cfg.connection,
  provisioner: { ...cfg.connection, tokenFile },
  editorPrincipal: EDITOR_PRINCIPAL,
  connectorURL: cfg.connectorURL,
  workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
  profile: cfg.profile,
  runtime: cfg.runtime,
  egressHosts: cfg.egressHosts ?? [],
  ...(cfg.resources && { resources: cfg.resources }),
  ...rest,
});

type RpcReq = Record<string, Record<string, unknown>>;
function parseRpcTarget(method: string, req: RpcReq) {
  const kind = method.replace(/^(Get|Create|Delete|Resume|Suspend)/, "");
  const specKey =
    kind === "AtespaceAccessPolicy"
      ? "accessPolicy"
      : kind === "ActorEgressPolicy"
        ? "egressPolicy"
        : `${kind[0]?.toLowerCase()}${kind.slice(1)}`;
  const refObj = req["atespace"] ?? req["actorTemplate"] ?? req["actor"] ?? req["tag"] ?? {};
  const metaRef = (req[specKey]?.["metadata"] ?? refObj["metadata"]) as
    | { name?: string; atespace?: string }
    | undefined;
  const rawScope =
    (kind === "Atespace" ? (refObj["name"] ?? metaRef?.name) : undefined) ??
    req["atespace"]?.["name"] ??
    metaRef?.atespace ??
    refObj["atespace"];
  const space = typeof rawScope === "string" ? rawScope : "default";
  const objectName = ["ActorTemplate", "Actor", "ActorEgressPolicy", "Tag"].includes(kind)
    ? String(refObj["name"] ?? metaRef?.name ?? "")
    : "";
  return {
    kind,
    specKey,
    space,
    rawScope,
    objectName,
    key: objectName ? `${kind}:${objectName}` : kind,
  };
}

export async function substrateFixture(
  sourceRevision = "a".repeat(40),
  kind: "personal" | "ticket" = "personal",
  appPort = 4300,
) {
  const server = await resolveTestPostgres();
  const target = await ownedTestDatabase(server.identity, uid()).catch(async (cause) => {
    await server.dispose();
    throw cause;
  });
  const database = await withEnv({ DATABASE_URL: target.url }, () => createDatabase());
  const [userID, projectID, ticketID, changeID] = [uid(), uid(), uid(), uid()];
  const workspaceID = (
    kind === "personal"
      ? personalWorkspaceIdentity(projectID, userID)
      : ticketWorkspaceIdentity(changeID)
  ).workspaceID;
  const branch =
    kind === "personal" ? "main" : `kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`;
  const attemptID = runtimeIdentity(workspaceID, 1).attemptID;
  const atespace = `proj-${projectID.replaceAll("-", "")}`;
  const name = `runtime-${attemptID.replaceAll("-", "")}`;

  await database.client.begin(async (sql) => {
    await seedProjectGraph(sql, {
      userId: userID,
      userName: "Native fixture",
      email: `${userID}@kabiro.local`,
      projectId: projectID,
      projectSlug: `native-${projectID}`,
      projectName: "Native fixture",
      repositoryUrl: "https://example.invalid/fixture.git",
      membership: { role: "developer", manageProject: false },
      ...(kind === "ticket" && { ticket: { id: ticketID, title: "Owned native Ticket fence" } }),
    });
    if (kind === "ticket") {
      const reqContent = canonicalRequirementContent({
        summary: "Owned native Ticket fence fixture",
        acceptanceCriteria: ["Stale Source writers are rejected"],
        nonGoals: [],
      });
      const revID = await approveTicketRequirement(sql, ticketID, userID, reqContent);
      await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
        VALUES(${changeID},${projectID},${ticketID},${revID},${branch},${sourceRevision},'active',${userID})`;
    }
    await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,ticket_id,change_id,source_branch,source_revision,created_by)
      VALUES(${workspaceID},${projectID},${kind},${kind === "personal" ? userID : null},${kind === "ticket" ? ticketID : null},${kind === "ticket" ? changeID : null},${branch},${sourceRevision},${userID})`;
  });

  const space = { metadata: mkMeta(atespace, uid()) };
  const template = {
    metadata: mkMeta("runtime", uid(), atespace),
    snapshotConfig: structuredClone(SNAPSHOT_CFG),
  };
  const config: FixtureConfig = {
    projectID,
    workspaceID,
    generation: 1,
    connection: { ...DEFAULT_CONN },
    connectorURL: "wss://kabiro.test/internal/runtime-connect",
    templateSHA256: substrateTemplateSHA256(template),
    profile: "nightly-20261109-975fb172241c",
    runtime: structuredClone(fixtureRuntime),
  };
  const actor = (id = uid()): NativeActor => ({
    metadata: mkMeta(name, id, atespace),
    actorTemplate: { atespace, name: "runtime" },
    workerSelector: {
      matchLabels: config.workerSelector ?? substrateActorSelector(SECRET, attemptID),
    },
    status: { state: "ACTOR_STATE_SUSPENDED" },
  });
  const createdActor = async () => {
    const created = actor();
    created.metadata.createTime = await dbClock(database.client);
    return created;
  };
  let controller: ReturnType<typeof createRuntimeController> | undefined;
  const hub = new RuntimeHub(
    async (id, phase, error) => void (await controller?.status(id, phase, error)),
  );
  const restoreEnv = applyEnv(ownedRuntimeConfiguration);

  return {
    userID,
    projectID,
    workspaceID,
    kind,
    branch,
    changeID,
    ticketID,
    attemptID,
    atespace,
    database,
    config,
    space,
    template,
    actor,
    createdActor,
    hub,
    execution: (call?: SubstrateCall) => {
      const installation = buildInstallConfig(config, {
        tokenFile: "/unused/owner-token",
        workerSelector: config.workerSelector ?? substrateActorSelector(SECRET, attemptID),
      });
      const lifecycle = createSubstrateLifecycle({
        database,
        hub,
        secret: SECRET,
        installation,
        editor: call,
        owner: call,
        shutdownCoding: createCodingRuntimeShutdown(database, hub),
      });
      const provisioner = createSubstrateProvisioner({
        database,
        secret: SECRET,
        installation,
        lifecycle,
      });
      return {
        start: async (userID: string) => {
          const existing = await lifecycle.findAttempt(database.db, attemptID);
          if (existing) return lifecycle.ensureRunning(database.db, existing);
          return provisioner.startWorkspace({
            projectID,
            userID,
            changeID: kind === "ticket" ? changeID : undefined,
          });
        },
        get: () => lifecycle.get(attemptID),
        resume: (_userID?: string) => lifecycle.resume(attemptID),
        suspend: () => lifecycle.suspend(attemptID),
        stop: () => lifecycle.stop(attemptID),
        recover: () => lifecycle.recoverAttempt(attemptID),
      };
    },
    async controller(call: SubstrateCall): Promise<ReturnType<typeof createRuntimeController>> {
      const workerSelector = {
        ...substrateActorSelector(SECRET, attemptID),
        "kabiro.runtime/profile": config.profile,
        "kabiro.dev/deployment": "owned",
      };
      config.workerSelector = workerSelector;
      const installation = buildInstallConfig(config, {
        tokenFile: "/unused/owner-token",
        workerSelector,
      });
      const policy = {
        metadata: mkMeta("default", uid()),
        bindings: [{ role: "editor", members: [EDITOR_PRINCIPAL] }],
      };
      const spec = {
        connectorURL: installation.connectorURL,
        egressHosts: installation.egressHosts,
        workerSelector,
        branch,
        environment: {
          environment: "development" as const,
          version: config.environment?.version ?? 0,
          secretKey: config.environment?.secretKey ?? null,
        },
        projectTemplate: nativeProjectTemplate,
        systemContract: {
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Owned",
              command: ["node", "server.mjs"],
              port: appPort,
              healthPath: "/",
            },
          ],
        },
      };
      await database.client`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_name,template_name,spec)
        VALUES(${attemptID},${projectID},${workspaceID},${kind === "ticket" ? changeID : null},1,${sourceRevision},'starting',${userID},${atespace},${name},'runtime',${JSON.stringify(spec)}::text::jsonb)`;
      const overrides: Record<string, () => unknown> = {
        CreateAtespace: () => structuredClone(space),
        GetAtespaceAccessPolicy: () => structuredClone(policy),
        CreateAtespaceAccessPolicy: () => structuredClone(policy),
        CreateActorTemplate: () => structuredClone(template),
        GetActorEgressPolicy: () => egressReply(atespace),
        CreateActorEgressPolicy: () => egressReply(atespace),
      };
      const withEgress: SubstrateCall = async (m, req) =>
        overrides[m] ? overrides[m]() : call(m, req);
      controller = createRuntimeController(database, hub, SECRET, {
        configuration: installation,
        call: withEgress,
        provisionerCall: withEgress,
        forge: envForgejoClient(),
      });
      return controller;
    },
    async dispose() {
      hub.revoke(attemptID);
      restoreEnv();
      await database.client.end({ timeout: 1 });
      await target.dispose();
      await server?.dispose();
    },
  };
}

export type SubstrateFixtureHandle = Awaited<ReturnType<typeof substrateFixture>>;

const seedStoreFixture = (
  store: ReturnType<typeof createMockSubstrateStore>,
  f: SubstrateFixtureHandle,
) => {
  const b = store.bucket(f.atespace);
  b.set("Atespace", structuredClone(f.space));
  b.set(`ActorTemplate:${f.template.metadata.name}`, structuredClone(f.template));
};

export async function startSubstrateFixtureWorkspace(f: SubstrateFixtureHandle) {
  const store = createMockSubstrateStore(f.config.runtime, {
    onCreateActor: () => f.createdActor(),
  });
  seedStoreFixture(store, f);
  const runtime = await f.controller(store.call);
  await runtime.start(f.projectID, f.userID);
  return runtime;
}

export async function substrateTestTransport(path: string, port: number) {
  const sockets = new Set<Socket>();
  const server = createServer((inc) => {
    const up = connect({ host: "127.0.0.1", port });
    for (const s of [inc, up]) {
      sockets.add(s);
      s.on("error", () => {
        inc.destroy();
        up.destroy();
      });
      s.once("close", () => sockets.delete(s));
    }
    inc.on("close", () => up.destroy());
    up.on("close", () => inc.destroy());
    inc.pipe(up);
    up.pipe(inc);
  });
  await new Promise<void>((ok, err) => {
    server.once("error", err);
    server.listen(path, ok);
  });
  await chmod(path, 0o660);
  const orig = await lstat(path);
  return async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((ok, err) => server.close((e) => (e ? err(e) : ok())));
    const cur = await lstat(path).catch(() => undefined);
    if (!cur) return;
    if (!cur.isSocket() || cur.ino !== orig.ino || cur.dev !== orig.dev)
      throw new Error("Owned relay socket identity changed");
    await rm(path);
  };
}

export function nativeAdapterTemplate(
  input: Record<
    | "secret"
    | "atespace"
    | "attemptID"
    | "workspaceID"
    | "projectID"
    | "revision"
    | "branch"
    | "connectorURL"
    | "repositoryURL"
    | "kabiroCA"
    | "workloadImage"
    | "projectTemplateContent",
    string
  > & { workerSelector: Record<string, string> },
) {
  const proj = parseSubstrateProjectTemplate(input.projectTemplateContent);
  const entryTokens = Object.fromEntries(
    proj.containers.map(({ name }) => [
      name,
      runtimeProjectEntryTokenV2(input.secret, input.projectID, name),
    ]),
  );
  const boot = nativeProjectBootstrap({
    projectId: input.projectID,
    controlUrl: input.connectorURL,
    bootstrapToken: runtimeProjectParentBootstrapToken(input.secret, input.projectID),
    kabiroCA: input.kabiroCA,
    entryTokens,
  });
  const template = renderSubstrateTemplate(
    input.atespace,
    { workloadImage: input.workloadImage, workerSelector: input.workerSelector },
    boot,
    proj,
  );
  template.snapshotConfig.preferredFidelity = "SNAPSHOT_FIDELITY_ROOTFS";
  return {
    template,
    projectTemplate: {
      path: ".kabiro/actor-template.json",
      content: input.projectTemplateContent,
      sha256: sha256(input.projectTemplateContent),
    },
  };
}

type EnvIntent = { environment: ProjectEnvironment; version: number; secretKey: string | null };

export async function recordRuntimeEnvironmentIntent(
  sql: ReturnType<typeof createDatabase>["client"] | postgres.TransactionSql,
  attemptID: string,
): Promise<EnvIntent> {
  const [row] = await sql<
    {
      p: EnvIntent | null;
      projectID: string;
      state: string;
      publication: boolean;
      env: ProjectEnvironment;
    }[]
  >`SELECT NULLIF(spec->'environment','null'::jsonb) AS p, project_id AS "projectID", state, (isolated_kind='publication') AS publication, (CASE WHEN isolated_kind='staging' THEN 'main-preview' ELSE 'development' END) AS env FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
  if (row?.p) return row.p;
  if (row?.state !== "starting")
    throw new Error("Runtime Environment selection requires active create intent");
  const [proj] = row.publication
    ? []
    : await sql<
        { environments: Record<string, { version: number; secretKey?: string | null }> | null }[]
      >`SELECT environments FROM kabiro.project WHERE id=${row.projectID}`;
  const cur = proj?.environments?.[row.env];
  const next: EnvIntent = {
    environment: row.env,
    version: cur ? Number(cur.version) : 0,
    secretKey: cur?.secretKey ?? null,
  };
  await sql`UPDATE kabiro.runtime_attempt SET spec = COALESCE(spec, '{}'::jsonb) || jsonb_build_object('environment', ${JSON.stringify(next)}::text::jsonb), updated_at=now() WHERE id=${attemptID} AND NULLIF(spec->'environment','null'::jsonb) IS NULL`;
  return next;
}

export async function recordUncreatedWorkspaceAttempt(
  database: ReturnType<typeof createDatabase>,
  value: {
    workspaceID: string;
    generation: number;
    createdBy: string;
    revision?: string;
    connectorURL: string;
    state?: "starting" | "ready" | "paused" | "stopped" | "failed";
    recordEnvironment?: boolean;
  },
) {
  const u = new URL(value.connectorURL);
  if (
    u.protocol !== "wss:" ||
    u.pathname !== "/internal/runtime-connect" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw new Error("Invalid connectorURL");
  const state = value.state ?? "ready";
  const attemptID = runtimeIdentity(value.workspaceID, value.generation).attemptID;
  await database.client.begin(async (sql) => {
    const [scope] = await sql<
      { database: string; projectID: string; changeID: string | null; revision: string }[]
    >`SELECT current_database() AS database,project_id AS "projectID",change_id AS "changeID",source_revision AS revision FROM kabiro.development_workspace WHERE id=${value.workspaceID}`;
    if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.database))
      throw Error("Uncreated native fixture admission requires an owned database and Workspace");
    const spec = JSON.stringify({
      connectorURL: value.connectorURL,
      egressHosts: [],
      workerSelector: {},
    });
    await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,change_id,workspace_id,generation,revision,state,created_by,atespace,actor_name,spec)
      VALUES(${attemptID},${scope.projectID},${scope.changeID},${value.workspaceID},${value.generation},${value.revision ?? scope.revision},'starting',${value.createdBy},${`proj-${scope.projectID.replaceAll("-", "")}`},
        ${`runtime-${attemptID.replaceAll("-", "")}`},
        ${spec}::text::jsonb)`;
    if (value.recordEnvironment !== false) await recordRuntimeEnvironmentIntent(sql, attemptID);
    if (state !== "starting")
      await sql`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${attemptID}`;
  });
  return attemptID;
}

type MockStoreOptions = {
  shouldLose?: (method: string, kind: string) => string | undefined;
  deletedActors?: Array<{ atespace: string; name: string; uid: string; version: string }>;
  now?: () => Promise<string> | string;
  allowOverwrite?: boolean;
  strictDelete?: "actor" | "all" | "none";
  requireDeleteExists?: boolean;
  resumeState?: (name: string) => string | undefined;
  onCreateActor?: (
    incoming: Record<string, unknown>,
    createTime: string,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  onSet?: (kind: string, name: string, value: Record<string, unknown>) => void;
  onDelete?: (kind: string, name: string) => void;
  onResume?: (
    actor: NativeActor,
    save: (actor: NativeActor) => void,
  ) => Promise<NativeActor | undefined> | NativeActor | undefined;
};

export function createMockSubstrateStore(
  runtime: NativeRuntime = fixtureRuntime,
  opts: MockStoreOptions = {},
) {
  const spaces = new Map<string, Map<string, Record<string, unknown>>>();
  const creates = new Map<string, number>();
  const methods: string[] = [];
  const now = async () => (opts.now ? await opts.now() : new Date().toISOString());
  const strictDelete = opts.strictDelete ?? "actor";
  const bucket = (space: string) => {
    let map = spaces.get(space);
    if (!map) {
      map = new Map();
      spaces.set(space, map);
    }
    return map;
  };
  const setObj = (
    objects: Map<string, Record<string, unknown>>,
    kind: string,
    name: string,
    key: string,
    value: Record<string, unknown>,
  ) => {
    objects.set(key, value);
    if (name) opts.onSet?.(kind, name, value);
  };
  const tplUid = (ref?: { atespace?: string; name?: string }) =>
    (
      bucket(ref?.atespace ?? "").get(`ActorTemplate:${ref?.name ?? ""}`) as
        | { metadata?: { uid?: string } }
        | undefined
    )?.metadata?.uid;

  async function handleCreate(
    objects: Map<string, Record<string, unknown>>,
    req: RpcReq,
    method: string,
    { kind, specKey, objectName, key }: ReturnType<typeof parseRpcTarget>,
  ) {
    if (kind === "Tag") {
      const spec = req["tag"];
      if (!spec) throw new Error("Missing Tag");
      if (objects.has(key)) rpcErr("AlreadyExists", "tag already exists");
      const src = spec["sourceActor"] as { atespace?: string; name?: string } | undefined;
      if (!src?.atespace || !src.name) return rpcErr("InvalidArgument", "sourceActor required");
      const rawSrc = bucket(src.atespace).get(`Actor:${src.name}`);
      if (!rawSrc) rpcErr("NotFound", "source actor not found");
      const tUid = tplUid((rawSrc as NativeActor).actorTemplate);
      creates.set(kind, (creates.get(kind) ?? 0) + 1);
      const value: NativeTag = {
        ...spec,
        metadata: stampMeta(spec["metadata"], await now()) as NativeTag["metadata"],
        status: {
          ...(tUid && { actorTemplateUid: tUid }),
          snapshot: { durableSnapshot: { state: COMPLETED } },
        },
      };
      setObj(objects, kind, objectName, key, value);
      return structuredClone(value);
    }
    const srcTag =
      kind === "Actor"
        ? (req["actor"]?.["sourceTag"] as { atespace?: string; name?: string } | undefined)
        : undefined;
    if (srcTag) {
      const rawTag = bucket(srcTag.atespace ?? "").get(`Tag:${srcTag.name ?? ""}`) as
        | NativeTag
        | undefined;
      if (!rawTag) return rpcErr("NotFound", "source tag not found");
      if (rawTag.status?.snapshot?.durableSnapshot?.state !== COMPLETED)
        rpcErr("FailedPrecondition", "source tag snapshot is not completed");
      const tUid = tplUid(
        req["actor"]?.["actorTemplate"] as { atespace?: string; name?: string } | undefined,
      );
      if (rawTag.status?.actorTemplateUid && tUid && rawTag.status.actorTemplateUid !== tUid)
        rpcErr("InvalidArgument", "source tag template UID does not match actor template");
    }
    if (!opts.allowOverwrite && objects.has(key)) rpcErr("AlreadyExists", `${kind} already exists`);
    creates.set(kind, (creates.get(kind) ?? 0) + 1);
    const spec = req[specKey];
    if (!spec) throw new Error(`Missing ${kind}`);
    const createTime = await now();
    const value = (kind === "Actor" && opts.onCreateActor
      ? await opts.onCreateActor(spec, createTime)
      : undefined) ?? {
      ...spec,
      metadata: stampMeta(spec["metadata"], createTime),
      ...(kind === "Actor" && { status: { state: "ACTOR_STATE_SUSPENDED" } }),
    };
    setObj(objects, kind, objectName, key, value);
    const lostMsg = opts.shouldLose?.(method, kind);
    if (lostMsg) rpcErr("Unavailable", lostMsg);
    return structuredClone(value);
  }

  const call: SubstrateCall = async (method, input) => {
    methods.push(method);
    const req = (input ?? {}) as RpcReq;
    const t = parseRpcTarget(method, req);
    const objects = bucket(t.space);
    if (method.startsWith("Get"))
      return structuredClone(objects.get(t.key) ?? rpcErr("NotFound", "absent"));
    if (method.startsWith("Create")) return handleCreate(objects, req, method, t);
    if (method === "ResumeActor" || method === "SuspendActor") {
      const raw = objects.get(t.key);
      if (!raw) rpcErr("NotFound", `actor ${t.objectName} absent`);
      const actor = structuredClone(raw) as NativeActor;
      if (method === "ResumeActor" && opts.onResume) {
        const handled = await opts.onResume(actor, (next) =>
          setObj(objects, "Actor", t.objectName, t.key, next),
        );
        if (handled) return { actor: structuredClone(handled) };
      }
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      if (method === "ResumeActor") {
        actor.status = {
          ...(opts.resumeState ? {} : actor.status),
          state: opts.resumeState?.(actor.metadata.name) ?? "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: runtime },
        };
      } else {
        const generation = (actor.status.lastAssignedGeneration ?? 0) + 1;
        const snapUID = uid();
        const snapshot: NativeSnapshot = {
          uuid: snapUID,
          generation,
          owner: "SNAPSHOT_OWNER_ACTOR",
          fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
          actorTemplateUid: tplUid(actor.actorTemplate) ?? uid(),
          sandboxRuntime: runtime,
          durableSnapshot: {
            state: COMPLETED,
            object: {
              snapshotUri: `s3://owned/atespaces/${t.space}/actors/${actor.metadata.uid}/snapshots/${snapUID}`,
            },
          },
        };
        actor.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: generation,
          snapshots: [...(actor.status.snapshots ?? []), snapshot],
        };
      }
      setObj(objects, "Actor", t.objectName, t.key, actor);
      return { actor: structuredClone(actor) };
    }
    if (method === "DeleteActor" || method === "DeleteActorTemplate" || method === "DeleteTag") {
      const raw = objects.get(t.key);
      if (!raw && (opts.requireDeleteExists || method !== "DeleteActorTemplate"))
        rpcErr("NotFound", `${t.objectName} absent`);
      if (
        raw &&
        (method === "DeleteTag" ||
          strictDelete === "all" ||
          (strictDelete === "actor" && method === "DeleteActor"))
      ) {
        const meta = (raw["metadata"] ?? {}) as { uid?: string; version?: string; name?: string };
        const o = req["options"] as { uid?: string; version?: string | number } | undefined;
        if (
          (o?.uid && o.uid !== meta.uid) ||
          (o?.version !== undefined && String(o.version) !== meta.version)
        )
          rpcErr("FailedPrecondition", `Strict ${method} preconditions failed`);
        if (method === "DeleteActor")
          opts.deletedActors?.push({
            atespace: t.space,
            name: String(meta.name ?? t.objectName),
            uid: o?.uid ?? meta.uid ?? "",
            version: String(o?.version ?? meta.version ?? ""),
          });
      }
      objects.delete(t.key);
      if (t.objectName) opts.onDelete?.(t.kind, t.objectName);
      return {};
    }
    throw new Error(`Unexpected ${method}`);
  };
  return { bucket, creates, methods, call, spaces };
}

interface MockBrowserSubstrateResource {
  metadata: { name: string; atespace: string; uid: string; version: string; createTime: string };
  resources?: { limits?: { cpuMillicores?: string; memoryBytes?: string } };
  status?: { state: string; workerAssignment?: unknown };
  [key: string]: unknown;
}

export function createMockBrowserSubstrateRpc(
  f: SubstrateFixtureHandle,
  opts: { strictDelete?: boolean; validateCreateActor?: boolean } = {},
) {
  const templates = new Map<string, MockBrowserSubstrateResource>();
  const actors = new Map<string, MockBrowserSubstrateResource>();
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const tweaks: {
    before?: ((method: string, input: Record<string, unknown>) => Promise<void>) | undefined;
    actorStateAfterResume?: ((name: string) => string | undefined) | undefined;
  } = {};
  const store = createMockSubstrateStore(f.config.runtime, {
    now: () => dbClock(f.database.client),
    allowOverwrite: true,
    strictDelete: opts.strictDelete ? "all" : "none",
    requireDeleteExists: true,
    resumeState: (name) => tweaks.actorStateAfterResume?.(name),
    onCreateActor: async (incoming) => {
      if (opts.validateCreateActor && ("spec" in incoming || !incoming["actorTemplate"]))
        throw new Error('proto: unknown field "spec" or missing "actorTemplate" on CreateActor');
      return !/^(?:browser|preview-browser)-/.test((incoming["metadata"] as { name: string }).name)
        ? await f.createdActor()
        : undefined;
    },
    onSet: (kind, name, value) =>
      void (kind === "Actor" ? actors : templates).set(name, value as MockBrowserSubstrateResource),
    onDelete: (kind, name) => void (kind === "Actor" ? actors : templates).delete(name),
  });
  seedStoreFixture(store, f);
  const rpc: SubstrateCall = async (method, rawInput) => {
    const input = (rawInput ?? {}) as Record<string, unknown>;
    await tweaks.before?.(method, input);
    calls.push({ method, input: structuredClone(input) });
    return method.endsWith("ActorEgressPolicy")
      ? egressReply(f.atespace, await dbClock(f.database.client))
      : store.call(method, rawInput);
  };
  return { rpc, templates, actors, calls, tweaks };
}

export async function prepareSubstrateBrowserRuntime(
  f: SubstrateFixtureHandle,
  rpc: SubstrateCall,
  opts: { modelId: string; sessionPrefix: string; promptText: string; sessionTitle: string },
) {
  const sql = f.database.client;
  await f.controller(rpc);
  const installation = substrateInstallationConfiguration(
    buildInstallConfig(f.config, {
      tokenFile: "/unused/owner-token",
      workerSelector: f.config.workerSelector ?? substrateActorSelector(SECRET, f.attemptID),
    }),
  );
  const store = createAgentTurnStore(f.database);
  const [approval] = await sql<{ revision: string }[]>`
    SELECT t.approved_requirement_revision_id AS revision FROM kabiro.change c
    JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.approved_requirement_revision_id=c.approved_requirement_revision_id WHERE c.id=${f.changeID}`;
  if (!approval) throw new Error("Requirement approval missing");
  const bindSession = (turnID: string, agentSessionID: string) =>
    sql`UPDATE kabiro.change SET session_runtime_attempt_id=${f.attemptID},opencode_session_id=${agentSessionID},session_state='starting',session_updated_at=now(),session_active_turn_id=${turnID},meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', COALESCE(meta->>'sessionNativeSessionConfirmedAt', now()::text)) WHERE id=${f.changeID}`;
  return {
    installation,
    admitTurn: async (runtimeReady: boolean) => {
      const { turn } = await store.admit(
        {
          kind: "change-start",
          commandId: uid(),
          projectId: f.projectID,
          ticketId: f.ticketID,
          changeId: f.changeID,
          createdBy: f.userID,
          conversationId: null,
        },
        {
          mode: "build",
          modelId: opts.modelId,
          skillRevisionIds: [],
          requiredSkillRevisionIds: [],
          conversationVersion: null,
          requirementRevisionId: approval.revision,
        },
      );
      const agentSessionID = `${opts.sessionPrefix}_${turn.id.replaceAll("-", "")}`;
      await sql`UPDATE kabiro.agent_turn SET coding_session_id=${agentSessionID},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${runtimeReady ? f.attemptID : null},meta=meta || jsonb_build_object('codingPromptText',${opts.promptText}::text,'codingBootstrap',true,'codingSessionTitle',${opts.sessionTitle}::text,'codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text)) WHERE id=${turn.id} AND change_id=${f.changeID}`;
      if (!(await store.getPending(turn.id))) throw new Error("Turn claim missing");
      if (runtimeReady) {
        await bindSession(turn.id, agentSessionID);
        await store.beginDispatch(turn.id);
      }
      return { turn, agentSessionID };
    },
    bindReadyTurn: async (turn: { id: string }, agentSessionID: string) => {
      await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
      await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${turn.id}`;
      await bindSession(turn.id, agentSessionID);
      return store.beginDispatch(turn.id);
    },
    wireHubAppInspection: (fixedTurnId?: string) => {
      f.hub.hasAppChannel = (_attempt, name) => name === "app";
      f.hub.parentOperation = async (_attempt, op) => {
        const req = JSON.parse(String(op["data"]));
        return {
          data: JSON.stringify({
            sessionId: req.sessionId,
            turnId: fixedTurnId ?? req.turnId,
            runtimeAttemptId: f.attemptID,
            generation: 1,
            app: req.call.arguments.app,
            headCommit: "a".repeat(40),
            workingTreeModified: false,
            observedAt: new Date().toISOString(),
          }),
        };
      };
    },
  };
}

export const substrateInstallConfig = (
  f: SubstrateFixtureHandle,
  kabiroCAFile: string,
  _deployment = "fresh-workspaces",
): SubstrateInstallationConfiguration =>
  buildInstallConfig(f.config, {
    kabiroCAFile,
    tokenFile: "/owner-token",
    workerSelector: {
      "kabiro.runtime/profile": f.config.profile,
      "kabiro.dev/deployment": "owned",
    },
    egressHosts: [],
  });

export const makeSubstrateRuntime = (
  f: SubstrateFixtureHandle,
  configuration: SubstrateInstallationConfiguration,
  call: SubstrateCall,
  secret = SECRET,
) =>
  createRuntimeController(f.database, f.hub, secret, {
    configuration,
    call,
    provisionerCall: call,
    forge: envForgejoClient(),
  });

export const markHubReady = (f: Pick<SubstrateFixtureHandle, "hub">, apps: string[] = ["app"]) => {
  f.hub.ready = () => true;
  f.hub.appChannels = () => apps;
  f.hub.processes = () => [{ name: "app", state: "running", output: "" }];
};

export const makeRuntimeSocket = (
  data: Record<string, unknown>,
  send: (raw: string | Buffer | Uint8Array) => number = () => 1,
) =>
  ({
    data,
    send,
    close() {},
    getBufferedAmount: () => 0,
  }) as unknown as ServerWebSocket<RuntimeSocketData>;

export function createControlledSubstrateRpc(
  database: ReturnType<typeof createDatabase>,
  runtime: NativeRuntime,
  opts: {
    requireScopedAtespace?: boolean;
    allowOverwrite?: boolean;
    allowedMethods?: (method: string) => boolean;
    beforeCall?: (method: string) => Promise<void>;
    shouldLose?: (method: string) => string | undefined;
  } = {},
) {
  const calls: { method: string; scope: string }[] = [];
  const store = createMockSubstrateStore(runtime, {
    ...(opts.allowOverwrite !== undefined && { allowOverwrite: opts.allowOverwrite }),
    strictDelete: "actor",
    shouldLose: (m) => opts.shouldLose?.(m),
    now: () => dbClock(database.client),
  });
  const call: SubstrateCall = async (method, input) => {
    if (opts.allowedMethods && !opts.allowedMethods(method))
      throw Error(`Uncommissioned controlled native method ${method}`);
    const { rawScope } = parseRpcTarget(method, (input ?? {}) as RpcReq);
    if (
      typeof rawScope !== "string" ||
      (opts.requireScopedAtespace && !/^(?:fa|proj)-[a-f0-9]{32}$/.test(rawScope))
    )
      throw Error(`Controlled native RPC has no exact scope for ${method}`);
    calls.push({ method, scope: rawScope });
    await opts.beforeCall?.(method);
    return store.call(method, input);
  };
  return { resources: store.spaces, calls, call };
}
