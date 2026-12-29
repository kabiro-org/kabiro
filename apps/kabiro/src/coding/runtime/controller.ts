import {
  and,
  asc,
  desc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
} from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import {
  authUser,
  project,
  projectMembership,
  projectRelease,
  ticket as ticketTable,
  verification,
  type WorkspaceKind,
  type WorkspaceSpec,
  workspace,
} from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { nativeLifecycleWindowMS, runtimeProjectEntryToken } from "#domain/runtime";
import {
  parseSystemContract,
  type SystemContract,
  SystemContractError,
} from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { createChangeAgentStop } from "../../agents/agent/api";
import {
  assertUntrashedTicketIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
  requireRuntimeIn,
} from "../../platform/access/authority";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import {
  createActorLifecycle,
  selectWorkspace,
  toRuntimeAttempt,
  WORKSPACE_COLUMNS,
  type WorkspaceActorRow,
} from "./actor-lifecycle";
import type { RuntimeAttempt } from "./contracts";
import { waitForRuntimeCondition } from "./demand";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import {
  applyProjectExecutionPolicy,
  cachedPersistentControl,
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
  substrateStagingOwner,
} from "./substrate-config";
import { SUBSTRATE_CONTROL_DEFAULTS, type SubstrateControl } from "./substrate-control";
import {
  declaredAppName,
  type ProjectConfigurationReader,
  parseSpecSystemContract,
  readStoredProjectTemplate,
  renderSubstrateTemplate,
  substrateBootstrapCA,
} from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
type RecordStart = (tx: DbExecutor, workspaceID: string) => Promise<void>;
type ProjectEnvironments = typeof project.$inferSelect.environments;

const PHASE_STATE: Record<string, "ready" | "failed"> = {
  ready: "ready",
  failed: "failed",
  stopped: "failed",
};
const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;
const freshActorName = (id: string) =>
  `ws-${id.slice(0, 8)}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;

const INVENTORY_COLUMNS = {
  id: workspace.id,
  projectId: workspace.projectId,
  changeId: workspace.ticketId,
  workspaceId: workspace.id,
  workspaceKind: expression<
    "personal" | "ticket" | null
  >`CASE WHEN ${workspace.kind} IN ('personal', 'ticket') THEN ${workspace.kind} ELSE NULL END`,
  ownerUserId: workspace.ownerUserId,
  revision: workspace.revision,
  runtimeKind: workspace.kind,
  currentStaging: expression<boolean>`COALESCE(${project.stagingWorkspaceId} = ${workspace.id}, false)`,
  state: workspace.state,
  failure: workspace.failure,
  createdAt: workspace.createdAt,
  updatedAt: workspace.updatedAt,
  readyAt: workspace.readyAt,
};

const normalizeAttempt = (row: Record<string, unknown>): RuntimeAttempt =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([, v]) => v != null)
      .map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
  ) as RuntimeAttempt;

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
    const [existing] = await database.db
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.id, workspaceID));
    if (existing) return;
    const meta = await database.db.transaction(async (tx) => {
      const approved = ticketID ? await loadApprovedTicket(tx, ticketID) : undefined;
      if (!personal && !approved)
        throw new CommandError("unavailable", "Approved Ticket source is not ready");
      const projectID = personal ? selection.projectID : approved?.projectID;
      if (!projectID) throw new CommandError("not-found", "Project not found");
      await projectDevelopmentAuthorityIn(tx, userID, projectID);
      return { projectID, approved, proj: await loadProject(tx, projectID) };
    });
    const rev =
      meta.approved?.revision ??
      (await resolveRepositoryRevision(meta.proj.repository, meta.proj.branch));
    await database.db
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
  });
}

function createProjectRepositoryReader(forge: ForgeClient) {
  async function readFile(repositoryURL: string, revision: string, path: string) {
    try {
      const repo = forgeRepositoryFromURL(
        repositoryURL,
        () => new SystemContractError("Project repository URL is invalid"),
      );
      return await forge.getOptionalFile(repo, path, revision);
    } catch (cause) {
      throw new SystemContractError(
        `Cannot read ${path} at ${revision.slice(0, 12)}: ${cause instanceof Error ? cause.message : "unknown error"}`,
      );
    }
  }
  const readContractOpt = async (url: string, rev: string) => {
    const content = await readFile(url, rev, ".kabiro/system.json");
    return content === null ? null : parseSystemContract(content);
  };
  return {
    async readWorkspaceConfiguration(repositoryURL: string, revision: string, path: string) {
      const [systemContract, content] = await Promise.all([
        readContractOpt(repositoryURL, revision),
        readFile(repositoryURL, revision, path),
      ]);
      return { systemContract, actorTemplate: content === null ? null : { path, content } };
    },
    async readContract(repositoryURL: string, revision: string) {
      const contract = await readContractOpt(repositoryURL, revision);
      if (!contract) throw new SystemContractError(".kabiro/system.json is required for Staging");
      return contract;
    },
  };
}

async function resolveVerificationJobHandle(
  database: Database,
  forge: ForgeClient,
  verificationID: string,
) {
  const [row] = await database.db
    .select({
      handle: verification.runnerJobHandle,
      runID: verification.actionRunId,
      commit: verification.commitSha,
      repository: project.repositoryUrl,
    })
    .from(verification)
    .innerJoin(ticketTable, eq(ticketTable.id, verification.ticketId))
    .innerJoin(project, eq(project.id, ticketTable.projectId))
    .where(eq(verification.id, verificationID));
  if (!row || row.handle || !row.runID) return;
  const handle = await forge.verificationJobHandle(
    forgeRepositoryFromURL(row.repository),
    row.runID,
  );
  const [saved] = await database.db
    .update(verification)
    .set({ runnerJobHandle: expression`COALESCE(${verification.runnerJobHandle}, ${handle})` })
    .where(
      and(
        eq(verification.id, verificationID),
        eq(verification.actionRunId, row.runID),
        eq(verification.commitSha, row.commit),
        inArray(verification.state, ["pending", "runner-starting", "running"]),
      ),
    )
    .returning({ handle: verification.runnerJobHandle });
  if (!saved || saved.handle !== handle)
    throw new Error("Verification job authority changed before execution");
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

async function authorizeExistingWorkspaceIn(
  tx: DbExecutor,
  ws: Pick<WorkspaceActorRow, "id" | "projectID" | "kind" | "ticketID">,
  projectID: string,
  userID: string,
  sourceOnly: boolean,
) {
  if (ws.projectID !== projectID)
    throw new CommandError("forbidden", "Current native Workspace grant required");
  if (ws.kind === "personal") return void (await workspaceWriteAuthorityIn(tx, ws.id, userID));
  if (ws.kind !== "ticket" || !ws.ticketID)
    throw new CommandError("forbidden", "Ticket Workspace identity missing");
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

async function waitForAppHealth(
  hub: RuntimeHub,
  workspaceID: string,
  process: string,
  path: string,
  signal?: AbortSignal,
) {
  const deadline = performance.now() + nativeLifecycleWindowMS;
  const checkHealth = async (): Promise<"done" | "stop" | "wait"> => {
    signal?.throwIfAborted();
    if (!hub.hasAppChannel(workspaceID, process) || !hub.connected(workspaceID))
      throw new CommandError("unavailable", "App readiness lost its Runtime Attempt");
    const stopped = hub
      .processes(workspaceID)
      .some((i) => i.name === process && (i.state === "failed" || i.state === "stopped"));
    if (stopped) throw new CommandError("unavailable", "Declared App stopped before readiness");
    const remaining = deadline - performance.now();
    if (remaining <= 0) return "stop";
    const timeout = AbortSignal.timeout(Math.min(2_000, Math.ceil(remaining)));
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await hub.request(
        workspaceID,
        process,
        new Request(`http://kabiro-runtime.internal${path}`, { signal: reqSignal }),
        path,
      );
      await res.body?.cancel();
      return res.status >= 200 && res.status < 400 ? "done" : "wait";
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof CommandError) throw cause;
      return "wait";
    }
  };
  const ready = await waitForRuntimeCondition({
    workspaceID,
    timeoutMS: nativeLifecycleWindowMS,
    signal,
    initialDelayMS: 25,
    maxDelayMS: 250,
    nextDelayMS: (d) => Math.min(250, d * 2),
    now: () => performance.now(),
    check: checkHealth,
  });
  if (!ready) throw new CommandError("unavailable", "Declared App did not become ready");
}

export function createRuntimeController(
  database: Database,
  hub: RuntimeHub,
  connectorSecret: string,
  options: {
    configuration?: SubstrateInstallationConfiguration;
    call?: SubstrateControl;
    provisionerCall?: SubstrateControl;
    stopCoding?: (changeID: string) => Promise<unknown>;
    forge?: ForgeClient;
    forgeConfig?: { apiURL: string; publicURL?: string; owner: string };
    readConfiguration?: ProjectConfigurationReader;
    readContract?: (repository: string, revision: string) => Promise<SystemContract>;
  } = {},
) {
  const selected = options.configuration ?? configuredSubstrateInstallation();
  if (!selected) throw new Error("Kabiro requires its Substrate installation configuration");
  const installation = options.configuration
    ? substrateInstallationConfiguration(selected)
    : selected;
  const repoReader = options.forge ? createProjectRepositoryReader(options.forge) : undefined;
  const readConfiguration = options.readConfiguration ?? repoReader?.readWorkspaceConfiguration;
  const readContract = options.readContract ?? repoReader?.readContract;
  const editor = options.call ?? cachedPersistentControl(installation.connection);
  const owner = options.provisionerCall ?? cachedPersistentControl(installation.provisioner);

  if (installation.router && (installation.router.caFile ?? installation.connection.caFile)) {
    hub.configureRouter({
      routerURL: installation.router.url ?? SUBSTRATE_CONTROL_DEFAULTS.routerURL,
      caFile: (installation.router.caFile ?? installation.connection.caFile) as string,
      credentialFile:
        installation.router.credentialFile ?? SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile,
    });
  }

  const actors = createActorLifecycle({
    database,
    hub,
    secret: connectorSecret,
    installation,
    editor,
    owner,
  });

  const canReusePriorSpec = (
    prior: WorkspaceActorRow | null | undefined,
    revision: string,
  ): prior is WorkspaceActorRow & {
    spec: WorkspaceSpec & { projectTemplate: { path: string; content: string } };
  } =>
    Boolean(
      prior?.actorUID !== null &&
        prior?.state !== "failed" &&
        prior?.state !== "stopped" &&
        prior?.revision === revision &&
        prior?.spec?.projectTemplate,
    );

  async function readFreshConfiguration(
    kind: WorkspaceKind,
    repository: string,
    branch: string,
    revision: string,
    tplPath: string,
  ) {
    if (!readConfiguration)
      throw new Error("Native execution requires the normal exact-revision Project reader");
    const cfg = await readConfiguration(repository, revision, tplPath);
    if (cfg.actorTemplate || kind !== "personal") return { revision, cfg };
    const latestRev = await resolveRepositoryRevision(repository, branch).catch(() => null);
    if (!latestRev || latestRev === revision) return { revision, cfg };
    const latestCfg = await readConfiguration(repository, latestRev, tplPath).catch(() => null);
    return latestCfg?.actorTemplate ? { revision: latestRev, cfg: latestCfg } : { revision, cfg };
  }

  async function resolveTemplateAndContract(p: {
    kind: WorkspaceKind;
    repository: string;
    branch: string;
    revision: string;
    tplPath: string;
    prior?: WorkspaceActorRow | null | undefined;
  }) {
    if (canReusePriorSpec(p.prior, p.revision))
      return {
        revision: p.prior.revision,
        projectTemplate: p.prior.spec.projectTemplate,
        contract: (p.prior.spec.systemContract as SystemContract | null) ?? null,
      };
    const { revision, cfg } = await readFreshConfiguration(
      p.kind,
      p.repository,
      p.branch,
      p.revision,
      p.tplPath,
    );
    const isDev = p.kind === "personal" || p.kind === "ticket";
    if (!cfg.actorTemplate)
      throw isDev
        ? new CommandError("invalid", `Saved ${p.tplPath} is required for Workspace Start`)
        : new Error(`Saved ${p.tplPath} is required for native execution`);
    const contract =
      p.kind === "staging"
        ? ((await readContract?.(p.repository, p.revision)) ?? null)
        : isDev
          ? cfg.systemContract
          : null;
    return { revision, projectTemplate: cfg.actorTemplate, contract };
  }

  async function provisionActor(
    db: DbExecutor,
    p: {
      id: string;
      projectID: string;
      kind: WorkspaceKind;
      ownerUserID?: string | null;
      ticketID?: string | null;
      userID: string;
      repository: string;
      branch: string;
      revision: string;
      actorTemplatePath: string;
      environments: ProjectEnvironments | undefined;
      prior?: WorkspaceActorRow | null | undefined;
      currentStaging?: boolean | undefined;
      beforeUpsert?: ((tx: DbExecutor) => Promise<void>) | undefined;
      afterUpsert?: ((tx: DbExecutor) => Promise<void>) | undefined;
    },
  ): Promise<RuntimeAttempt> {
    const isDev = p.kind === "personal" || p.kind === "ticket";
    const isStaging = p.kind === "staging";
    const envScope =
      isDev || p.kind === "verification" ? "development" : isStaging ? "main-preview" : null;
    const projectPolicy = await policyIn(db, p.projectID);
    const effectiveInstall = applyProjectExecutionPolicy(installation, projectPolicy.effective, {
      applyTier: p.kind !== "publication",
      ...(isStaging ? { kind: "preview" as const } : {}),
    });
    const tplPath = p.prior?.spec?.projectTemplate?.path ?? p.actorTemplatePath;
    const { revision, projectTemplate, contract } = await resolveTemplateAndContract({
      kind: p.kind,
      repository: p.repository,
      branch: p.branch,
      revision: p.revision,
      tplPath,
      prior: p.prior,
    });
    const nativeProject = readStoredProjectTemplate(projectTemplate, {
      expectedPath: tplPath,
      ...(isDev ? { errorCode: "invalid" as const } : {}),
    });
    const atespace = projectAtespaceName(p.projectID);
    const template = renderSubstrateTemplate(
      atespace,
      effectiveInstall,
      {
        version: 2,
        projectId: p.projectID,
        controlUrl: effectiveInstall.connectorURL,
        kabiroCA: substrateBootstrapCA(effectiveInstall.kabiroCAFile),
        entryTokens: Object.fromEntries(
          nativeProject.containers.map(({ name }) => [
            name,
            runtimeProjectEntryToken(connectorSecret, p.projectID, name),
          ]),
        ),
      },
      nativeProject,
    );
    const mutable = {
      branch: p.branch,
      revision,
      state: "starting" as const,
      failure: null,
      declaredApps: contract?.apps.map((a) => declaredAppName(a.id, contract.primaryApp)) ?? [],
      actorName: freshActorName(p.id),
      actorUid: null,
      spec: {
        connectorURL: effectiveInstall.connectorURL,
        ...(effectiveInstall.publicOrigin ? { publicOrigin: effectiveInstall.publicOrigin } : {}),
        egressHosts: effectiveInstall.egressHosts,
        ...(effectiveInstall.openRegistryEgress !== undefined
          ? { openRegistryEgress: effectiveInstall.openRegistryEgress }
          : {}),
        workerSelector: effectiveInstall.workerSelector,
        ...(isDev ? { branch: p.branch } : {}),
        environment: resolveEnvironmentSpec(p.environments, p.prior?.spec?.environment, envScope),
        projectTemplate: { path: projectTemplate.path, content: projectTemplate.content },
        systemContract: (contract as Record<string, unknown> | null) ?? null,
      } satisfies WorkspaceSpec,
      readyAt: null,
      updatedAt: expression`now()`,
    };
    const row = await database.db.transaction(async (tx) => {
      await admitComputeIn(tx, p.projectID);
      if (p.beforeUpsert) await p.beforeUpsert(tx);
      const [saved] = await tx
        .insert(workspace)
        .values({
          id: p.id,
          projectId: p.projectID,
          kind: p.kind,
          ownerUserId: p.ownerUserID ?? null,
          ticketId: p.ticketID ?? null,
          atespace,
          createdBy: p.userID,
          ...mutable,
        })
        .onConflictDoUpdate({ target: workspace.id, set: mutable })
        .returning(WORKSPACE_COLUMNS);
      await notifyRuntimeAttemptById(tx, p.id);
      if (p.afterUpsert) await p.afterUpsert(tx);
      if (!saved) throw new CommandError("not-found", "Workspace not found");
      return saved;
    });
    return actors.ensureRunningRow(db, row, template, true, Boolean(p.currentStaging));
  }

  async function checkReusableWorkspace(
    db: DbExecutor,
    existing: WorkspaceActorRow | null,
    input: {
      projectID: string;
      workspaceID: string;
      userID: string;
      ticketID?: string | undefined;
      recordStart?: RecordStart | undefined;
      sourceOnly: boolean;
    },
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
      await authorizeExistingWorkspaceIn(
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

    let crashed = false;
    if (
      !input.sourceOnly &&
      existing?.actorUID &&
      existing.state !== "stopped" &&
      existing.state !== "failed" &&
      !hub.connected(existing.id)
    ) {
      const observed = await actors.observe(db, existing).catch(() => null);
      if (observed?.status.state === "ACTOR_STATE_CRASHED") {
        await actors.recordCrash(db, existing, observed);
        crashed = true;
      }
    }
    const replace =
      !input.sourceOnly && Boolean(existing?.actorUID) && (existing?.state === "failed" || crashed);
    if (existing && replace) await actors.stopIn(db, existing, true);
    const reusable =
      existing && existing.actorUID !== null && existing.state !== "stopped" && !replace
        ? existing
        : null;
    return { reusable, startRecorded };
  }

  async function provisionDevelopmentRow(
    db: DbExecutor,
    existing: WorkspaceActorRow | null,
    startRecorded: boolean,
    input: {
      projectID: string;
      workspaceID: string;
      userID: string;
      ticketID?: string | undefined;
      recordStart?: RecordStart | undefined;
    },
  ) {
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
    return provisionActor(db, {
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
      prior: existing,
      beforeUpsert: ticketID ? (tx) => assertUntrashedTicketIn(tx, ticketID) : undefined,
      afterUpsert:
        recordStart && !startRecorded ? (tx) => recordStart(tx, input.workspaceID) : undefined,
    });
  }

  function startDevelopmentWorkspace(input: {
    projectID: string;
    workspaceID: string;
    userID: string;
    ticketID?: string | undefined;
    recordStart?: RecordStart | undefined;
    sourceOnly?: boolean | undefined;
  }): Promise<RuntimeAttempt> {
    const sourceOnly = Boolean(input.sourceOnly);
    return actors.lockOwner(input.workspaceID, async (db) => {
      const existing = await selectWorkspace(db, input.workspaceID);
      const { reusable, startRecorded } = await checkReusableWorkspace(db, existing, {
        ...input,
        sourceOnly,
      });
      if (reusable) return actors.ensureRunningRow(db, reusable);
      return provisionDevelopmentRow(db, existing, startRecorded, input);
    });
  }

  function provisionEphemeral(
    kind: "verification" | "publication",
    ownerID: string,
    userID: string,
    beforeStart?: () => Promise<void>,
  ): Promise<RuntimeAttempt | null> {
    return actors.lockOwner(ownerID, async (db) => {
      const scope = await database.db.transaction((tx) =>
        loadEphemeralScopeIn(tx, kind, ownerID, userID),
      );
      if (!scope) return null;
      await beforeStart?.();
      const existing = await selectWorkspace(db, ownerID);
      if (existing?.actorUID && (existing.state === "starting" || existing.state === "ready"))
        return actors.ensureRunningRow(db, existing);
      if (existing?.actorUID && existing.state === "failed")
        await actors.stopIn(db, existing, true);
      return provisionActor(db, {
        id: ownerID,
        projectID: scope.projectID,
        kind,
        ticketID: scope.ticketID,
        userID,
        repository: scope.repository,
        branch: scope.revision,
        revision: scope.revision,
        actorTemplatePath: scope.actorTemplatePath,
        environments: scope.environments,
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

  const start = async (
    projectID: string,
    userID: string,
    selectedWorkspaceID?: string,
    recordStart?: RecordStart,
  ) => {
    let workspaceID = selectedWorkspaceID;
    if (workspaceID) {
      const sel = await database.db.transaction((tx) =>
        workspaceWriteAuthorityIn(tx, workspaceID as string, userID),
      );
      if (sel.kind !== "personal" || sel.projectID !== projectID || !sel.ownerID)
        throw new CommandError("not-found", "Personal Workspace not found");
    } else workspaceID = personalWorkspaceIdentity(projectID, userID).workspaceID;
    return startDevelopmentWorkspace({ projectID, workspaceID, userID, recordStart });
  };

  async function requireReadyDevelopmentWorkspace(workspaceID: string) {
    const [ws] = await database.db
      .select({
        ready: expression<boolean>`${workspace.state} = 'ready'`,
        development: expression<boolean>`${workspace.kind} IN ('personal', 'ticket')`,
        spec: workspace.spec,
      })
      .from(workspace)
      .where(eq(workspace.id, workspaceID));
    if (!ws?.ready || !ws.development) throw new Error("Development Workspace is not ready");
    return ws;
  }

  async function readProcessOutput(workspaceID: string) {
    const [ws] = await database.db
      .select({ state: workspace.state })
      .from(workspace)
      .where(eq(workspace.id, workspaceID));
    if (!ws) throw new CommandError("not-found", "Runtime Attempt not found");
    if (!["starting", "ready"].includes(ws.state))
      return { processes: [{ name: "app", state: ws.state, output: "" }] };
    const processes = hub.processes(workspaceID);
    return {
      processes: processes.length
        ? processes
        : [{ name: "app", state: ws.state === "ready" ? "running" : "starting", output: "" }],
    };
  }

  return {
    async recover() {
      let observing = false;
      return () => {
        if (observing) return;
        observing = true;
        void (async () => {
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
              await actors.lockOwner(row.id, async (db) => {
                const fresh = await selectWorkspace(db, row.id);
                if (fresh) await actors.recoverRow(db, fresh);
              });
            } catch (cause) {
              if (row.kind === "staging" || !(cause instanceof CommandError))
                reportFailure("Native runtime recovery skipped a workspace")(cause);
            }
          });
        })().catch(reportFailure("Native runtime observation is unavailable"));
      };
    },
    start,
    async startPersisted(
      ticketID: string,
      userID: string,
      startOptions?: { sourceOnly?: boolean },
    ) {
      const [row] = await database.db
        .select({ projectID: ticketTable.projectId })
        .from(ticketTable)
        .where(eq(ticketTable.id, ticketID));
      if (!row) throw new CommandError("not-found", "Ticket not found");
      return startDevelopmentWorkspace({
        projectID: row.projectID,
        workspaceID: ticketWorkspaceIdentity(ticketID).workspaceID,
        userID,
        ticketID,
        sourceOnly: startOptions?.sourceOnly,
      });
    },
    async startTicket(userID: string, ticketID: string) {
      const [row] = await database.db
        .select({ projectID: ticketTable.projectId, workspaceID: workspace.id })
        .from(ticketTable)
        .leftJoin(
          workspace,
          and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")),
        )
        .where(eq(ticketTable.id, ticketID));
      if (!row) throw new CommandError("not-found", "Ticket not found");
      if (!row.workspaceID || activeRuns.byTicket(ticketID)) {
        await projectDevelopmentAuthorityIn(database.db, userID, row.projectID);
        throw new CommandError(
          "conflict",
          row.workspaceID
            ? "Coding agent is working on this Ticket. Stop Coding before editing."
            : "Prepare workspace source before starting compute",
        );
      }
      return startDevelopmentWorkspace({
        projectID: row.projectID,
        workspaceID: ticketWorkspaceIdentity(ticketID).workspaceID,
        userID,
        ticketID,
      });
    },
    async startWorkspace(userID: string, input: { workspaceID?: string; projectID?: string }) {
      if (input.workspaceID) {
        const access = await workspaceWriteAuthorityIn(database.db, input.workspaceID, userID);
        if (access.kind === "ticket" && access.changeID)
          return startDevelopmentWorkspace({
            projectID: access.projectID,
            workspaceID: ticketWorkspaceIdentity(access.changeID).workspaceID,
            userID,
            ticketID: access.changeID,
          });
        if (access.kind === "personal" && access.ownerID)
          return startDevelopmentWorkspace({
            projectID: access.projectID,
            workspaceID: input.workspaceID,
            userID,
          });
        throw new CommandError("not-found", "Personal Workspace not found");
      }
      const projectID = input.projectID ?? "";
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      return start(projectID, userID);
    },
    async ensureStaging(
      projectID: string,
      userID: string,
      stagingOpts?: { revision?: string | undefined; replacement?: boolean | undefined },
    ): Promise<RuntimeAttempt> {
      const initialProj = await database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        return loadProject(tx, projectID);
      });
      const workspaceID = stagingOpts?.replacement
        ? crypto.randomUUID()
        : (initialProj.stagingWorkspaceId ?? substrateStagingOwner(projectID));
      return actors.lockOwner(workspaceID, async (db) => {
        if (!stagingOpts?.replacement) {
          const cur = await selectWorkspace(db, workspaceID);
          if (cur && cur.state === "paused" && cur.actorUID !== null)
            return actors.ensureRunningRow(db, cur, undefined, true, true);
          if (cur && (cur.state === "ready" || (cur.state === "starting" && cur.actorUID !== null)))
            return toRuntimeAttempt(cur, undefined, true);
        }
        const proj = await loadProject(db, projectID);
        return provisionActor(db, {
          id: workspaceID,
          projectID,
          kind: "staging",
          userID,
          repository: proj.repository,
          branch: proj.branch,
          revision:
            stagingOpts?.revision ??
            (await resolveRepositoryRevision(proj.repository, proj.branch)),
          actorTemplatePath: proj.actorTemplatePath,
          environments: proj.environments,
          currentStaging: !stagingOpts?.replacement,
          afterUpsert: stagingOpts?.replacement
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
    },
    startVerification: (verificationID: string, userID: string) =>
      provisionEphemeral(
        "verification",
        verificationID,
        userID,
        options.forge
          ? () =>
              resolveVerificationJobHandle(database, options.forge as ForgeClient, verificationID)
          : undefined,
      ),
    startPublication: (publicationID: string, userID: string) =>
      provisionEphemeral("publication", publicationID, userID),
    resume: actors.resume,
    async resumeForApp(workspaceID: string, userID: string) {
      await requireRuntimeIn(database.db, userID, workspaceID, "app");
      return actors.resume(workspaceID);
    },
    async resumeForSource(workspaceID: string, userID: string) {
      await database.db.transaction(async (tx) => {
        const [row] = await tx
          .select({ id: workspace.id })
          .from(workspace)
          .leftJoin(
            ticketTable,
            and(eq(ticketTable.id, workspace.ticketId), isNull(ticketTable.trashedAt)),
          )
          .where(
            and(
              eq(workspace.id, workspaceID),
              isNotNull(workspace.readyAt),
              isNotNull(workspace.actorUid),
              inArray(workspace.state, ["paused", "starting", "ready"]),
              or(
                eq(workspace.kind, "personal"),
                and(eq(workspace.kind, "ticket"), isNotNull(ticketTable.id)),
              ),
            ),
          );
        if (!row)
          throw new CommandError("conflict", "Current retained Actor Source grant required");
        await workspaceAuthorityIn(tx, row.id, userID);
      });
      return actors.resume(workspaceID);
    },
    ensureRunning: (
      id: string,
      template?: { metadata: { name: string } } & Record<string, unknown>,
    ) =>
      actors.lockOwner(id, async (db) => {
        const row = await selectWorkspace(db, id);
        return row && row.state !== "stopped" ? actors.ensureRunningRow(db, row, template) : null;
      }),
    async pauseWorkspace(userID: string, workspaceID: string) {
      await workspaceWriteAuthorityIn(database.db, workspaceID, userID);
      return actors.pause(workspaceID);
    },
    pause: actors.pause,
    pauseIfIdle: (workspaceID: string, check: () => Promise<boolean>) =>
      actors.lockOwner(workspaceID, async (db) => {
        if (!(await check())) return false;
        await actors.suspendIn(db, await actors.loadWorkspace(db, workspaceID));
        return true;
      }),
    async stop(workspaceID: string) {
      const [ws] = await database.db
        .select({ ticketID: workspace.ticketId })
        .from(workspace)
        .where(eq(workspace.id, workspaceID));
      const codingTicketID =
        ws?.ticketID && activeRuns.byTicket(ws.ticketID) ? ws.ticketID : undefined;
      const codingStop = codingTicketID ? createChangeAgentStop(database, hub) : undefined;
      if (codingTicketID && codingStop) {
        if (options.stopCoding) await options.stopCoding(codingTicketID);
        else {
          await codingStop.persist(codingTicketID);
          await codingStop.confirm(codingTicketID);
        }
      }
      const stopped = await actors.lockOwner(workspaceID, async (db) => {
        const row = await selectWorkspace(db, workspaceID);
        return row
          ? toRuntimeAttempt(await actors.stopIn(db, row), {
              engine: "substrate",
              state: "deleted",
            })
          : null;
      });
      if (codingTicketID && codingStop) await codingStop.confirm(codingTicketID);
      return stopped;
    },
    get: actors.get,
    async list(projectID: string | undefined, userID: string): Promise<RuntimeAttempt[]> {
      return (
        await database.db
          .select(INVENTORY_COLUMNS)
          .from(workspace)
          .leftJoin(project, eq(project.id, workspace.projectId))
          .where(
            and(
              inArray(workspace.kind, ["personal", "ticket", "staging"]),
              projectID === undefined ? undefined : eq(workspace.projectId, projectID),
              or(
                expression`${workspace.kind} IS DISTINCT FROM 'personal'`,
                eq(workspace.ownerUserId, userID),
              ),
              or(
                exists(
                  database.db
                    .select({ one: expression`1` })
                    .from(authUser)
                    .where(and(eq(authUser.id, userID), isNotNull(authUser.administratorSince))),
                ),
                exists(
                  database.db
                    .select({ one: expression`1` })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, workspace.projectId),
                        eq(projectMembership.userId, userID),
                      ),
                    ),
                ),
              ),
              projectID === undefined
                ? undefined
                : or(
                    notInArray(workspace.state, ["stopped", "failed"]),
                    eq(project.stagingWorkspaceId, workspace.id),
                    inArray(workspace.kind, ["personal", "ticket"]),
                  ),
            ),
          )
          .orderBy(desc(workspace.createdAt))
      ).map(normalizeAttempt);
    },
    async processAction(
      workspaceID: string,
      process: string,
      action: "start" | "stop" | "restart",
      actionOptions?: { waitForReady?: boolean; signal?: AbortSignal },
    ) {
      const ws = await requireReadyDevelopmentWorkspace(workspaceID);
      if (!hub.hasAppChannel(workspaceID, process))
        throw new Error("Declared App process does not exist");
      let healthPath: string | undefined;
      if (actionOptions?.waitForReady && action !== "stop") {
        const contract = parseSpecSystemContract(ws.spec?.systemContract);
        healthPath = contract?.apps.find(
          (i) => declaredAppName(i.id, contract.primaryApp) === process,
        )?.healthPath;
        if (!healthPath) throw new Error("Declared App readiness is unavailable");
      }
      actionOptions?.signal?.throwIfAborted();
      await hub.parentOperation(
        workspaceID,
        { operationId: crypto.randomUUID(), action: `process-${action}`, process },
        20_000,
      );
      if (healthPath)
        await waitForAppHealth(hub, workspaceID, process, healthPath, actionOptions?.signal);
      return readProcessOutput(workspaceID);
    },
    async closeTerminal(workspaceID: string, terminalID: string) {
      await requireReadyDevelopmentWorkspace(workspaceID);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(terminalID)) throw new Error("Terminal session is invalid");
      await hub.parentOperation(
        workspaceID,
        { operationId: crypto.randomUUID(), action: "terminal-close", terminalId: terminalID },
        20_000,
      );
      return { closed: true };
    },
    async status(workspaceID: string, phase: string, error?: string) {
      const state = PHASE_STATE[phase];
      if (!state || (state === "ready" && !hub.ready(workspaceID))) return;
      const [changed] = await database.db
        .update(workspace)
        .set(
          state === "ready"
            ? {
                state: "ready",
                readyAt: expression`COALESCE(${workspace.readyAt}, now())`,
                failure: null,
                updatedAt: expression`now()`,
              }
            : {
                state: "failed",
                failure: error ?? `Connector ${phase}`,
                updatedAt: expression`now()`,
              },
        )
        .where(and(eq(workspace.id, workspaceID), inArray(workspace.state, ["starting", "ready"])))
        .returning({
          id: workspace.id,
          kind: workspace.kind,
          projectId: workspace.projectId,
          ticketId: workspace.ticketId,
        });
      if (!changed) return;
      if (changed.kind === "verification" && changed.ticketId)
        return void (await notifyChangeById(database.db, changed.ticketId));
      if (changed.kind === "publication")
        return void (await notifyInvalidation(database.db, [
          { projectId: changed.projectId, scope: "system" },
          { projectId: changed.projectId, scope: "releases" },
        ]));
      await notifyRuntimeAttemptById(database.db, workspaceID);
    },
  };
}
