import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { kabiroSigningSecret } from "#auth/signing-secret";
import type { createDatabase } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import { runtimeConnectorToken, runtimeProjectEntryToken } from "#domain/runtime";
import { type SystemContract, systemContract } from "#domain/system-contract";
import { createForgejoClient } from "#forge/forge";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createCodingRuntimeShutdown } from "../../apps/kabiro/src/agents/agent/stop";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import {
  createSubstrateLifecycle,
  substrateActorSelector,
  substrateTemplateSHA256,
} from "../../apps/kabiro/src/coding/runtime/substrate";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-config";
import {
  createSubstrateControl,
  type NativeActor,
  type NativeRuntime,
  type SubstrateCall,
  type SubstrateConnection,
  SubstrateRPCError,
} from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { parseSubstrateProjectTemplate } from "../../apps/kabiro/src/coding/runtime/substrate-project-template";
import { createSubstrateProvisioner } from "../../apps/kabiro/src/coding/runtime/substrate-provision";
import {
  type ProjectConfigurationReader,
  renderSubstrateTemplate,
} from "../../apps/kabiro/src/coding/runtime/substrate-template";
import {
  applyEnv,
  approveTicketRequirement,
  openOwnedDatabase,
  seedProjectGraph,
  sha256,
  uid,
  withEnv,
  writeFixtureCa,
} from "./integration-helpers";
import {
  nativeInstallationFixture,
  nativeProjectBootstrap,
  nativeProjectTemplate,
  ownedRuntimeConfiguration,
} from "./native-project";

export { withEnv };

function envForgejoClient(): ReturnType<typeof createForgejoClient> {
  const [apiURL, token] = [
    process.env["KABIRO_FORGEJO_API_URL"],
    process.env["KABIRO_FORGEJO_TOKEN"],
  ];
  if (!apiURL || !token) throw new Error("Test Forgejo configuration is required");
  return createForgejoClient({ apiURL, token });
}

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

const SECRET = "owned-native-secret";
const EDITOR_PRINCIPAL = "user:system:serviceaccount:owned:kabiro-control";
const DEFAULT_CONN: SubstrateConnection = {
  bridge: "/unused-injected-bridge",
  endpoint: "127.0.0.1:1",
  caFile: "/unused/ca",
  tokenFile: "/unused/token",
};
const DEFAULT_CONTRACT: SystemContract = {
  version: 1,
  primaryApp: "web",
  apps: [
    { id: "web", label: "Owned Web", command: ["node", "web.js"], port: 4321, healthPath: "/" },
  ],
};

const mkMeta = (
  name: string,
  id: string,
  atespace?: string,
  createTime = new Date().toISOString(),
) => ({
  name,
  uid: id,
  version: "1",
  createTime,
  ...(atespace && { atespace }),
});
export const dbClock = async (sql: ReturnType<typeof createDatabase>["client"]) =>
  new Date(
    (await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`)[0]?.at ?? Date.now(),
  ).toISOString();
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
};

export const buildInstallConfig = (
  cfg: FixtureConfig,
  {
    tokenFile,
    ...over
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
  ...over,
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
) {
  const ownedDb = await openOwnedDatabase(10, 1);
  const { database } = ownedDb;
  const [userID, projectID, ticketID] = [uid(), uid(), uid()];
  const changeID = ticketID;
  const workspaceID = (
    kind === "personal"
      ? personalWorkspaceIdentity(projectID, userID)
      : ticketWorkspaceIdentity(ticketID)
  ).workspaceID;
  const branch =
    kind === "personal" ? "main" : `kabiro/change-${ticketID.replaceAll("-", "").slice(0, 12)}`;
  const attemptID = workspaceID;
  const [atespace, name] = [
    `proj-${projectID.replaceAll("-", "")}`,
    `runtime-${attemptID.replaceAll("-", "")}`,
  ];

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
      await approveTicketRequirement(
        sql,
        ticketID,
        userID,
        canonicalRequirementContent({
          summary: "Owned native Ticket fence fixture",
          acceptanceCriteria: ["Stale Source writers are rejected"],
          nonGoals: [],
        }),
      );
      await sql`UPDATE kabiro.ticket
        SET branch_name=${branch}, base_sha=${sourceRevision}, delivery_state='building', updated_at=now()
        WHERE id=${ticketID}`;
    }
    await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,ticket_id,branch,revision,state,atespace,actor_name,created_by)
      VALUES(${workspaceID},${projectID},${kind},${kind === "personal" ? userID : null},${kind === "ticket" ? ticketID : null},${branch},${sourceRevision},'stopped',${atespace},${name},${userID})`;
  });

  const space = { metadata: mkMeta(atespace, uid()) };
  const template = {
    metadata: mkMeta("runtime", uid(), atespace),
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
    },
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
  const createdActor = async (): Promise<NativeActor> => ({
    metadata: mkMeta(name, uid(), atespace, await dbClock(database.client)),
    actorTemplate: { atespace, name: "runtime" },
    workerSelector: {
      matchLabels: config.workerSelector ?? substrateActorSelector(SECRET, attemptID),
    },
    status: { state: "ACTOR_STATE_SUSPENDED" },
  });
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
    createdActor,
    hub,
    execution: (call?: SubstrateCall) => {
      const installation = buildInstallConfig(config, {
        tokenFile: "/unused/owner-token",
        workerSelector: config.workerSelector ?? substrateActorSelector(SECRET, attemptID),
      });
      const control = call ? createSubstrateControl(call) : undefined;
      const lifecycle = createSubstrateLifecycle({
        database,
        hub,
        secret: SECRET,
        installation,
        editor: control,
        owner: control,
        shutdownCoding: createCodingRuntimeShutdown(database, hub),
      });
      const provisioner = createSubstrateProvisioner({
        database,
        secret: SECRET,
        installation,
        lifecycle,
      });
      return {
        start: async (uid_: string) => {
          const existing = await lifecycle.findWorkspace(database.db, attemptID);
          return existing && existing.state !== "stopped"
            ? lifecycle.ensureRunning(database.db, existing, template)
            : provisioner.startWorkspace({
                projectID,
                userID: uid_,
                ticketID: kind === "ticket" ? ticketID : undefined,
              });
        },
        get: () => lifecycle.get(attemptID),
        resume: (_userID?: string) => lifecycle.resume(attemptID),
        suspend: () => lifecycle.suspend(attemptID),
        stop: () => lifecycle.stop(attemptID),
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
      const spec = {
        connectorURL: installation.connectorURL,
        egressHosts: installation.egressHosts,
        workerSelector,
        branch,
        environment: { environment: "development" as const, version: 0, secretKey: null },
        projectTemplate: nativeProjectTemplate,
        systemContract: {
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Owned",
              command: ["node", "server.mjs"],
              port: 4300,
              healthPath: "/",
            },
          ],
        },
      };
      await database.client`UPDATE kabiro.workspace
        SET revision=${sourceRevision}, state='starting', actor_name=${name},
            spec=${JSON.stringify(spec)}::text::jsonb, updated_at=now()
        WHERE id=${attemptID}`;
      const policy = {
        metadata: mkMeta("default", uid()),
        bindings: [{ role: "editor", members: [EDITOR_PRINCIPAL] }],
      };
      const egress = {
        metadata: mkMeta("default", uid(), atespace),
        rules: [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }],
      };
      const fixed: Record<string, unknown> = {
        CreateAtespace: space,
        GetAtespaceAccessPolicy: policy,
        CreateAtespaceAccessPolicy: policy,
        CreateActorTemplate: template,
        GetActorEgressPolicy: egress,
        CreateActorEgressPolicy: egress,
      };
      const withEgress = createSubstrateControl((m, req) =>
        m in fixed ? Promise.resolve(structuredClone(fixed[m])) : call(m, req),
      );
      controller = createRuntimeController(database, hub, SECRET, {
        configuration: installation,
        call: withEgress,
        provisionerCall: withEgress,
        forge: envForgejoClient(),
      });
      return controller;
    },
    async dispose() {
      activeRuns.clearProject(projectID);
      hub.revoke(attemptID);
      restoreEnv();
      await ownedDb.dispose();
    },
  };
}

type SubstrateFixtureHandle = Awaited<ReturnType<typeof substrateFixture>>;

export async function substrateTestTransport(path: string, port: number) {
  const sockets = new Set<Socket>();
  const server = createServer((inc) => {
    const up = connect({ host: "127.0.0.1", port });
    const destroy = () => {
      inc.destroy();
      up.destroy();
    };
    for (const s of [inc, up]) {
      sockets.add(s);
      s.on("error", destroy).once("close", () => {
        sockets.delete(s);
        destroy();
      });
    }
    inc.pipe(up);
    up.pipe(inc);
  });
  await new Promise<void>((ok, err) => server.once("error", err).listen(path, ok));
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
  const boot = nativeProjectBootstrap({
    projectId: input.projectID,
    controlUrl: input.connectorURL,
    kabiroCA: input.kabiroCA,
    entryTokens: Object.fromEntries(
      proj.containers.map(({ name }) => [
        name,
        runtimeProjectEntryToken(input.secret, input.projectID, name),
      ]),
    ),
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

type MockStoreOptions = {
  before?: (
    method: string,
    input: Record<string, unknown>,
    rawScope: unknown,
  ) => Promise<void> | void;
  shouldLose?: (method: string, kind: string) => string | undefined;
  now?: () => Promise<string> | string;
  allowOverwrite?: boolean;
  onCreateActor?: (
    incoming: Record<string, unknown>,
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
  const calls: Array<{ method: string; input: Record<string, unknown>; scope: string }> = [];
  const now = async () => (opts.now ? await opts.now() : new Date().toISOString());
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
  const call: SubstrateCall = async (method, rawInput) => {
    const req = (rawInput ?? {}) as RpcReq;
    const t = parseRpcTarget(method, req);
    await opts.before?.(method, req as Record<string, unknown>, t.rawScope);
    methods.push(method);
    calls.push({
      method,
      input: structuredClone(req as Record<string, unknown>),
      scope: typeof t.rawScope === "string" ? t.rawScope : t.space,
    });
    const objects = bucket(t.space);
    if (method.startsWith("Get"))
      return structuredClone(objects.get(t.key) ?? rpcErr("NotFound", "absent"));
    if (method.startsWith("Create")) {
      if (!opts.allowOverwrite && objects.has(t.key))
        rpcErr("AlreadyExists", `${t.kind} already exists`);
      creates.set(t.kind, (creates.get(t.kind) ?? 0) + 1);
      const spec = req[t.specKey];
      if (!spec) throw new Error(`Missing ${t.kind}`);
      const meta = {
        ...(spec["metadata"] as object),
        uid: uid(),
        version: "1",
        createTime: await now(),
      };
      let value: Record<string, unknown>;
      if (t.kind === "Tag") {
        const srcRef = spec["sourceActor"] as { atespace?: string; name?: string } | undefined;
        const srcActor = srcRef?.name
          ? (bucket(srcRef.atespace ?? t.space).get(`Actor:${srcRef.name}`) as
              | NativeActor
              | undefined)
          : undefined;
        const latestSnap = srcActor?.status.snapshots?.at(-1);
        if (srcActor?.status.state !== "ACTOR_STATE_SUSPENDED" || !latestSnap)
          return rpcErr(
            "FailedPrecondition",
            "CreateTag requires a suspended Actor with a snapshot",
          );
        const snapUID = uid();
        const tplUid = latestSnap.actorTemplateUid ?? uid();
        value = {
          ...spec,
          metadata: meta,
          status: {
            actorTemplateUid: tplUid,
            snapshot: {
              ...structuredClone(latestSnap),
              uuid: snapUID,
              generation: 1,
              owner: "SNAPSHOT_OWNER_TAG",
              actorTemplateUid: tplUid,
              durableSnapshot: {
                state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
                object: {
                  snapshotUri: `s3://owned/atespaces/${t.space}/tags/${meta.uid}/snapshots/${snapUID}`,
                },
              },
            },
          },
        };
      } else {
        let actorStatus: NativeActor["status"] = { state: "ACTOR_STATE_SUSPENDED" };
        if (t.kind === "Actor" && spec["sourceTag"]) {
          const tagRef = spec["sourceTag"] as { atespace?: string; name?: string };
          const tag = tagRef.name
            ? (bucket(tagRef.atespace ?? t.space).get(`Tag:${tagRef.name}`) as
                | {
                    scope?: string;
                    metadata?: { atespace?: string };
                    status?: {
                      actorTemplateUid?: string;
                      snapshot?: {
                        durableSnapshot?: { state?: string; object?: { snapshotUri?: string } };
                      };
                    };
                  }
                | undefined)
            : undefined;
          if (!tag) return rpcErr("FailedPrecondition", "Tag not found");
          if (tag.scope === "TAG_SCOPE_ATESPACE" && tag.metadata?.atespace !== t.space)
            return rpcErr("FailedPrecondition", "Tag is not published outside its Atespace");
          const snap = tag.status?.snapshot;
          if (
            snap?.durableSnapshot?.state !== "SNAPSHOT_STORAGE_STATE_COMPLETED" ||
            !snap.durableSnapshot.object?.snapshotUri
          )
            return rpcErr(
              "FailedPrecondition",
              "source Tag is still being created or failed creation",
            );
          const tplRef = spec["actorTemplate"] as { atespace?: string; name?: string } | undefined;
          const tplUid = (
            bucket(tplRef?.atespace ?? t.space).get(`ActorTemplate:${tplRef?.name ?? ""}`) as
              | { metadata?: { uid?: string } }
              | undefined
          )?.metadata?.uid;
          if (tplUid && tag.status?.actorTemplateUid && tag.status.actorTemplateUid !== tplUid)
            return rpcErr("FailedPrecondition", "source Tag template UID mismatch");
          actorStatus = {
            state: "ACTOR_STATE_SUSPENDED",
            lastAssignedGeneration: 1,
            snapshots: [
              {
                ...structuredClone(snap),
                generation: 1,
                owner: "SNAPSHOT_OWNER_TAG",
                actorTemplateUid: tag.status?.actorTemplateUid,
              } as NonNullable<NativeActor["status"]["snapshots"]>[number],
            ],
          };
        }
        value = (t.kind === "Actor" && opts.onCreateActor
          ? await opts.onCreateActor(spec)
          : undefined) ?? {
          ...spec,
          metadata: meta,
          ...(t.kind === "Actor" && { status: actorStatus }),
        };
      }
      setObj(objects, t.kind, t.objectName, t.key, value);
      const lostMsg = opts.shouldLose?.(method, t.kind);
      if (lostMsg) rpcErr("Unavailable", lostMsg);
      return structuredClone(value);
    }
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
          ...actor.status,
          state: "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: runtime },
        };
      } else {
        const generation = (actor.status.lastAssignedGeneration ?? 0) + 1;
        const snapUID = uid();
        const tplUid = (
          bucket(actor.actorTemplate?.atespace ?? "").get(
            `ActorTemplate:${actor.actorTemplate?.name ?? ""}`,
          ) as { metadata?: { uid?: string } } | undefined
        )?.metadata?.uid;
        actor.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: generation,
          snapshots: [
            ...(actor.status.snapshots ?? []),
            {
              uuid: snapUID,
              generation,
              owner: "SNAPSHOT_OWNER_ACTOR",
              fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
              actorTemplateUid: tplUid ?? uid(),
              sandboxRuntime: runtime,
              durableSnapshot: {
                state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
                object: {
                  snapshotUri: `s3://owned/atespaces/${t.space}/actors/${actor.metadata.uid}/snapshots/${snapUID}`,
                },
              },
            },
          ],
        };
      }
      setObj(objects, "Actor", t.objectName, t.key, actor);
      return { actor: structuredClone(actor) };
    }
    if (method === "DeleteActor" || method === "DeleteActorTemplate" || method === "DeleteTag") {
      const raw = objects.get(t.key);
      if (!raw && (method === "DeleteActor" || method === "DeleteTag"))
        rpcErr("NotFound", `${t.objectName} absent`);
      if (raw && (method === "DeleteActor" || method === "DeleteTag")) {
        const meta = (raw["metadata"] ?? {}) as { uid?: string; version?: string };
        const o = req["options"] as { uid?: string; version?: string | number } | undefined;
        if (
          (o?.uid && o.uid !== meta.uid) ||
          (o?.version !== undefined && String(o.version) !== meta.version)
        )
          rpcErr("FailedPrecondition", `Strict ${method} preconditions failed`);
      }
      objects.delete(t.key);
      if (t.objectName) opts.onDelete?.(t.kind, t.objectName);
      return {};
    }
    throw new Error(`Unexpected ${method}`);
  };
  return { bucket, creates, methods, calls, call, spaces };
}

export async function nativeJobsFixture(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  contract: SystemContract = DEFAULT_CONTRACT,
) {
  const [scope] = await database.client<
    { database: string; id: string; repository: string; actorTemplatePath: string }[]
  >`SELECT current_database() AS database,id,repository_url AS repository,actor_template_path AS "actorTemplatePath" FROM kabiro.project WHERE id=${projectID}`;
  if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.database))
    throw Error("Controlled native jobs require their owned database and Project");
  const forge = new URL(process.env["KABIRO_FORGEJO_PUBLIC_URL"] ?? "");
  if (forge.protocol !== "https:" || forge.port)
    throw Error("Controlled native jobs require their explicit Forge TLS origin");
  const declaration = systemContract.parse(contract);
  const directory = await mkdtemp(join(tmpdir(), "kabiro-native-jobs-"));
  const ca = await writeFixtureCa(directory);
  const base = nativeInstallationFixture();
  const conn = (tokenFile: string) => ({
    ...base.connection,
    bridge: "/unavailable-controlled-native-bridge",
    endpoint: "127.0.0.1:1",
    caFile: ca,
    tokenFile: join(directory, tokenFile),
  });
  const configuration: SubstrateInstallationConfiguration = {
    ...base,
    connection: conn("unavailable-editor-token"),
    provisioner: conn("unavailable-owner-token"),
    connectorURL: `wss://${forge.host}/internal/runtime-connect`,
    kabiroCAFile: ca,
    egressHosts: [forge.hostname],
  };
  const secret = kabiroSigningSecret();
  const hub = new RuntimeHub(async () => {});
  const projectReads: { repository: string; revision: string; actorTemplatePath: string }[] = [];
  const projectConfiguration = {
    systemContract: declaration,
    actorTemplate: { ...nativeProjectTemplate, path: scope.actorTemplatePath },
  };
  const readConfiguration: ProjectConfigurationReader = async (
    repository,
    revision,
    actorTemplatePath,
  ) => {
    if (
      repository !== scope.repository ||
      actorTemplatePath !== scope.actorTemplatePath ||
      !/^[a-f0-9]{40}$/.test(revision)
    )
      throw Error(
        "Controlled native Project reads require their exact repository, commit and path",
      );
    projectReads.push({ repository, revision, actorTemplatePath });
    return structuredClone(projectConfiguration);
  };
  const store = createMockSubstrateStore(configuration.runtime, {
    now: () => dbClock(database.client),
    before: async (method, _input, rawScope) => {
      if (typeof rawScope !== "string" || !/^(?:fa|proj)-[a-f0-9]{32}$/.test(rawScope))
        throw Error(`Controlled native RPC has no exact scope for ${method}`);
    },
  });
  const attempts = new Set<string>();
  const track = async (work: Promise<string>) => {
    const id = await work;
    attempts.add(id);
    return id;
  };
  const control = createSubstrateControl(store.call);
  const lifecycle = createSubstrateLifecycle({
    database,
    hub,
    secret,
    installation: configuration,
    editor: control,
    owner: control,
  });
  const provisioner = createSubstrateProvisioner({
    database,
    secret,
    installation: configuration,
    lifecycle,
    readConfiguration,
    readContract: async () => structuredClone(declaration),
  });
  return {
    calls: store.calls,
    projectReads,
    resources: store.spaces,
    configuration,
    startVerification: (id: string, userID: string) =>
      track(provisioner.startVerification(projectID, id, userID)),
    startStaging: (userID: string, options?: { revision?: string; replacement?: boolean }) =>
      track(provisioner.startStaging(projectID, userID, options)),
    startPublication: (id: string, userID: string) =>
      track(provisioner.startPublication(projectID, id, userID)),
    stop: async (attemptID: string) => void (await lifecycle.stop(attemptID)),
    token: (attemptID: string, generation: number) =>
      runtimeConnectorToken(secret, attemptID, generation),
    async close() {
      for (const id of attempts) hub.revoke(id);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export const substrateInstallConfig = (
  f: SubstrateFixtureHandle,
  kabiroCAFile: string,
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
    call: createSubstrateControl(call),
    provisionerCall: createSubstrateControl(call),
    forge: envForgejoClient(),
  });

export const makeRuntimeSocket = (
  data: RuntimeSocketData,
  send: (raw: string | Buffer | Uint8Array) => number = () => 1,
) =>
  ({
    data,
    send,
    close() {},
    getBufferedAmount: () => 0,
  }) as unknown as ServerWebSocket<RuntimeSocketData>;
