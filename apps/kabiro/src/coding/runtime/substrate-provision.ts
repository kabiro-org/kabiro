import { and, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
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
import { runtimeProjectEntryToken } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import { activeRuns } from "../../agents/active-runs";
import {
  assertUntrashedTicketIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import { resolveRepositoryRevision } from "./git-http";
import type { createSubstrateLifecycle, WorkspaceActorRow } from "./substrate";
import {
  applyProjectExecutionPolicy,
  freshActorName,
  projectAtespaceName,
  readProjectEnvironmentIn,
  type SubstrateInstallationConfiguration,
  substrateStagingOwner,
} from "./substrate-config";
import {
  declaredAppName,
  type ProjectConfigurationReader,
  parseVerifiedProjectTemplate,
  renderSubstrateTemplate,
  substrateBootstrapCA,
} from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type Lifecycle = ReturnType<typeof createSubstrateLifecycle>;
type RecordStart = (tx: DbExecutor, workspaceID: string) => Promise<void>;

async function loadProject(db: DbExecutor, projectID: string) {
  const [proj] = await db
    .select({
      repository: project.repositoryUrl,
      branch: project.defaultBranch,
      actorTemplatePath: project.actorTemplatePath,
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
      if (meta.approved?.revision) {
        await insert(tx, meta, meta.approved.revision);
        return null;
      }
      return meta;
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

export function createSubstrateProvisioner(deps: {
  database: Database;
  secret: string;
  installation: SubstrateInstallationConfiguration;
  lifecycle: Lifecycle;
  readConfiguration?: ProjectConfigurationReader | undefined;
  readContract?: ((repository: string, revision: string) => Promise<SystemContract>) | undefined;
}) {
  const { database, secret, installation, lifecycle, readConfiguration, readContract } = deps;

  async function readConfigWithFallback(
    reader: ProjectConfigurationReader,
    repository: string,
    revision: string,
    tplPath: string,
    fallbackBranch?: string,
  ) {
    let rev = revision;
    let cfg = await reader(repository, rev, tplPath);
    if (!cfg.actorTemplate && fallbackBranch) {
      const latestRev = await resolveRepositoryRevision(repository, fallbackBranch).catch(
        () => null,
      );
      if (latestRev && latestRev !== rev) {
        const latestCfg = await reader(repository, latestRev, tplPath).catch(() => null);
        if (latestCfg?.actorTemplate) [rev, cfg] = [latestRev, latestCfg];
      }
    }
    return { rev, cfg };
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
    if (opts.prior?.actorUID !== null && opts.prior?.spec?.projectTemplate)
      return {
        revision: opts.prior.revision,
        projectTemplate: opts.prior.spec.projectTemplate,
        contract: (opts.prior.spec.systemContract as SystemContract | null) ?? null,
      };
    if (!readConfiguration)
      throw new Error("Native execution requires the normal exact-revision Project reader");
    const [{ rev, cfg }, explicitContract] = await Promise.all([
      readConfigWithFallback(readConfiguration, repository, revision, tplPath, opts.fallbackBranch),
      opts.includeContract === "explicit" && readContract
        ? readContract(repository, revision)
        : Promise.resolve(null),
    ]);
    if (!cfg.actorTemplate)
      throw opts.allowAgent
        ? new CommandError("invalid", `Saved ${tplPath} is required for Workspace Start`)
        : new Error(`Saved ${tplPath} is required for native execution`);
    const contract =
      opts.includeContract === "explicit"
        ? explicitContract
        : opts.includeContract === "from-config"
          ? cfg.systemContract
          : null;
    return { revision: rev, projectTemplate: cfg.actorTemplate, contract };
  }

  // Single unified template-prep + DB upsert + Substrate launch primitive for all 4 workspace kinds.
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
      envScope: "development" | "main-preview" | null;
      applyTier: boolean;
      policyKind?: "preview" | undefined;
      allowAgent: boolean;
      prior?: WorkspaceActorRow | null | undefined;
      specBranch?: string | undefined;
      personalFallbackBranch?: string | undefined;
      includeContract: "from-config" | "explicit" | "none";
      beforeUpsert?: ((tx: DbExecutor) => Promise<void>) | undefined;
      afterUpsert?: ((tx: DbExecutor) => Promise<void>) | undefined;
    },
  ): Promise<string> {
    const [projectPolicy, envRow] = await Promise.all([
      policyIn(db, opts.projectID),
      opts.prior?.spec?.environment
        ? Promise.resolve(opts.prior.spec.environment)
        : !opts.envScope
          ? Promise.resolve({ environment: "development" as const, version: 0, secretKey: null })
          : readProjectEnvironmentIn(db, opts.projectID, opts.envScope).then((e) => ({
              environment: opts.envScope as "development" | "main-preview",
              version: e?.version ?? 0,
              secretKey: e?.secretKey ?? null,
            })),
    ]);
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
    const nativeProject = parseVerifiedProjectTemplate(projectTemplate, tplPath, opts.allowAgent);
    const template = renderSubstrateTemplate(
      projectAtespaceName(opts.projectID),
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
    const declaredApps =
      contract?.apps.map((a) => declaredAppName(a.id, contract.primaryApp)) ?? [];
    const spec: WorkspaceSpec = {
      connectorURL: selected.connectorURL,
      ...(selected.publicOrigin ? { publicOrigin: selected.publicOrigin } : {}),
      egressHosts: selected.egressHosts,
      ...(selected.openRegistryEgress !== undefined
        ? { openRegistryEgress: selected.openRegistryEgress }
        : {}),
      workerSelector: selected.workerSelector,
      ...(opts.specBranch ? { branch: opts.specBranch } : {}),
      environment: envRow,
      projectTemplate: { path: projectTemplate.path, content: projectTemplate.content },
      systemContract: (contract as Record<string, unknown> | null) ?? null,
    };
    const actorName = freshActorName(opts.id);
    await database.db.transaction(async (tx) => {
      await admitComputeIn(tx, opts.projectID);
      if (opts.beforeUpsert) await opts.beforeUpsert(tx);
      await tx
        .insert(workspace)
        .values({
          id: opts.id,
          projectId: opts.projectID,
          kind: opts.kind,
          ownerUserId: opts.ownerUserID,
          ticketId: opts.ticketID,
          branch: opts.branch,
          revision,
          state: "starting",
          failure: null,
          declaredApps,
          atespace: projectAtespaceName(opts.projectID),
          actorName,
          actorUid: null,
          spec,
          readyAt: null,
          createdBy: opts.userID,
          updatedAt: expression`now()`,
        })
        .onConflictDoUpdate({
          target: workspace.id,
          set: {
            branch: opts.branch,
            revision,
            state: "starting",
            failure: null,
            declaredApps,
            actorName,
            actorUid: null,
            spec,
            readyAt: null,
            updatedAt: expression`now()`,
          },
        });
      await notifyRuntimeAttemptById(tx, opts.id);
      if (opts.afterUpsert) await opts.afterUpsert(tx);
    });
    return lifecycle.ensureRunning(db, await lifecycle.loadWorkspace(db, opts.id), template);
  }

  async function authorizeExistingWorkspace(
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

    const replaceableFailed =
      !input.sourceOnly &&
      existing?.state === "failed" &&
      (existing.readyAt === null || existing.kind === "personal") &&
      existing.actorUID !== null;
    if (existing && replaceableFailed) await lifecycle.stopIn(db, existing);
    return {
      reusable:
        existing && existing.actorUID !== null && existing.state !== "stopped" && !replaceableFailed
          ? existing
          : null,
      startRecorded,
    };
  }

  async function provisionWorkspace(
    db: DbExecutor,
    input: {
      projectID: string;
      workspaceID: string;
      userID: string;
      ticketID?: string | undefined;
      recordStart?: RecordStart | undefined;
      sourceOnly: boolean;
    },
  ): Promise<string> {
    const existing = await lifecycle.findWorkspace(db, input.workspaceID);
    const { reusable, startRecorded } = await authorizeExistingWorkspace(db, existing, input);
    if (reusable) return lifecycle.ensureRunning(db, reusable);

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
    const isTicket = Boolean(ticketRow && input.ticketID);
    const { ticketID, recordStart } = input;
    return prepareAndProvision(db, {
      id: input.workspaceID,
      projectID: input.projectID,
      kind: isTicket ? "ticket" : "personal",
      ownerUserID: isTicket ? null : input.userID,
      ticketID: isTicket ? (ticketID ?? null) : null,
      userID: input.userID,
      repository: proj.repository,
      branch,
      revision,
      actorTemplatePath: proj.actorTemplatePath,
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
  ): Promise<string> {
    const [projRow] = await database.db
      .select({ stagingWorkspaceId: project.stagingWorkspaceId })
      .from(project)
      .where(eq(project.id, projectID));
    if (!options?.replacement && projRow?.stagingWorkspaceId) {
      const cur = await lifecycle.findWorkspace(database.db, projRow.stagingWorkspaceId);
      if (cur && cur.state !== "stopped" && !(cur.state === "starting" && cur.actorUID === null))
        return cur.id;
    }
    const workspaceID = options?.replacement
      ? crypto.randomUUID()
      : (projRow?.stagingWorkspaceId ?? substrateStagingOwner(projectID));
    return lifecycle.lockOwner(workspaceID, async (db) => {
      const proj = await database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        return loadProject(tx, projectID);
      });
      return prepareAndProvision(db, {
        id: workspaceID,
        projectID,
        kind: "staging",
        ownerUserID: null,
        ticketID: null,
        userID,
        repository: proj.repository,
        branch: proj.branch,
        revision:
          options?.revision ?? (await resolveRepositoryRevision(proj.repository, proj.branch)),
        actorTemplatePath: proj.actorTemplatePath,
        envScope: "main-preview",
        applyTier: true,
        policyKind: "preview",
        allowAgent: false,
        includeContract: "explicit",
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

  async function provisionEphemeral(
    kind: "verification" | "publication",
    projectID: string,
    ownerID: string,
    userID: string,
  ): Promise<string> {
    return lifecycle.lockOwner(ownerID, async (db) => {
      const scope = await database.db.transaction(async (tx) => {
        await (kind === "publication" ? projectDevelopmentAuthorityIn : projectAuthorityIn)(
          tx,
          userID,
          projectID,
        );
        const [row] =
          kind === "verification"
            ? await tx
                .select({
                  repository: project.repositoryUrl,
                  actorTemplatePath: project.actorTemplatePath,
                  revision: verification.commitSha,
                  ticketID: verification.ticketId,
                })
                .from(verification)
                .innerJoin(ticketTable, eq(ticketTable.id, verification.ticketId))
                .innerJoin(project, eq(project.id, ticketTable.projectId))
                .where(
                  and(
                    eq(verification.id, ownerID),
                    eq(ticketTable.projectId, projectID),
                    isNull(ticketTable.trashedAt),
                    inArray(verification.state, ["pending", "runner-starting", "running"]),
                  ),
                )
            : await tx
                .select({
                  repository: project.repositoryUrl,
                  actorTemplatePath: project.actorTemplatePath,
                  revision: projectRelease.commitSha,
                  ticketID: expression<null>`NULL`,
                })
                .from(projectRelease)
                .innerJoin(project, eq(project.id, projectRelease.projectId))
                .where(
                  and(
                    eq(projectRelease.id, ownerID),
                    eq(projectRelease.projectId, projectID),
                    eq(projectRelease.state, "running"),
                    isNull(projectRelease.endedAt),
                  ),
                );
        if (!row)
          throw new CommandError(
            "conflict",
            kind === "verification"
              ? "Verification is no longer active"
              : "Publication job is no longer active",
          );
        return row;
      });
      const existing = await lifecycle.findWorkspace(db, ownerID);
      if (
        existing &&
        (existing.state === "starting" || existing.state === "ready") &&
        existing.actorUID
      )
        return lifecycle.ensureRunning(db, existing);
      if (existing && existing.state === "failed" && existing.actorUID)
        await lifecycle.stopIn(db, existing);
      return prepareAndProvision(db, {
        id: ownerID,
        projectID,
        kind,
        ownerUserID: null,
        ticketID: scope.ticketID,
        userID,
        repository: scope.repository,
        branch: scope.revision,
        revision: scope.revision,
        actorTemplatePath: scope.actorTemplatePath,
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
              { projectId: projectID, scope: "system" },
              { projectId: projectID, scope: "releases" },
            ]);
          }
        },
      });
    });
  }

  return {
    async startWorkspace(input: {
      projectID: string;
      userID: string;
      changeID?: string | undefined;
      ticketID?: string | undefined;
      selectedWorkspaceID?: string | undefined;
      recordStart?: RecordStart | undefined;
      sourceOnly?: boolean | undefined;
    }) {
      const ticketID = input.ticketID ?? input.changeID;
      let workspaceID: string;
      if (!input.selectedWorkspaceID) {
        workspaceID = (
          ticketID
            ? ticketWorkspaceIdentity(ticketID)
            : personalWorkspaceIdentity(input.projectID, input.userID)
        ).workspaceID;
      } else {
        if (ticketID)
          throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Ticket");
        const sel = await database.db.transaction((tx) =>
          workspaceWriteAuthorityIn(tx, input.selectedWorkspaceID as string, input.userID),
        );
        if (sel.kind !== "personal" || sel.projectID !== input.projectID || !sel.ownerID)
          throw new CommandError("not-found", "Personal Workspace not found");
        workspaceID = input.selectedWorkspaceID;
      }
      return lifecycle.lockOwner(workspaceID, (db) =>
        provisionWorkspace(db, {
          projectID: input.projectID,
          workspaceID,
          userID: input.userID,
          ticketID,
          recordStart: input.recordStart,
          sourceOnly: Boolean(input.sourceOnly),
        }),
      );
    },
    startStaging: provisionStaging,
    startVerification: (projectID: string, id: string, userID: string) =>
      provisionEphemeral("verification", projectID, id, userID),
    startPublication: (projectID: string, id: string, userID: string) =>
      provisionEphemeral("publication", projectID, id, userID),
    recoverAll: () => lifecycle.recoverAll(),
  };
}
