import { readFileSync } from "node:fs";
import {
  and,
  asc,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import {
  project,
  projectRelease,
  ticket as ticketTable,
  verification,
  type WorkspaceKind,
  type WorkspaceSpec,
  workspace,
} from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import {
  hashConnectorToken,
  resolveActorEgressRules,
  runtimeConnectorToken,
  runtimeIdentity,
  runtimeProjectEntryToken,
} from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import { computeTierResources, type ExecutionPolicy } from "#domain/usage";
import { activeRuns } from "../../agents/active-runs";
import {
  type CodingRuntimeShutdown,
  createCodingRuntimeShutdown,
  requireStoppedAgentInputsIn,
} from "../../agents/agent/api";
import {
  assertUntrashedTicketIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import type { RuntimeAttempt } from "./contracts";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateControl,
  isNativeActor,
  isSubstrateRPCError,
  type NativeActor,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateControl,
} from "./substrate-control";
import {
  declaredAppName,
  type ProjectConfigurationReader,
  readStoredProjectTemplate,
  renderSubstrateTemplate,
  substrateActorSelector,
  substrateBootstrapCA,
  substrateDigestImageSchema,
} from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type RecordStart = (tx: DbExecutor, workspaceID: string) => Promise<void>;
type ProjectEnvironments = typeof project.$inferSelect.environments;

const substrateConnection = z.strictObject({
  bridge: z.string().startsWith("/"),
  endpoint: z.string().min(1),
  caFile: z.string().startsWith("/"),
  tokenFile: z.string().startsWith("/"),
});

export const nativeRuntime = z.object({
  sandboxClass: z.enum(["gvisor", "microvm"]),
  version: z.object({
    schemaVersion: z.literal("v1"),
    attributes: z.array(z.object({ key: z.string(), value: z.string() })).min(1),
  }),
});

export const substrateBrowserInstallationSchema = z.strictObject({
  image: substrateDigestImageSchema,
  routerURL: z.url(),
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
export type SubstrateBrowserInstallation = z.infer<typeof substrateBrowserInstallationSchema>;

const substrateResources = z.strictObject({
  cpuMilli: z.number().int().positive().max(1_000_000),
  memoryMiB: z.number().int().positive().max(10_000_000),
});

const installationConfiguration = z.strictObject({
  connection: substrateConnection,
  provisioner: substrateConnection,
  editorPrincipal: z.string().regex(/^user:system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+$/),
  connectorURL: z.url(),
  publicOrigin: z.url().optional(),
  kabiroCAFile: z.string().startsWith("/").optional(),
  workloadImage: substrateDigestImageSchema,
  resources: substrateResources.optional(),
  browserResources: substrateResources.optional(),
  router: z
    .strictObject({
      url: z.url().optional(),
      caFile: z.string().startsWith("/").optional(),
      credentialFile: z.string().startsWith("/").optional(),
      browserImage: substrateDigestImageSchema.optional(),
    })
    .optional(),
  profile: z.string().min(1).max(63),
  runtime: nativeRuntime,
  workerSelector: z.record(z.string(), z.string()).refine((l) => Object.keys(l).length > 0),
  egressHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)),
  openRegistryEgress: z.boolean().optional(),
});
export type SubstrateInstallationConfiguration = z.infer<typeof installationConfiguration>;

export function substrateInstallationConfiguration(
  input: unknown,
): SubstrateInstallationConfiguration {
  const parsed = installationConfiguration.parse(input);
  return { ...parsed, resources: parsed.resources ?? computeTierResources("small", "workspace") };
}

const objectRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export function applyActorEdgeConfiguration(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const [conn, forge, ca] = [
    env["KABIRO_ACTOR_CONNECTOR_URL"],
    env["KABIRO_FORGEJO_ACTOR_URL"],
    env["KABIRO_ACTOR_CA_FILE"],
  ];
  const existing = Array.isArray(raw["egressHosts"])
    ? raw["egressHosts"].filter((e): e is string => typeof e === "string")
    : [];
  const egressHosts = [
    ...new Set([
      ...existing,
      ...(conn ? [new URL(conn).hostname] : []),
      ...(forge ? [new URL(forge).hostname] : []),
    ]),
  ];
  const publicOrigin =
    typeof raw["publicOrigin"] === "string"
      ? raw["publicOrigin"]
      : conn && env["KABIRO_BASE_URL"]
        ? new URL(env["KABIRO_BASE_URL"]).origin
        : undefined;
  const connection = {
    bridge: SUBSTRATE_CONTROL_DEFAULTS.bridge,
    endpoint: SUBSTRATE_CONTROL_DEFAULTS.endpoint,
    caFile: SUBSTRATE_CONTROL_DEFAULTS.caFile,
    tokenFile: SUBSTRATE_CONTROL_DEFAULTS.tokenFile,
    ...objectRecord(raw["connection"]),
  };
  const [ns, sa] = [env["KABIRO_NAMESPACE"], env["KABIRO_SERVICE_ACCOUNT"]];
  const derivedPrincipal = ns && sa ? `user:system:serviceaccount:${ns}:${sa}` : undefined;
  let derivedWorkloadImage: string | undefined;
  try {
    const parsed = JSON.parse(env["KABIRO_RUNTIME_ARTIFACTS"]?.trim() || "null") as Record<
      string,
      unknown
    > | null;
    if (typeof parsed?.["runtime-host"] === "string") derivedWorkloadImage = parsed["runtime-host"];
  } catch {}
  const { deployment: _d, database: _db, ...rest } = raw;
  return {
    ...rest,
    connection,
    provisioner: {
      ...connection,
      tokenFile: SUBSTRATE_CONTROL_DEFAULTS.provisionerTokenFile,
      ...objectRecord(raw["provisioner"]),
    },
    ...(rest["editorPrincipal"] === undefined && derivedPrincipal
      ? { editorPrincipal: derivedPrincipal }
      : {}),
    ...(rest["workloadImage"] === undefined && derivedWorkloadImage
      ? { workloadImage: derivedWorkloadImage }
      : {}),
    ...(conn ? { connectorURL: conn } : {}),
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(ca ? { kabiroCAFile: ca } : {}),
    egressHosts,
  };
}

export function configuredSubstrateInstallation() {
  const file = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
  return file
    ? substrateInstallationConfiguration({
        openRegistryEgress: true,
        ...applyActorEdgeConfiguration(JSON.parse(readFileSync(file, "utf8"))),
      })
    : undefined;
}

const inFlightOperations = new Set<Promise<unknown>>();
export function trackNativeOperation<T>(operation: Promise<T>) {
  inFlightOperations.add(operation);
  const done = () => void inFlightOperations.delete(operation);
  operation.then(done, done);
  return operation;
}

export async function drainNativeOperations(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (inFlightOperations.size && Date.now() < deadline) {
    await Promise.race([
      Promise.allSettled([...inFlightOperations]),
      Bun.sleep(Math.max(1, deadline - Date.now())),
    ]);
  }
  return inFlightOperations.size;
}

const persistentControlCache = new Map<string, SubstrateControl>();
export function cachedPersistentControl(
  connection: SubstrateInstallationConfiguration["connection"],
): SubstrateControl {
  const key = `${connection.bridge}\0${connection.endpoint}\0${connection.tokenFile}\0${connection.caFile}`;
  let client = persistentControlCache.get(key);
  if (!client) {
    client = createSubstrateControl(connection);
    persistentControlCache.set(key, client);
  }
  return client;
}

export function applyProjectExecutionPolicy(
  base: SubstrateInstallationConfiguration,
  policy: Pick<ExecutionPolicy, "computeTier" | "egressHosts">,
  options: { applyTier?: boolean; kind?: "workspace" | "preview" } = {},
): SubstrateInstallationConfiguration {
  const egressHosts = [...new Set([...base.egressHosts, ...policy.egressHosts])];
  let resources = base.resources;
  if (options.applyTier) {
    const tierBase = computeTierResources(policy.computeTier, options.kind ?? "workspace");
    resources = base.resources
      ? {
          cpuMilli: Math.min(tierBase.cpuMilli, base.resources.cpuMilli),
          memoryMiB: Math.min(tierBase.memoryMiB, base.resources.memoryMiB),
        }
      : tierBase;
  }
  return { ...base, egressHosts, ...(resources ? { resources } : {}) };
}

const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;
const freshActorName = (id: string) =>
  `ws-${id.slice(0, 8)}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`).attemptID;

const substrateActorView = (actor: {
  metadata: { uid: string; version: string };
  status: { state: string };
}) => ({
  engine: "substrate" as const,
  actorUID: actor.metadata.uid,
  state: actor.status.state,
  version: actor.metadata.version,
});

const STAGING_CAPACITY_FAILURE =
  "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.";
const WORKSPACE_COLUMNS = {
  id: workspace.id,
  projectID: workspace.projectId,
  kind: workspace.kind,
  ownerUserID: workspace.ownerUserId,
  ticketID: workspace.ticketId,
  branch: workspace.branch,
  revision: workspace.revision,
  state: workspace.state,
  failure: workspace.failure,
  atespace: workspace.atespace,
  actorName: workspace.actorName,
  actorUID: workspace.actorUid,
  spec: workspace.spec,
  createdAt: workspace.createdAt,
  updatedAt: workspace.updatedAt,
  readyAt: workspace.readyAt,
};

const selectWorkspace = async (db: DbExecutor, id: string) =>
  (await db.select(WORKSPACE_COLUMNS).from(workspace).where(eq(workspace.id, id)))[0] ?? null;
type WorkspaceActorRow = NonNullable<Awaited<ReturnType<typeof selectWorkspace>>>;

function toRuntimeAttempt(
  row: WorkspaceActorRow,
  native?: { engine: "substrate"; state: string; actorUID?: string; version?: string },
  currentStaging = false,
): RuntimeAttempt {
  return {
    id: row.id,
    projectId: row.projectID,
    workspaceId: row.id,
    runtimeKind: row.kind,
    currentStaging,
    state: row.state,
    ...(row.ticketID ? { changeId: row.ticketID } : {}),
    ...(row.kind === "personal" || row.kind === "ticket" ? { workspaceKind: row.kind } : {}),
    ...(row.ownerUserID ? { ownerUserId: row.ownerUserID } : {}),
    ...(row.revision ? { revision: row.revision } : {}),
    ...(row.failure ? { failure: row.failure } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.readyAt ? { readyAt: row.readyAt.toISOString() } : {}),
    ...(native ? { native } : {}),
  };
}

export async function authorizeRuntimeSourceIn(
  tx: DbExecutor,
  workspaceID: string,
): Promise<string> {
  const [ws] = await tx
    .select({ repository: project.repositoryUrl })
    .from(workspace)
    .innerJoin(project, eq(project.id, workspace.projectId))
    .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
    .where(
      and(
        eq(workspace.id, workspaceID),
        isNotNull(workspace.spec),
        isNotNull(workspace.actorUid),
        inArray(workspace.state, ["starting", "ready"]),
        isNull(workspace.readyAt),
        or(
          isNull(workspace.ticketId),
          and(isNotNull(ticketTable.id), isNull(ticketTable.trashedAt)),
        ),
      ),
    );
  if (!ws) throw new CommandError("forbidden", "Current native Source grant required");
  return ws.repository;
}

async function loadProject(db: DbExecutor, projectID: string) {
  const [proj] = await db
    .select({
      repository: project.repositoryUrl,
      branch: project.defaultBranch,
      actorTemplatePath: project.actorTemplatePath,
      environments: project.environments,
      stagingWorkspaceId: project.stagingWorkspaceId,
    })
    .from(project)
    .where(eq(project.id, projectID));
  if (!proj) throw new CommandError("not-found", "Project not found");
  return proj;
}

const loadApprovedTicket = (db: DbExecutor, ticketID: string, projectID?: string) =>
  db
    .select({
      projectID: ticketTable.projectId,
      ticketID: ticketTable.id,
      revision: expression<string>`COALESCE(${ticketTable.headSha}, ${ticketTable.baseSha})`,
      branch: ticketTable.branchName,
    })
    .from(ticketTable)
    .where(
      and(
        eq(ticketTable.id, ticketID),
        projectID ? eq(ticketTable.projectId, projectID) : undefined,
        isNull(ticketTable.trashedAt),
        isNotNull(ticketTable.branchName),
        expression`COALESCE(${ticketTable.headSha}, ${ticketTable.baseSha}) IS NOT NULL`,
      ),
    )
    .then(([row]) => row);

export async function ensureWorkspaceRecord(
  database: Database,
  userID: string,
  selection: { projectID: string } | { changeID: string } | { ticketID: string },
  workspaceID: string,
): Promise<void> {
  const personal = "projectID" in selection;
  const ticketID = personal
    ? null
    : "ticketID" in selection
      ? selection.ticketID
      : selection.changeID;
  await withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
    const readMeta = async (tx: DbExecutor) => {
      const [existing] = await tx
        .select({ id: workspace.id })
        .from(workspace)
        .where(eq(workspace.id, workspaceID));
      if (existing) return null;
      const approved = ticketID ? await loadApprovedTicket(tx, ticketID) : undefined;
      if (!personal && !approved)
        throw new CommandError("unavailable", "Approved Ticket source is not ready");
      const projectID = personal ? selection.projectID : approved?.projectID;
      if (!projectID) throw new CommandError("not-found", "Project not found");
      await projectDevelopmentAuthorityIn(tx, userID, projectID);
      return { projectID, approved, proj: await loadProject(tx, projectID) };
    };
    const insert = (
      tx: DbExecutor,
      meta: NonNullable<Awaited<ReturnType<typeof readMeta>>>,
      rev: string,
    ) =>
      tx
        .insert(workspace)
        .values({
          id: workspaceID,
          projectId: meta.projectID,
          kind: personal ? "personal" : "ticket",
          ownerUserId: personal ? userID : null,
          ticketId: meta.approved?.ticketID ?? null,
          branch: meta.approved?.branch ?? meta.proj.branch,
          revision: rev,
          state: "stopped",
          atespace: projectAtespaceName(meta.projectID),
          actorName: freshActorName(workspaceID),
          createdBy: userID,
        })
        .onConflictDoNothing();

    const pending = await database.db.transaction(async (tx) => {
      const meta = await readMeta(tx);
      if (!meta) return null;
      if (!meta.approved?.revision) return meta;
      await insert(tx, meta, meta.approved.revision);
      return null;
    });
    if (!pending) return;
    const rev = await resolveRepositoryRevision(pending.proj.repository, pending.proj.branch);
    await database.db.transaction(async (tx) => {
      const meta = await readMeta(tx);
      if (meta) await insert(tx, meta, meta.approved?.revision ?? rev);
    });
  });
}

async function authorizeWorkspaceStartIn(
  tx: DbExecutor,
  ws: Pick<WorkspaceActorRow, "id" | "projectID" | "kind" | "ticketID">,
  projectID: string,
  userID: string,
  sourceOnly: boolean,
) {
  if (ws.projectID !== projectID)
    throw new CommandError("forbidden", "Current native Workspace grant required");
  if (ws.kind === "personal") return void (await workspaceWriteAuthorityIn(tx, ws.id, userID));
  if (!ws.ticketID) throw new CommandError("forbidden", "Ticket Workspace identity missing");
  const [row] = await tx
    .select({ id: ticketTable.id })
    .from(ticketTable)
    .where(
      and(
        eq(ticketTable.id, ws.ticketID),
        isNull(ticketTable.trashedAt),
        expression`${ticketTable.deliveryState} IS DISTINCT FROM 'delivered'`,
      ),
    );
  if (!row) throw new CommandError("conflict", "Ticket execution is no longer active");
  if (sourceOnly) return void (await workspaceAuthorityIn(tx, ws.id, userID));
  const activeRun = activeRuns.byTicket(ws.ticketID);
  if (!activeRun) return void (await workspaceWriteAuthorityIn(tx, ws.id, userID));
  await projectAuthorityIn(tx, userID, ws.projectID);
  if (activeRun.userId !== userID)
    throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
}

function resolveEnvironmentSpec(
  environments: ProjectEnvironments | undefined,
  priorEnv: WorkspaceSpec["environment"] | undefined,
  envScope: "development" | "main-preview" | null,
): NonNullable<WorkspaceSpec["environment"]> {
  if (priorEnv) return priorEnv;
  if (!envScope) return { environment: "development", version: 0, secretKey: null };
  const env = environments?.[envScope];
  return {
    environment: envScope,
    version: env ? Number(env.version) : 0,
    secretKey: env?.secretKey ?? null,
  };
}

export function createSubstrateRuntime(deps: {
  database: Database;
  hub: RuntimeHub;
  secret: string;
  installation: SubstrateInstallationConfiguration;
  editor?: SubstrateControl | undefined;
  owner?: SubstrateControl | undefined;
  shutdownCoding?: CodingRuntimeShutdown | undefined;
  readConfiguration?: ProjectConfigurationReader | undefined;
  readContract?: ((repository: string, revision: string) => Promise<SystemContract>) | undefined;
}) {
  const { database, hub, secret, installation, readConfiguration, readContract } = deps;
  const editor = deps.editor ?? cachedPersistentControl(installation.connection);
  const owner = deps.owner ?? cachedPersistentControl(installation.provisioner);
  const shutdownCoding = deps.shutdownCoding ?? createCodingRuntimeShutdown(database, hub);

  if (installation.router && (installation.router.caFile ?? installation.connection.caFile)) {
    hub.configureRouter({
      routerURL: installation.router.url ?? SUBSTRATE_CONTROL_DEFAULTS.routerURL,
      caFile: (installation.router.caFile ?? installation.connection.caFile) as string,
      credentialFile:
        installation.router.credentialFile ?? SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile,
    });
  }

  const refOf = (r: { atespace: string; actorName: string }) => ({
    atespace: r.atespace,
    name: r.actorName,
  });
  const lockOwner = <T>(id: string, fn: (db: DbExecutor) => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`runtime:${id}`, () => fn(database.db)));
  const loadWorkspace = async (db: DbExecutor, id: string) => {
    const row = await selectWorkspace(db, id);
    if (!row) throw new CommandError("not-found", "Workspace not found");
    return row;
  };
  const updateWorkspace = async (
    db: DbExecutor,
    id: string,
    values: PgUpdateSetSource<typeof workspace>,
    where?: SQL,
  ): Promise<WorkspaceActorRow | undefined> => {
    const [updated] = await db
      .update(workspace)
      .set(values)
      .where(and(eq(workspace.id, id), where))
      .returning(WORKSPACE_COLUMNS);
    if (updated) await notifyRuntimeAttemptById(db, id);
    return updated;
  };
  const allow = (
    row: Pick<WorkspaceActorRow, "id" | "atespace" | "actorName">,
    actor: Pick<NativeActor, "metadata" | "status">,
    connectNow = false,
  ) => {
    const token = runtimeConnectorToken(secret, row.id);
    const listenURL = actor.status.assignedNode?.startsWith("http://127.0.0.1:")
      ? actor.status.assignedNode
      : undefined;
    hub.allow(row.id, hashConnectorToken(token), actor.metadata.uid, {
      token,
      atespace: row.atespace,
      actorName: row.actorName,
      ...(listenURL ? { listenURL } : {}),
    });
    if (connectNow) hub.connect(row.id);
  };
  const ensureEgress = (
    ref: { atespace: string; name: string },
    spec: WorkspaceSpec | null,
    readyAt: Date | null,
    isolated = false,
  ) => {
    if (readyAt != null) return Promise.resolve();
    const u = new URL(spec?.connectorURL ?? installation.connectorURL);
    return editor.ensureActorEgressPolicy(
      ref,
      resolveActorEgressRules({
        connectorHost: u.hostname,
        connectorPort: Number(u.port || 443),
        egressHosts: spec?.egressHosts ?? installation.egressHosts,
        openRegistryEgress: spec?.openRegistryEgress ?? installation.openRegistryEgress,
        isolated,
      }),
    );
  };

  async function remember(
    db: DbExecutor,
    row: WorkspaceActorRow,
    value: unknown,
  ): Promise<NativeActor> {
    if (!isNativeActor(value)) throw new Error("Native Actor response is invalid");
    if (!row.actorUID) {
      await db
        .update(workspace)
        .set({ actorUid: value.metadata.uid })
        .where(and(eq(workspace.id, row.id), isNull(workspace.actorUid)));
    }
    return value;
  }

  async function observe(db: DbExecutor, row: WorkspaceActorRow): Promise<NativeActor> {
    const value = await editor.getActor(refOf(row));
    if (!value) throw new Error("Original native Actor not observed");
    return remember(db, row, value);
  }

  async function recordCrash(db: DbExecutor, row: WorkspaceActorRow, actor: NativeActor) {
    if (actor.status.state !== "ACTOR_STATE_CRASHED") return;
    const failure =
      actor.status.crash?.message === "killed for exceeding its memory limit"
        ? "Native execution exceeded its memory limit. Its latest filesystem state is not a confirmed recovery point; retained resources were not reverted or replaced."
        : "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
    await updateWorkspace(
      db,
      row.id,
      { state: "failed", failure, updatedAt: expression`now()` },
      and(
        inArray(workspace.state, ["starting", "ready", "paused", "failed"]),
        or(
          ne(workspace.state, "failed"),
          expression`${workspace.failure} IS DISTINCT FROM ${failure}`,
        ),
      ),
    );
  }

  async function suspendIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.state === "stopped") throw new Error("Native Actor is stopped");
    const before = await observe(db, row);
    if (
      !["ACTOR_STATE_RUNNING", "ACTOR_STATE_SUSPENDED", "ACTOR_STATE_SUSPENDING"].includes(
        before.status.state,
      )
    )
      throw new CommandError(
        "unavailable",
        "Native pause outcome is unsettled; no operation was repeated",
      );
    if (
      before.status.state === "ACTOR_STATE_RUNNING" &&
      row.kind === "ticket" &&
      row.ticketID &&
      activeRuns.byTicket(row.ticketID)
    )
      throw new CommandError(
        "conflict",
        "Stop Coding before pausing this Workspace. File access may resume compute, never AI work.",
      );
    hub.suspend(row.id);
    const returned =
      before.status.state === "ACTOR_STATE_SUSPENDED"
        ? before
        : await editor.suspendActor(refOf(row), "DURABILITY_MODE_ASYNCHRONOUS");
    if (returned?.status.state !== "ACTOR_STATE_SUSPENDED")
      throw new Error("Original native Actor is not suspended");
    hub.revoke(row.id);
    const saved = await updateWorkspace(
      db,
      row.id,
      {
        state: "paused",
        failure: expression`CASE WHEN ${workspace.readyAt} IS NULL THEN ${workspace.failure} ELSE NULL END`,
        updatedAt: expression`now()`,
      },
      ne(workspace.state, "stopped"),
    );
    return toRuntimeAttempt(saved ?? { ...row, state: "paused" }, substrateActorView(returned));
  }

  async function stopIn(
    db: DbExecutor,
    row: WorkspaceActorRow,
    options?: { replacingFailed?: boolean },
  ): Promise<WorkspaceActorRow> {
    if (row.state === "stopped") return row;
    if (row.kind !== "staging" && !options?.replacingFailed)
      await requireStoppedAgentInputsIn(db, row.id);
    await shutdownCoding(row.id);
    hub.revoke(row.id);
    await editor.deleteActor(refOf(row), { uid: row.actorUID ?? undefined, throwOnError: true });
    return (
      (await updateWorkspace(db, row.id, { state: "stopped", updatedAt: expression`now()` })) ?? {
        ...row,
        state: "stopped",
      }
    );
  }

  async function handleResumeError(
    db: DbExecutor,
    row: WorkspaceActorRow,
    cause: unknown,
    canWait: boolean,
  ): Promise<never> {
    if (isSubstrateRPCError(cause, "ResourceExhausted")) {
      const failure =
        row.kind === "staging"
          ? STAGING_CAPACITY_FAILURE
          : "Compute capacity is currently full. Wait for an idle workspace to pause or lower the project compute tier in Usage & limits, then retry.";
      await updateWorkspace(
        db,
        row.id,
        { state: "failed", failure, updatedAt: expression`now()` },
        and(eq(workspace.state, "starting"), isNull(workspace.readyAt)),
      ).catch(() => {});
      if (canWait) throw new CommandError("unavailable", failure);
    }
    try {
      const cur = await editor.getActor(refOf(row));
      if (cur?.status.state === "ACTOR_STATE_CRASHED")
        await recordCrash(db, row, await remember(db, row, cur));
    } catch {}
    throw cause;
  }

  async function resumeActor(
    db: DbExecutor,
    row: WorkspaceActorRow,
    before: NativeActor,
    hasUser: boolean,
    egressEnsured = false,
  ) {
    const state = before.status.state;
    if (state === "ACTOR_STATE_RUNNING" || (state === "ACTOR_STATE_RESUMING" && !hasUser)) {
      allow(row, before, true);
      return before;
    }
    if (state === "ACTOR_STATE_CRASHED") await recordCrash(db, row, before);
    if (state !== "ACTOR_STATE_SUSPENDED" && state !== "ACTOR_STATE_RESUMING")
      throw new CommandError(
        "unavailable",
        "Native Actor is not suspended; cannot resume right now",
      );
    if (!egressEnsured) await ensureEgress(refOf(row), row.spec, row.readyAt);
    if (state === "ACTOR_STATE_SUSPENDED")
      await updateWorkspace(
        db,
        row.id,
        { state: "starting", failure: null, updatedAt: expression`now()` },
        ne(workspace.state, "stopped"),
      );
    allow(row, before);
    let res: NativeActor | null = null;
    try {
      res = await editor.resumeActor(refOf(row));
    } catch (cause) {
      return await handleResumeError(db, row, cause, hasUser && row.kind !== "staging");
    }
    const observed = res ? await remember(db, row, res) : await observe(db, row);
    await recordCrash(db, row, observed);
    if (observed.status.state !== "ACTOR_STATE_CRASHED") {
      allow(row, observed, true);
    }
    return observed;
  }

  async function ensureRunningRow(
    db: DbExecutor,
    initialRow: WorkspaceActorRow,
    template?: { metadata: { name: string } } & Record<string, unknown>,
    hasUser = true,
    currentStaging = false,
  ): Promise<RuntimeAttempt> {
    if (initialRow.state === "stopped")
      throw new Error("Native name is retired; it cannot be recreated");
    let row = initialRow;
    let actor: NativeActor;
    if (!row.actorUID) {
      if (!template) throw new Error("ActorTemplate is required to create a native Actor");
      await withRuntimeSingleflight(`project-atespace:${row.projectID}`, () =>
        owner.ensureAtespace(row.atespace, installation.editorPrincipal),
      );
      await withRuntimeSingleflight(
        `project-template:${row.atespace}:${template.metadata.name}`,
        () => editor.ensureActorTemplateExists(template),
      );
      const ref = refOf(row);
      actor = await remember(
        db,
        row,
        await editor.ensureActor(ref, {
          metadata: ref,
          actorTemplate: { atespace: row.atespace, name: template.metadata.name },
          workerSelector: {
            matchLabels: row.spec?.workerSelector ?? substrateActorSelector(secret, row.id),
          },
        }),
      );
      row = { ...row, actorUID: actor.metadata.uid };
    } else actor = await observe(db, row);
    await ensureEgress(refOf(row), row.spec, row.readyAt, row.kind === "publication");
    const observed = await resumeActor(db, row, actor, hasUser, true);
    const finalState =
      observed.status.state === "ACTOR_STATE_CRASHED"
        ? "failed"
        : row.state === "paused"
          ? "starting"
          : row.state;
    return toRuntimeAttempt(
      { ...row, state: finalState },
      substrateActorView(observed),
      currentStaging,
    );
  }

  async function recoverIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.state === "stopped" || !row.actorUID) return;
    const actor = await observe(db, row);
    if (actor.status.state === "ACTOR_STATE_CRASHED") return recordCrash(db, row, actor);
    if (actor.status.state === "ACTOR_STATE_RESUMING")
      return void (await resumeActor(
        db,
        row,
        actor,
        row.state === "starting" || row.state === "ready",
      ));
    if (actor.status.state === "ACTOR_STATE_SUSPENDED") {
      if (row.state === "ready") await suspendIn(db, row);
    } else if (
      actor.status.state === "ACTOR_STATE_RUNNING" &&
      (row.state === "starting" || row.state === "ready" || (row.kind !== "staging" && row.readyAt))
    )
      allow(row, actor, true);
  }

  async function loadTemplateAndContract(
    repository: string,
    revision: string,
    tplPath: string,
    opts: {
      allowAgent: boolean;
      prior?: WorkspaceActorRow | null | undefined;
      fallbackBranch?: string | undefined;
      includeContract: "from-config" | "explicit" | "none";
    },
  ) {
    if (
      opts.prior?.actorUID !== null &&
      opts.prior?.state !== "failed" &&
      opts.prior?.state !== "stopped" &&
      opts.prior?.revision === revision &&
      opts.prior?.spec?.projectTemplate
    )
      return {
        revision: opts.prior.revision,
        projectTemplate: opts.prior.spec.projectTemplate,
        contract: (opts.prior.spec.systemContract as SystemContract | null) ?? null,
      };
    if (!readConfiguration)
      throw new Error("Native execution requires the normal exact-revision Project reader");
    const [base, explicitContract] = await Promise.all([
      (async () => {
        let rev = revision;
        let cfg = await readConfiguration(repository, rev, tplPath);
        if (!cfg.actorTemplate && opts.fallbackBranch) {
          const latestRev = await resolveRepositoryRevision(repository, opts.fallbackBranch).catch(
            () => null,
          );
          if (latestRev && latestRev !== rev) {
            const latestCfg = await readConfiguration(repository, latestRev, tplPath).catch(
              () => null,
            );
            if (latestCfg?.actorTemplate) [rev, cfg] = [latestRev, latestCfg];
          }
        }
        return { rev, cfg };
      })(),
      opts.includeContract === "explicit" && readContract
        ? readContract(repository, revision)
        : Promise.resolve(null),
    ]);
    if (!base.cfg.actorTemplate)
      throw opts.allowAgent
        ? new CommandError("invalid", `Saved ${tplPath} is required for Workspace Start`)
        : new Error(`Saved ${tplPath} is required for native execution`);
    const contract =
      opts.includeContract === "explicit"
        ? explicitContract
        : opts.includeContract === "from-config"
          ? base.cfg.systemContract
          : null;
    return { revision: base.rev, projectTemplate: base.cfg.actorTemplate, contract };
  }

  async function prepareAndProvision(
    db: DbExecutor,
    opts: {
      id: string;
      projectID: string;
      kind: WorkspaceKind;
      ownerUserID: string | null;
      ticketID: string | null;
      userID: string;
      repository: string;
      branch: string;
      revision: string;
      actorTemplatePath: string;
      environments: ProjectEnvironments | undefined;
      envScope: "development" | "main-preview" | null;
      applyTier: boolean;
      policyKind?: "preview" | undefined;
      allowAgent: boolean;
      prior?: WorkspaceActorRow | null | undefined;
      specBranch?: string | undefined;
      personalFallbackBranch?: string | undefined;
      includeContract: "from-config" | "explicit" | "none";
      currentStaging?: boolean | undefined;
      beforeUpsert?: ((tx: DbExecutor) => Promise<void>) | undefined;
      afterUpsert?: ((tx: DbExecutor) => Promise<void>) | undefined;
    },
  ): Promise<RuntimeAttempt> {
    const projectPolicy = await policyIn(db, opts.projectID);
    const selected = applyProjectExecutionPolicy(installation, projectPolicy.effective, {
      applyTier: opts.applyTier,
      ...(opts.policyKind ? { kind: opts.policyKind } : {}),
    });
    const tplPath = opts.prior?.spec?.projectTemplate?.path ?? opts.actorTemplatePath;
    const { revision, projectTemplate, contract } = await loadTemplateAndContract(
      opts.repository,
      opts.revision,
      tplPath,
      {
        allowAgent: opts.allowAgent,
        prior: opts.prior,
        fallbackBranch: opts.personalFallbackBranch,
        includeContract: opts.includeContract,
      },
    );
    const nativeProject = readStoredProjectTemplate(projectTemplate, {
      expectedPath: tplPath,
      ...(opts.allowAgent ? { errorCode: "invalid" as const } : {}),
    });
    const atespace = projectAtespaceName(opts.projectID);
    const template = renderSubstrateTemplate(
      atespace,
      selected,
      {
        version: 2,
        projectId: opts.projectID,
        controlUrl: selected.connectorURL,
        kabiroCA: substrateBootstrapCA(selected.kabiroCAFile),
        entryTokens: Object.fromEntries(
          nativeProject.containers.map(({ name }) => [
            name,
            runtimeProjectEntryToken(secret, opts.projectID, name),
          ]),
        ),
      },
      nativeProject,
    );
    const mutable = {
      branch: opts.branch,
      revision,
      state: "starting" as const,
      failure: null,
      declaredApps: contract?.apps.map((a) => declaredAppName(a.id, contract.primaryApp)) ?? [],
      actorName: freshActorName(opts.id),
      actorUid: null,
      spec: {
        connectorURL: selected.connectorURL,
        ...(selected.publicOrigin ? { publicOrigin: selected.publicOrigin } : {}),
        egressHosts: selected.egressHosts,
        ...(selected.openRegistryEgress !== undefined
          ? { openRegistryEgress: selected.openRegistryEgress }
          : {}),
        workerSelector: selected.workerSelector,
        ...(opts.specBranch ? { branch: opts.specBranch } : {}),
        environment: resolveEnvironmentSpec(
          opts.environments,
          opts.prior?.spec?.environment,
          opts.envScope,
        ),
        projectTemplate: { path: projectTemplate.path, content: projectTemplate.content },
        systemContract: (contract as Record<string, unknown> | null) ?? null,
      } satisfies WorkspaceSpec,
      readyAt: null,
      updatedAt: expression`now()`,
    };
    const row = await database.db.transaction(async (tx) => {
      await admitComputeIn(tx, opts.projectID);
      if (opts.beforeUpsert) await opts.beforeUpsert(tx);
      const [saved] = await tx
        .insert(workspace)
        .values({
          id: opts.id,
          projectId: opts.projectID,
          kind: opts.kind,
          ownerUserId: opts.ownerUserID,
          ticketId: opts.ticketID,
          atespace,
          createdBy: opts.userID,
          ...mutable,
        })
        .onConflictDoUpdate({ target: workspace.id, set: mutable })
        .returning(WORKSPACE_COLUMNS);
      await notifyRuntimeAttemptById(tx, opts.id);
      if (opts.afterUpsert) await opts.afterUpsert(tx);
      if (!saved) throw new CommandError("not-found", "Workspace not found");
      return saved;
    });
    return ensureRunningRow(db, row, template, true, Boolean(opts.currentStaging));
  }

  type WorkspaceProvisionInput = {
    projectID: string;
    workspaceID: string;
    userID: string;
    ticketID?: string | undefined;
    recordStart?: RecordStart | undefined;
    sourceOnly: boolean;
  };

  async function authorizeExisting(
    db: DbExecutor,
    existing: WorkspaceActorRow | null,
    input: WorkspaceProvisionInput,
  ) {
    const mismatch = input.ticketID
      ? existing?.kind !== "ticket" || existing.ticketID !== input.ticketID
      : existing?.kind !== "personal" || !existing.ownerUserID;
    if (existing && mismatch)
      throw new CommandError("conflict", "Retained Workspace is never converted or adopted");

    let startRecorded = false;
    await database.db.transaction(async (tx) => {
      if (!existing)
        return void (await (input.ticketID ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
          tx,
          input.userID,
          input.projectID,
        ));
      await authorizeWorkspaceStartIn(
        tx,
        existing,
        input.projectID,
        input.userID,
        input.sourceOnly,
      );
      if (input.recordStart) {
        await input.recordStart(tx, input.workspaceID);
        startRecorded = true;
      }
    });

    let crashedInSubstrate = false;
    if (
      !input.sourceOnly &&
      existing &&
      existing.actorUID !== null &&
      existing.state !== "stopped" &&
      existing.state !== "failed" &&
      !hub.connected(existing.id)
    ) {
      const observed = await observe(db, existing).catch(() => null);
      if (observed?.status.state === "ACTOR_STATE_CRASHED") {
        await recordCrash(db, existing, observed);
        crashedInSubstrate = true;
      }
    }
    const replaceableFailed =
      !input.sourceOnly &&
      (existing?.state === "failed" || crashedInSubstrate) &&
      existing?.actorUID !== null;
    if (existing && replaceableFailed) await stopIn(db, existing, { replacingFailed: true });
    const reusable =
      existing && existing.actorUID !== null && existing.state !== "stopped" && !replaceableFailed
        ? existing
        : null;
    return { reusable, startRecorded };
  }

  async function provisionWorkspace(
    db: DbExecutor,
    input: WorkspaceProvisionInput,
  ): Promise<RuntimeAttempt> {
    const existing = await selectWorkspace(db, input.workspaceID);
    const { reusable, startRecorded } = await authorizeExisting(db, existing, input);
    if (reusable) return ensureRunningRow(db, reusable);

    const [ticketRow, proj] = await Promise.all([
      input.ticketID
        ? loadApprovedTicket(db, input.ticketID, input.projectID)
        : Promise.resolve(undefined),
      loadProject(db, input.projectID),
    ]);
    if (input.ticketID && !ticketRow)
      throw new CommandError("conflict", "Approved Ticket branch is not ready");
    const branch = ticketRow?.branch ?? existing?.branch ?? proj.branch;
    const revision =
      ticketRow?.revision ??
      existing?.revision ??
      (await resolveRepositoryRevision(proj.repository, proj.branch));
    const { ticketID, recordStart } = input;
    return prepareAndProvision(db, {
      id: input.workspaceID,
      projectID: input.projectID,
      kind: ticketID ? "ticket" : "personal",
      ownerUserID: ticketID ? null : input.userID,
      ticketID: ticketID ?? null,
      userID: input.userID,
      repository: proj.repository,
      branch,
      revision,
      actorTemplatePath: proj.actorTemplatePath,
      environments: proj.environments,
      envScope: "development",
      applyTier: true,
      allowAgent: true,
      prior: existing,
      specBranch: branch,
      ...(ticketID ? {} : { personalFallbackBranch: branch }),
      includeContract: "from-config",
      beforeUpsert: ticketID ? (tx) => assertUntrashedTicketIn(tx, ticketID) : undefined,
      afterUpsert:
        recordStart && !startRecorded ? (tx) => recordStart(tx, input.workspaceID) : undefined,
    });
  }

  async function provisionStaging(
    projectID: string,
    userID: string,
    options?: { revision?: string | undefined; replacement?: boolean | undefined },
  ): Promise<RuntimeAttempt> {
    const initialProj = await database.db.transaction(async (tx) => {
      await projectAuthorityIn(tx, userID, projectID);
      return loadProject(tx, projectID);
    });
    const workspaceID = options?.replacement
      ? crypto.randomUUID()
      : (initialProj.stagingWorkspaceId ?? substrateStagingOwner(projectID));
    return lockOwner(workspaceID, async (db) => {
      if (!options?.replacement) {
        const cur = await selectWorkspace(db, workspaceID);
        if (cur && cur.state === "paused" && cur.actorUID !== null)
          return ensureRunningRow(db, cur, undefined, true, true);
        if (cur && (cur.state === "ready" || (cur.state === "starting" && cur.actorUID !== null)))
          return toRuntimeAttempt(cur, undefined, true);
      }
      return prepareAndProvision(db, {
        id: workspaceID,
        projectID,
        kind: "staging",
        ownerUserID: null,
        ticketID: null,
        userID,
        repository: initialProj.repository,
        branch: initialProj.branch,
        revision:
          options?.revision ??
          (await resolveRepositoryRevision(initialProj.repository, initialProj.branch)),
        actorTemplatePath: initialProj.actorTemplatePath,
        environments: initialProj.environments,
        envScope: "main-preview",
        applyTier: true,
        policyKind: "preview",
        allowAgent: false,
        includeContract: "explicit",
        currentStaging: !options?.replacement,
        afterUpsert: options?.replacement
          ? undefined
          : async (tx) => {
              await tx
                .update(project)
                .set({ stagingWorkspaceId: workspaceID, updatedAt: expression`now()` })
                .where(eq(project.id, projectID));
              await notifyInvalidation(tx, { projectId: projectID, scope: "lifecycle" });
            },
      });
    });
  }

  async function loadEphemeralScopeIn(
    tx: DbExecutor,
    kind: "verification" | "publication",
    ownerID: string,
    userID: string,
  ) {
    const [row] =
      kind === "verification"
        ? await tx
            .select({
              projectID: ticketTable.projectId,
              repository: project.repositoryUrl,
              actorTemplatePath: project.actorTemplatePath,
              environments: project.environments,
              revision: verification.commitSha,
              ticketID: verification.ticketId,
              active: expression<boolean>`${ticketTable.trashedAt} IS NULL AND ${verification.state} IN ('pending', 'runner-starting', 'running')`,
            })
            .from(verification)
            .innerJoin(ticketTable, eq(ticketTable.id, verification.ticketId))
            .innerJoin(project, eq(project.id, ticketTable.projectId))
            .where(eq(verification.id, ownerID))
        : await tx
            .select({
              projectID: projectRelease.projectId,
              repository: project.repositoryUrl,
              actorTemplatePath: project.actorTemplatePath,
              environments: project.environments,
              revision: projectRelease.commitSha,
              ticketID: expression<null>`NULL`,
              active: expression<boolean>`${projectRelease.state} = 'running' AND ${projectRelease.endedAt} IS NULL`,
            })
            .from(projectRelease)
            .innerJoin(project, eq(project.id, projectRelease.projectId))
            .where(eq(projectRelease.id, ownerID));
    if (!row) {
      if (kind === "publication") throw new CommandError("not-found", "Publication not found");
      return null;
    }
    await (kind === "publication" ? projectDevelopmentAuthorityIn : projectAuthorityIn)(
      tx,
      userID,
      row.projectID,
    );
    if (!row.active)
      throw new CommandError(
        "conflict",
        kind === "verification"
          ? "Verification is no longer active"
          : "Publication job is no longer active",
      );
    return row;
  }

  async function provisionEphemeral(
    kind: "verification" | "publication",
    ownerID: string,
    userID: string,
    beforeStart?: (projectID: string) => Promise<void>,
  ): Promise<RuntimeAttempt | null> {
    return lockOwner(ownerID, async (db) => {
      const scope = await database.db.transaction((tx) =>
        loadEphemeralScopeIn(tx, kind, ownerID, userID),
      );
      if (!scope) return null;
      await beforeStart?.(scope.projectID);
      const existing = await selectWorkspace(db, ownerID);
      if (existing?.actorUID && (existing.state === "starting" || existing.state === "ready"))
        return ensureRunningRow(db, existing);
      if (existing?.actorUID && existing.state === "failed")
        await stopIn(db, existing, { replacingFailed: true });
      return prepareAndProvision(db, {
        id: ownerID,
        projectID: scope.projectID,
        kind,
        ownerUserID: null,
        ticketID: scope.ticketID,
        userID,
        repository: scope.repository,
        branch: scope.revision,
        revision: scope.revision,
        actorTemplatePath: scope.actorTemplatePath,
        environments: scope.environments,
        envScope: kind === "verification" ? "development" : null,
        applyTier: kind !== "publication",
        allowAgent: false,
        includeContract: "none",
        afterUpsert: async (tx) => {
          if (kind === "verification") {
            await tx
              .update(verification)
              .set({ state: "runner-starting", updatedAt: expression`now()` })
              .where(and(eq(verification.id, ownerID), eq(verification.state, "pending")));
            if (scope.ticketID) await notifyChangeById(tx, scope.ticketID);
          } else {
            await notifyInvalidation(tx, [
              { projectId: scope.projectID, scope: "system" },
              { projectId: scope.projectID, scope: "releases" },
            ]);
          }
        },
      });
    });
  }

  return {
    get: (id: string): Promise<RuntimeAttempt | null> =>
      lockOwner(id, async (db) => {
        const row = await selectWorkspace(db, id);
        if (!row) return null;
        if (row.state === "stopped")
          return toRuntimeAttempt(row, { engine: "substrate" as const, state: "deleted" });
        const actor = row.actorUID
          ? await observe(db, row)
          : await editor.getActor(refOf(row)).then((v) => (v ? remember(db, row, v) : null));
        if (!actor)
          return toRuntimeAttempt(row, { engine: "substrate" as const, state: "pending" });
        await recordCrash(db, row, actor);
        const latest =
          actor.status.state === "ACTOR_STATE_CRASHED"
            ? ((await selectWorkspace(db, id)) ?? row)
            : row;
        return toRuntimeAttempt(latest, substrateActorView(actor));
      }),
    resume: (id: string): Promise<RuntimeAttempt> =>
      lockOwner(id, async (db) => {
        const row = await loadWorkspace(db, id);
        if (row.state === "stopped") throw new Error("Native Actor is stopped");
        const actor = await resumeActor(db, row, await observe(db, row), true);
        const latest =
          actor.status.state === "ACTOR_STATE_CRASHED"
            ? ((await selectWorkspace(db, id)) ?? row)
            : { ...row, state: row.state === "paused" ? ("starting" as const) : row.state };
        return toRuntimeAttempt(latest, substrateActorView(actor));
      }),
    suspend: (id: string): Promise<RuntimeAttempt> =>
      lockOwner(id, async (db) => suspendIn(db, await loadWorkspace(db, id))),
    suspendIf: (id: string, check: () => Promise<boolean>) =>
      lockOwner(id, async (db) => {
        if (!(await check())) return false;
        await suspendIn(db, await loadWorkspace(db, id));
        return true;
      }),
    stop: (id: string): Promise<RuntimeAttempt | null> =>
      lockOwner(id, async (db) => {
        const row = await selectWorkspace(db, id);
        if (!row) return null;
        return toRuntimeAttempt(await stopIn(db, row), {
          engine: "substrate" as const,
          state: "deleted",
        });
      }),
    ensureRunning: (
      id: string,
      template?: { metadata: { name: string } } & Record<string, unknown>,
    ) =>
      lockOwner(id, async (db) => {
        const row = await selectWorkspace(db, id);
        return row && row.state !== "stopped" ? ensureRunningRow(db, row, template) : null;
      }),
    async recoverAll() {
      const rows = await database.db
        .select(WORKSPACE_COLUMNS)
        .from(workspace)
        .where(
          or(
            inArray(workspace.state, ["starting", "ready", "paused"]),
            and(
              ne(workspace.kind, "staging"),
              eq(workspace.state, "failed"),
              isNull(workspace.readyAt),
              isNotNull(workspace.failure),
            ),
          ),
        )
        .orderBy(asc(workspace.createdAt), asc(workspace.id));
      await runBounded(rows, 8, async (row) => {
        try {
          await lockOwner(row.id, async (db) => {
            const fresh = await selectWorkspace(db, row.id);
            if (fresh) await recoverIn(db, fresh);
          });
        } catch (cause) {
          if (row.kind === "staging" || !(cause instanceof CommandError))
            reportFailure("Native runtime recovery skipped a workspace")(cause);
        }
      });
    },
    async startWorkspace(input: {
      projectID: string;
      userID: string;
      ticketID?: string | undefined;
      selectedWorkspaceID?: string | undefined;
      preAuthorized?: boolean | undefined;
      recordStart?: RecordStart | undefined;
      sourceOnly?: boolean | undefined;
    }): Promise<RuntimeAttempt> {
      let workspaceID: string;
      if (!input.selectedWorkspaceID) {
        workspaceID = (
          input.ticketID
            ? ticketWorkspaceIdentity(input.ticketID)
            : personalWorkspaceIdentity(input.projectID, input.userID)
        ).workspaceID;
      } else {
        if (input.ticketID)
          throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Ticket");
        if (!input.preAuthorized) {
          const sel = await database.db.transaction((tx) =>
            workspaceWriteAuthorityIn(tx, input.selectedWorkspaceID as string, input.userID),
          );
          if (sel.kind !== "personal" || sel.projectID !== input.projectID || !sel.ownerID)
            throw new CommandError("not-found", "Personal Workspace not found");
        }
        workspaceID = input.selectedWorkspaceID;
      }
      return lockOwner(workspaceID, (db) =>
        provisionWorkspace(db, {
          projectID: input.projectID,
          workspaceID,
          userID: input.userID,
          ticketID: input.ticketID,
          recordStart: input.recordStart,
          sourceOnly: Boolean(input.sourceOnly),
        }),
      );
    },
    startStaging: provisionStaging,
    startVerification: (
      id: string,
      userID: string,
      beforeStart?: (projectID: string) => Promise<void>,
    ) => provisionEphemeral("verification", id, userID, beforeStart),
    startPublication: (id: string, userID: string) => provisionEphemeral("publication", id, userID),
  };
}
