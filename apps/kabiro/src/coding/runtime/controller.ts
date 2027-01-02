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
  workspaceCodingSession,
} from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import {
  compareSystemContractDrift,
  defaultSystemRuntime,
  parseSystemContract,
  SYSTEM_CONTRACT_PATH,
  type SystemContract,
  SystemContractError,
  type WorkspaceEnvironmentDrift,
} from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import {
  readDefaultBranchCompanionSlugs,
  verificationSystemContract,
} from "./companion-repositories";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import {
  assertUntrashedTicketIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
  requireRuntimeIn,
} from "../../platform/access/authority";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { syncProjectActors, untrackActiveActor } from "../../platform/usage/policy";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import {
  createActorLifecycle,
  type RequestActorLister,
  selectWorkspace,
  WORKSPACE_COLUMNS,
  WORKSPACE_SUMMARY_COLUMNS,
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
  projectAtespaceName,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
  substrateStagingOwner,
} from "./substrate-config";
import {
  PASSIVE_RPC_TIMEOUT_MS,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateControl,
} from "./substrate-control";
import {
  declaredAppName,
  type ProjectConfigurationReader,
  parseSpecSystemContract,
  renderSubstrateTemplate,
} from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
type ProjectEnvironments = typeof project.$inferSelect.environments;

const freshActorName = (id: string) =>
  `ws-${id.slice(0, 8)}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;

async function loadProject(db: DbExecutor, projectID: string) {
  const [proj] = await db
    .select({
      repository: project.repositoryUrl,
      branch: project.defaultBranch,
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
    const content = await readFile(url, rev, SYSTEM_CONTRACT_PATH);
    return content === null ? null : parseSystemContract(content);
  };
  return {
    readWorkspaceConfiguration: readContractOpt,
    async readContract(repositoryURL: string, revision: string) {
      const contract = await readContractOpt(repositoryURL, revision);
      if (!contract?.apps.length)
        throw new SystemContractError(
          `${SYSTEM_CONTRACT_PATH} with at least one app is required for Staging`,
        );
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
        isNull(verification.cancelledAt),
        isNull(verification.completedAt),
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
        isNull(ticketTable.mergeSha),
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
            environments: project.environments,
            revision: verification.commitSha,
            ticketID: verification.ticketId,
            active: expression<boolean>`${ticketTable.trashedAt} IS NULL AND ${verification.cancelledAt} IS NULL AND ${verification.completedAt} IS NULL AND ${ticketTable.headSha} = ${verification.commitSha}`,
          })
          .from(verification)
          .innerJoin(ticketTable, eq(ticketTable.id, verification.ticketId))
          .innerJoin(project, eq(project.id, ticketTable.projectId))
          .where(eq(verification.id, ownerID))
      : await tx
          .select({
            projectID: projectRelease.projectId,
            repository: project.repositoryUrl,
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
    onBeforeRebuildWorkspace?: (workspaceID: string) => Promise<unknown>;
    forge?: ForgeClient;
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
    spec: WorkspaceSpec & { systemContract: SystemContract };
  } =>
    Boolean(
      prior?.actorUID &&
        prior.revision === revision &&
        parseSpecSystemContract(prior.spec?.systemContract)?.runtime,
    );

  async function readFreshConfiguration(
    kind: WorkspaceKind,
    repository: string,
    branch: string,
    revision: string,
  ) {
    if (!readConfiguration)
      throw new Error("Native execution requires the normal exact-revision Project reader");
    const contract = await readConfiguration(repository, revision);
    if (contract?.runtime || kind !== "personal") return { revision, contract };
    const latestRev = await resolveRepositoryRevision(repository, branch).catch(() => null);
    if (!latestRev || latestRev === revision) return { revision, contract };
    const latestContract = await readConfiguration(repository, latestRev).catch(() => null);
    return latestContract?.runtime
      ? { revision: latestRev, contract: latestContract }
      : { revision, contract };
  }

  async function resolveTemplateAndContract(p: {
    kind: WorkspaceKind;
    repository: string;
    branch: string;
    revision: string;
    workloadImage: string;
    defaultBranch?: string;
    prior?: WorkspaceActorRow | null | undefined;
  }) {
    const shared = p.kind === "ticket" || p.kind === "verification";
    if (!shared && canReusePriorSpec(p.prior, p.revision))
      return {
        revision: p.prior.revision,
        contract: p.prior.spec.systemContract,
        approvedCompanionProjectSlugs: undefined,
      };
    const { revision, contract: rawContract } = await readFreshConfiguration(
      p.kind,
      p.repository,
      p.branch,
      p.revision,
    );
    let approvedCompanionProjectSlugs: string[] = [];
    if (shared && rawContract?.companionRepos?.length) {
      if (!p.defaultBranch || !readConfiguration)
        throw new CommandError(
          "forbidden",
          "Companion approval requires the primary Project default branch configuration",
        );
      approvedCompanionProjectSlugs = await readDefaultBranchCompanionSlugs(
        p.repository,
        p.defaultBranch,
        readConfiguration,
      );
    }
    if (
      shared &&
      rawContract?.companionRepos?.some(
        (repo) => !approvedCompanionProjectSlugs.includes(repo.projectSlug),
      )
    )
      throw new CommandError(
        "forbidden",
        "Companion project is not approved on the primary Project default branch",
      );
    let contract = rawContract;
    if (p.kind === "staging") contract = (await readContract?.(p.repository, p.revision)) ?? null;
    else if (p.kind === "verification")
      contract = verificationSystemContract(rawContract, approvedCompanionProjectSlugs);
    else if (p.kind === "publication") contract = null;
    const runtime =
      contract?.runtime ?? rawContract?.runtime ?? defaultSystemRuntime(p.workloadImage);
    return {
      revision,
      contract: { version: 1 as const, apps: [], ...contract, runtime },
      ...(shared ? { approvedCompanionProjectSlugs } : {}),
    };
  }

  const deletingProjects = new Set<string>();
  const projectProvisions = new Map<string, Set<Promise<unknown>>>();
  const trackProjectProvision = <T>(projectID: string, op: () => Promise<T>): Promise<T> => {
    if (deletingProjects.has(projectID))
      return Promise.reject(new CommandError("conflict", "Project is being deleted."));
    const p = op();
    const set = projectProvisions.get(projectID) ?? new Set();
    set.add(p);
    projectProvisions.set(projectID, set);
    const cleanup = () => {
      set.delete(p);
      if (set.size === 0) projectProvisions.delete(projectID);
    };
    p.then(cleanup, cleanup);
    return p;
  };

  function provisionActor(
    db: DbExecutor,
    p: Parameters<typeof provisionActorTracked>[1],
  ): Promise<RuntimeAttempt> {
    return trackProjectProvision(p.projectID, () => provisionActorTracked(db, p));
  }

  async function provisionActorTracked(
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
    const shared = p.kind === "ticket" || p.kind === "verification";
    const primary = shared ? await loadProject(db, p.projectID) : null;
    const { revision, contract, approvedCompanionProjectSlugs } = await resolveTemplateAndContract({
      kind: p.kind,
      repository: p.repository,
      branch: p.branch,
      revision: p.revision,
      workloadImage: effectiveInstall.workloadImage,
      prior: p.prior,
      ...(primary ? { defaultBranch: primary.branch } : {}),
    });
    if (shared && contract.companionRepos?.length)
      await projectDevelopmentAuthorityIn(db, p.userID, p.projectID);
    const nativeProject = contract.runtime;
    if (!nativeProject) throw new CommandError("invalid", "Native Project runtime is missing");
    const atespace = projectAtespaceName(p.projectID);
    const template = renderSubstrateTemplate(atespace, effectiveInstall, nativeProject);
    const mutable = {
      ...(shared ? { ownerUserId: p.userID } : {}),
      branch: p.branch,
      revision,
      actorName: freshActorName(p.id),
      actorUid: null,
      spec: {
        environment: resolveEnvironmentSpec(p.environments, p.prior?.spec?.environment, envScope),
        systemContract: contract,
        ...(approvedCompanionProjectSlugs ? { approvedCompanionProjectSlugs } : {}),
      } satisfies WorkspaceSpec,
      updatedAt: expression`now()`,
    };
    const row = await database.db.transaction(async (tx) => {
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
    return actors.ensureRunningRow(db, row, template, Boolean(p.currentStaging), effectiveInstall);
  }

  async function checkReusableWorkspace(
    existing: WorkspaceActorRow | null,
    input: {
      projectID: string;
      workspaceID: string;
      userID: string;
      ticketID?: string | undefined;
      sourceOnly: boolean;
    },
  ) {
    const mismatch = input.ticketID
      ? existing?.kind !== "ticket" || existing.ticketID !== input.ticketID
      : existing?.kind !== "personal" || !existing.ownerUserID;
    if (existing && mismatch)
      throw new CommandError("conflict", "Retained Workspace is never converted or adopted");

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
    });

    let observedActor: Awaited<ReturnType<typeof actors.readActor>> | undefined;
    let crashed = false;
    if (!input.sourceOnly && existing?.actorUID && !hub.connected(existing.id)) {
      observedActor = await actors.readActor(existing);
      if (observedActor?.status.state === "ACTOR_STATE_CRASHED") {
        crashed = true;
      }
    }
    if (!input.sourceOnly && crashed)
      throw new CommandError(
        "unavailable",
        "The original native Actor crashed. Its workspace files remain preserved.",
      );
    return existing && existing.actorUID !== null ? { row: existing, observedActor } : null;
  }

  async function provisionDevelopmentRow(
    db: DbExecutor,
    existing: WorkspaceActorRow | null,
    input: {
      projectID: string;
      workspaceID: string;
      userID: string;
      ticketID?: string | undefined;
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
    const { ticketID } = input;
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
      environments: proj.environments,
      prior: existing,
      beforeUpsert: ticketID ? (tx) => assertUntrashedTicketIn(tx, ticketID) : undefined,
    });
  }

  function startDevelopmentWorkspace(input: {
    projectID: string;
    workspaceID: string;
    userID: string;
    ticketID?: string | undefined;
    sourceOnly?: boolean | undefined;
  }): Promise<RuntimeAttempt> {
    const sourceOnly = Boolean(input.sourceOnly);
    return actors.lockOwner(input.workspaceID, async (db) => {
      const existing = await selectWorkspace(db, input.workspaceID);
      const reusable = await checkReusableWorkspace(existing, { ...input, sourceOnly });
      if (reusable)
        return actors.ensureRunningRow(
          db,
          reusable.row,
          undefined,
          undefined,
          undefined,
          reusable.observedActor,
        );
      return provisionDevelopmentRow(db, existing, input);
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
      if (existing?.actorUID) return actors.ensureRunningRow(db, existing);
      return provisionActor(db, {
        id: ownerID,
        projectID: scope.projectID,
        kind,
        ticketID: scope.ticketID,
        userID,
        repository: scope.repository,
        branch: scope.revision,
        revision: scope.revision,
        environments: scope.environments,
        afterUpsert: async (tx) => {
          if (kind === "verification") {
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

  const start = async (projectID: string, userID: string, selectedWorkspaceID?: string) => {
    let workspaceID = selectedWorkspaceID;
    if (workspaceID) {
      const sel = await database.db.transaction((tx) =>
        workspaceWriteAuthorityIn(tx, workspaceID as string, userID),
      );
      if (sel.kind !== "personal" || sel.projectID !== projectID || !sel.ownerID)
        throw new CommandError("not-found", "Personal Workspace not found");
    } else workspaceID = personalWorkspaceIdentity(projectID, userID).workspaceID;
    return startDevelopmentWorkspace({ projectID, workspaceID, userID });
  };

  async function requireReadyDevelopmentWorkspace(workspaceID: string) {
    const [ws] = await database.db
      .select({
        id: workspace.id,
        development: expression<boolean>`${workspace.kind} IN ('personal', 'ticket')`,
        spec: workspace.spec,
      })
      .from(workspace)
      .where(eq(workspace.id, workspaceID));
    if (!ws?.development || !hub.connected(ws.id))
      throw new Error("Development Workspace connector is not connected");
    return ws;
  }

  async function readProcessOutput(workspaceID: string) {
    const [ws] = await database.db
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.id, workspaceID));
    if (!ws) throw new CommandError("not-found", "Runtime Attempt not found");
    const processes = hub.processes(workspaceID);
    return {
      processes: processes.length ? processes : [],
    };
  }

  const DRIFT_CACHE_TTL_MS = 15_000;
  const driftCache = new Map<string, { expiresAt: number; contract: SystemContract | null }>();
  const clearDriftCacheForProject = (projectID: string) => {
    const prefix = `${projectID}:`;
    for (const key of driftCache.keys()) if (key.startsWith(prefix)) driftCache.delete(key);
  };

  async function readLatestBranchContract(
    projectID: string,
    repository: string,
    ref: string,
  ): Promise<SystemContract | null> {
    if (!readConfiguration) return null;
    const key = `${projectID}:${ref}`;
    const now = Date.now();
    const cached = driftCache.get(key);
    if (cached && cached.expiresAt > now) return cached.contract;
    const contract = await readConfiguration(repository, ref).catch(() => null);
    if (driftCache.size >= 200) {
      const oldest = driftCache.keys().next().value;
      if (oldest) driftCache.delete(oldest);
    }
    driftCache.set(key, { expiresAt: now + DRIFT_CACHE_TTL_MS, contract });
    return contract;
  }

  async function detectEnvironmentDrift(
    workspaceID: string,
  ): Promise<WorkspaceEnvironmentDrift | null> {
    const [row] = await database.db
      .select({
        kind: workspace.kind,
        projectID: workspace.projectId,
        spec: workspace.spec,
        repositoryURL: project.repositoryUrl,
        defaultBranch: project.defaultBranch,
        environments: project.environments,
        ticketBranch: ticketTable.branchName,
        ticketHeadSha: ticketTable.headSha,
      })
      .from(workspace)
      .innerJoin(project, eq(project.id, workspace.projectId))
      .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
      .where(eq(workspace.id, workspaceID))
      .limit(1);
    if (!row || (row.kind !== "personal" && row.kind !== "ticket")) return null;
    const targetBranch =
      row.kind === "ticket" ? (row.ticketBranch ?? row.defaultBranch) : row.defaultBranch;
    const targetRef =
      row.kind === "ticket" ? (row.ticketHeadSha ?? targetBranch) : row.defaultBranch;
    const latest = readConfiguration
      ? await readLatestBranchContract(row.projectID, row.repositoryURL, targetRef)
      : null;
    const current = parseSpecSystemContract(row.spec?.systemContract);
    const desiredEnvVersion = row.environments?.development?.version ?? 0;
    const activeEnvVersion = row.spec?.environment?.version ?? 0;
    const environmentChanged = desiredEnvVersion !== activeEnvVersion;
    return compareSystemContractDrift(current, latest, targetBranch, environmentChanged);
  }

  async function assertNoActiveCodingForRebuildIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.kind === "ticket" && row.ticketID) {
      const [tk] = await db
        .select({ admission: ticketTable.codingAdmission })
        .from(ticketTable)
        .where(eq(ticketTable.id, row.ticketID))
        .limit(1);
      if (tk?.admission || activeRuns.byTicket(row.ticketID))
        throw new CommandError(
          "conflict",
          "Wait for the active Coding Agent turn to finish before rebuilding the Workspace.",
        );
      return;
    }
    if (row.kind === "personal") {
      const [activeSess] = await db
        .select({ id: workspaceCodingSession.id })
        .from(workspaceCodingSession)
        .where(
          and(
            eq(workspaceCodingSession.workspaceId, row.id),
            isNotNull(workspaceCodingSession.admission),
          ),
        )
        .limit(1);
      if (activeSess)
        throw new CommandError(
          "conflict",
          "Wait for the active Coding Agent turn to finish before rebuilding the Workspace.",
        );
    }
  }

  async function rebuildWorkspace(
    userID: string,
    workspaceID: string,
    rebuildOpts?: {
      force?: boolean | undefined;
      checkGitClean?: () => Promise<{ dirtyFiles: number; unpushedCommits: number }>;
    },
  ): Promise<RuntimeAttempt> {
    const auth = await workspaceWriteAuthorityIn(database.db, workspaceID, userID);
    if (auth.kind !== "personal" && auth.kind !== "ticket")
      throw new CommandError("conflict", "Only development Workspaces can be rebuilt.");
    const pre = await selectWorkspace(database.db, workspaceID);
    if (!pre || (pre.kind !== "personal" && pre.kind !== "ticket"))
      throw new CommandError("not-found", "Workspace not found.");
    await assertNoActiveCodingForRebuildIn(database.db, pre);
    const assertCleanOrForced = async (actorUID: string | null) => {
      if (rebuildOpts?.force || !actorUID) return;
      if (!rebuildOpts?.checkGitClean || !hub.connected(workspaceID)) {
        throw new CommandError(
          "conflict",
          "Reopen the Workspace so Kabiro can verify there are no uncommitted or unpushed changes, or confirm a forced rebuild.",
        );
      }
      const git = await rebuildOpts.checkGitClean();
      if (git.dirtyFiles > 0 || git.unpushedCommits > 0) {
        const parts = [
          ...(git.dirtyFiles > 0 ? [`${git.dirtyFiles} uncommitted file(s)`] : []),
          ...(git.unpushedCommits > 0 ? [`${git.unpushedCommits} unpushed commit(s)`] : []),
        ];
        throw new CommandError(
          "conflict",
          `Workspace has ${parts.join(" and ")}. Commit and push first, or confirm a forced rebuild.`,
        );
      }
    };
    await assertCleanOrForced(pre.actorUID);
    return actors.lockOwner(workspaceID, async (db) => {
      const existing = await selectWorkspace(db, workspaceID);
      if (!existing || (existing.kind !== "personal" && existing.kind !== "ticket"))
        throw new CommandError("not-found", "Workspace not found.");
      await assertNoActiveCodingForRebuildIn(db, existing);
      await assertCleanOrForced(existing.actorUID);
      if (existing.actorUID) {
        if (options.onBeforeRebuildWorkspace) {
          await options.onBeforeRebuildWorkspace(existing.id).catch(() => {});
        }
        await actors.destroyForRebuildIn(db, existing);
      }
      clearDriftCacheForProject(existing.projectID);
      return provisionDevelopmentRow(db, null, {
        projectID: existing.projectID,
        workspaceID: existing.id,
        userID,
        ...(existing.ticketID ? { ticketID: existing.ticketID } : {}),
      });
    });
  }

  async function destroyProjectWorkspaces(
    projectID: string,
    afterDestroy?: () => Promise<void>,
  ): Promise<void> {
    if (deletingProjects.has(projectID))
      throw new CommandError("conflict", "Project deletion is already in progress.");
    deletingProjects.add(projectID);
    try {
      // Drain any in-flight Actor provisioning for this project before sweeping rows.
      while (projectProvisions.get(projectID)?.size) {
        await Promise.allSettled([...(projectProvisions.get(projectID) ?? [])]);
      }
      const rows = await database.db
        .select(WORKSPACE_COLUMNS)
        .from(workspace)
        .where(eq(workspace.projectId, projectID));
      await runBounded(rows, 4, async (row) => {
        await actors.lockOwner(row.id, async (db) => {
          const cur = await selectWorkspace(db, row.id);
          if (cur?.actorUID) await actors.destroyAnyIn(db, cur);
        });
      });
      clearDriftCacheForProject(projectID);
      if (afterDestroy) await afterDestroy();
    } finally {
      deletingProjects.delete(projectID);
    }
  }

  async function refreshActiveStaging(projectID: string, userID: string): Promise<void> {
    const [row] = await database.db
      .select({ stagingID: project.stagingWorkspaceId, actorUID: workspace.actorUid })
      .from(project)
      .leftJoin(workspace, eq(workspace.id, project.stagingWorkspaceId))
      .where(eq(project.id, projectID))
      .limit(1);
    if (!row?.stagingID || !row.actorUID) return;
    await api.ensureStaging(projectID, userID);
  }

  const isTerminalTicketState = (
    row: { trashedAt: Date | null; state: string | null } | undefined,
  ) =>
    Boolean(row && (row.trashedAt !== null || row.state === "done" || row.state === "cancelled"));

  async function retireTicketWorkspace(
    workspaceID: string,
    expected?: { readonly actorUID: string; readonly actorName: string },
  ) {
    const [ws] = await database.db
      .select({
        kind: workspace.kind,
        ticketID: workspace.ticketId,
        actorUID: workspace.actorUid,
        actorName: workspace.actorName,
        admission: ticketTable.codingAdmission,
        trashedAt: ticketTable.trashedAt,
        state: ticketTable.state,
      })
      .from(workspace)
      .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
      .where(eq(workspace.id, workspaceID));
    if (ws?.kind !== "ticket" || !isTerminalTicketState(ws)) return;
    if (expected && (ws.actorUID !== expected.actorUID || ws.actorName !== expected.actorName))
      return;
    if (ws.ticketID && (ws.admission || activeRuns.byTicket(ws.ticketID))) {
      if (!options.stopCoding)
        throw new CommandError("unavailable", "Coding stop is not configured");
      await options.stopCoding(ws.ticketID);
    }
    await actors.lockOwner(workspaceID, async (db) => {
      const [current] = await db
        .select({
          ...WORKSPACE_COLUMNS,
          trashedAt: ticketTable.trashedAt,
          state: ticketTable.state,
        })
        .from(workspace)
        .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
        .where(eq(workspace.id, workspaceID));
      if (current?.kind !== "ticket" || !isTerminalTicketState(current)) return;
      if (
        expected &&
        (current.actorUID !== expected.actorUID || current.actorName !== expected.actorName)
      )
        return;
      await actors.retireIn(db, current);
    });
  }

  const api = {
    async recover() {
      // Seed every project once before accepting admissions, including Actors
      // without Workspace rows (work-image builds and native Browsers).
      const projects = await database.db.select({ id: project.id }).from(project);
      const orphanedWorkImages: Array<{ atespace: string; name: string }> = [];
      await runBounded(projects, 8, async ({ id }) => {
        const atespace = projectAtespaceName(id);
        const listed = await editor
          .listActors(atespace, { timeoutMs: PASSIVE_RPC_TIMEOUT_MS })
          .catch((cause) => {
            if (cause instanceof Error && "code" in cause && cause.code === "NotFound") return [];
            throw cause;
          });
        const activeNames = listed
          .filter((actor) =>
            [
              "ACTOR_STATE_CREATING",
              "ACTOR_STATE_STARTING",
              "ACTOR_STATE_RUNNING",
              "ACTOR_STATE_RESUMING",
              "ACTOR_STATE_SUSPENDING",
            ].includes(actor.status.state),
          )
          .map((actor) => actor.metadata.name);
        syncProjectActors(id, atespace, activeNames);
        for (const actor of listed) {
          if (/^work-image-[a-f0-9]{24}$/.test(actor.metadata.name))
            orphanedWorkImages.push({ atespace, name: actor.metadata.name });
        }
      });
      return () => {
        void (async () => {
          await runBounded(orphanedWorkImages, 4, async (ref) => {
            try {
              if (await editor.deleteActor(ref, { throwOnError: true }))
                untrackActiveActor(ref.atespace, ref.name);
              await editor.deleteActorTemplate(ref).catch(() => {});
            } catch (cause) {
              reportFailure("Native runtime recovery skipped an orphaned work-image build")(cause);
            }
          });
          const rows = await database.db
            .select({
              ...WORKSPACE_COLUMNS,
              retireTicket: expression<boolean>`COALESCE(${workspace.kind} = 'ticket' AND (${ticketTable.trashedAt} IS NOT NULL OR ${ticketTable.state} IN ('done', 'cancelled')), false)`,
            })
            .from(workspace)
            .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
            .where(isNotNull(workspace.actorUid))
            .orderBy(asc(workspace.createdAt), asc(workspace.id));
          await runBounded(rows, 8, async (row) => {
            try {
              if (row.retireTicket && row.actorUID)
                return void (await retireTicketWorkspace(row.id, {
                  actorUID: row.actorUID,
                  actorName: row.actorName,
                }));
              const actor = await actors.readActor(row);
              if (actor?.status.state === "ACTOR_STATE_RUNNING") actors.attach(row, actor);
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
      stagingOpts?: { revision?: string | undefined },
    ): Promise<RuntimeAttempt> {
      const initialProj = await database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        return loadProject(tx, projectID);
      });
      const workspaceID = initialProj.stagingWorkspaceId ?? substrateStagingOwner(projectID);
      return actors.lockOwner(workspaceID, async (db) => {
        const cur = await selectWorkspace(db, workspaceID);
        if (cur?.actorUID) {
          const desiredEnvVersion = initialProj.environments?.["main-preview"]?.version ?? 0;
          const activeEnvVersion = cur.spec?.environment?.version ?? 0;
          const envMatches = desiredEnvVersion === activeEnvVersion;
          const actor =
            envMatches &&
            (stagingOpts?.revision === undefined || stagingOpts.revision === cur.revision)
              ? await actors.readActor(cur)
              : null;
          if (
            actor &&
            ![
              "ACTOR_STATE_CRASHED",
              "ACTOR_STATE_FAILED",
              "ACTOR_STATE_STOPPED",
              "ACTOR_STATE_SUCCEEDED",
            ].includes(actor.status.state)
          )
            return actors.ensureRunningRow(db, cur, undefined, true, undefined, actor);
          await actors.stopIn(db, cur);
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
          environments: proj.environments,
          currentStaging: true,
          afterUpsert: async (tx) => {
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
              isNotNull(workspace.actorUid),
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
        return row ? actors.ensureRunningRow(db, row, template) : null;
      }),
    async pauseWorkspace(userID: string, workspaceID: string) {
      await workspaceWriteAuthorityIn(database.db, workspaceID, userID);
      return actors.pause(workspaceID);
    },
    pause: actors.pause,
    detectEnvironmentDrift,
    rebuildWorkspace,
    destroyProjectWorkspaces,
    refreshActiveStaging,
    retireTicketWorkspace,
    retireTicketWorkspaceByTicket: (ticketID: string) =>
      retireTicketWorkspace(ticketWorkspaceIdentity(ticketID).workspaceID),
    pauseIfIdle: (workspaceID: string, check: () => Promise<boolean>) =>
      actors.lockOwner(workspaceID, async (db) => {
        if (!(await check())) return false;
        await actors.suspendIn(db, await actors.loadWorkspace(db, workspaceID));
        return true;
      }),
    async stop(workspaceID: string) {
      const [ws] = await database.db
        .select({
          kind: workspace.kind,
          ticketID: workspace.ticketId,
          admission: ticketTable.codingAdmission,
        })
        .from(workspace)
        .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
        .where(eq(workspace.id, workspaceID));
      const codingTicketID =
        ws?.kind === "ticket" && ws.ticketID && (ws.admission || activeRuns.byTicket(ws.ticketID))
          ? ws.ticketID
          : undefined;
      if (codingTicketID) {
        if (!options.stopCoding)
          throw new CommandError("unavailable", "Coding stop is not configured");
        await options.stopCoding(codingTicketID);
      }
      const stopped = await actors.lockOwner(workspaceID, async (db) => {
        const row = await selectWorkspace(db, workspaceID);
        if (!row) return null;
        await actors.stopIn(db, row);
        return actors.get(row.id);
      });
      return stopped;
    },
    get: actors.get,
    observe: actors.observe,
    async list(
      projectID: string | undefined,
      userID: string,
      actorControl?: RequestActorLister,
      options?: { trustedProjectAccess?: boolean },
    ): Promise<RuntimeAttempt[]> {
      const rows = await database.db
        .select({
          ...WORKSPACE_SUMMARY_COLUMNS,
          currentStaging: expression<boolean>`COALESCE(${project.stagingWorkspaceId} = ${workspace.id}, false)`,
        })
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
            options?.trustedProjectAccess && projectID !== undefined
              ? undefined
              : or(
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
          ),
        )
        .orderBy(desc(workspace.createdAt))
        .limit(200);
      const observed = await actors.getMany(rows, actorControl);
      return rows.flatMap((row) => {
        const attempt = observed.get(row.id);
        return attempt ? [{ ...attempt, currentStaging: row.currentStaging }] : [];
      });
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
    async status(workspaceID: string) {
      const [changed] = await database.db
        .select({
          id: workspace.id,
          kind: workspace.kind,
          projectId: workspace.projectId,
          ticketId: workspace.ticketId,
        })
        .from(workspace)
        .where(eq(workspace.id, workspaceID));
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
  return api;
}
