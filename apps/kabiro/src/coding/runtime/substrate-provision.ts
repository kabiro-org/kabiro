import { sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import type { WorkspaceSpec } from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import { activeRuns } from "../../agents/active-runs";
import {
  assertUntrashedTicketIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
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
  renderBoundSubstrateTemplate,
} from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type Lifecycle = ReturnType<typeof createSubstrateLifecycle>;
type RecordStart = (tx: DbExecutor, workspaceID: string) => Promise<void>;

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
  const readIn = async (tx: DbExecutor) => {
    const [existing] = await tx.execute<{ id: string }>(
      expression`SELECT id FROM kabiro.workspace WHERE id = ${workspaceID}`,
    );
    if (existing) return { existing: true as const };
    const [approved] = ticketID
      ? await tx.execute<{
          projectID: string;
          ticketID: string;
          revision: string;
          branch: string;
        }>(expression`
          SELECT project_id AS "projectID", id AS "ticketID", COALESCE(head_sha, base_sha) AS revision, branch_name AS branch
          FROM kabiro.ticket
          WHERE id = ${ticketID} AND trashed_at IS NULL AND branch_name IS NOT NULL AND COALESCE(head_sha, base_sha) IS NOT NULL`)
      : [];
    if (!personal && !approved)
      throw new CommandError("unavailable", "Approved Ticket source is not ready");
    const projectID = personal ? selection.projectID : approved?.projectID;
    if (!projectID) throw new CommandError("not-found", "Project not found");
    await projectDevelopmentAuthorityIn(tx, userID, projectID);
    const [proj] = await tx.execute<{ repositoryURL: string; branch: string }>(
      expression`SELECT repository_url AS "repositoryURL", default_branch AS branch FROM kabiro.project WHERE id = ${projectID}`,
    );
    if (!proj) throw new CommandError("not-found", "Project not found");
    return { existing: false as const, projectID, proj, approved };
  };
  await withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
    const cur = await database.db.transaction(readIn);
    if (cur.existing) return;
    const revision =
      cur.approved?.revision ??
      (await resolveRepositoryRevision(cur.proj.repositoryURL, cur.proj.branch));
    await database.db.transaction(async (tx) => {
      if ((await readIn(tx)).existing) return;
      await tx.execute(expression`
        INSERT INTO kabiro.workspace(
          id, project_id, kind, owner_user_id, ticket_id, branch, revision, state, atespace, actor_name, created_by)
        VALUES(
          ${workspaceID}, ${cur.projectID}, ${personal ? "personal" : "ticket"},
          ${personal ? userID : null}, ${cur.approved?.ticketID ?? null},
          ${cur.approved?.branch ?? cur.proj.branch}, ${revision}, 'stopped',
          ${projectAtespaceName(cur.projectID)}, ${freshActorName(workspaceID)}, ${userID})
        ON CONFLICT DO NOTHING`);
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
  const [row] = await tx.execute<{ id: string }>(expression`
    SELECT id FROM kabiro.ticket
    WHERE id = ${ws.ticketID} AND trashed_at IS NULL AND delivery_state IS DISTINCT FROM 'delivered'`);
  if (!row) throw new CommandError("conflict", "Ticket execution is no longer active");
  if (sourceOnly) return void (await workspaceAuthorityIn(tx, ws.id, userID));
  const activeRun = activeRuns.byTicket(ws.ticketID);
  if (activeRun) {
    await projectAuthorityIn(tx, userID, ws.projectID);
    if (activeRun.userId !== userID)
      throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
    return;
  }
  await workspaceWriteAuthorityIn(tx, ws.id, userID);
}

async function resolveEnvRow(
  db: DbExecutor,
  projectID: string,
  priorSpec: WorkspaceSpec | null | undefined,
  envScope: "development" | "main-preview" | null,
) {
  if (priorSpec?.environment) return priorSpec.environment;
  if (!envScope) return { environment: "development" as const, version: 0, secretKey: null };
  const e = await readProjectEnvironmentIn(db, projectID, envScope);
  return { environment: envScope, version: e?.version ?? 0, secretKey: e?.secretKey ?? null };
}

function upsertWorkspaceIn(
  tx: DbExecutor,
  ws: {
    id: string;
    projectID: string;
    kind: "personal" | "ticket" | "staging";
    ownerUserID: string | null;
    ticketID: string | null;
    branch: string;
    revision: string;
    declaredApps: readonly string[];
    actorName: string;
    spec: WorkspaceSpec;
    userID: string;
  },
) {
  return tx.execute(expression`
    INSERT INTO kabiro.workspace(
      id, project_id, kind, owner_user_id, ticket_id, branch, revision, state, failure,
      declared_apps, atespace, actor_name, actor_uid, spec, ready_at, created_by, updated_at)
    VALUES(
      ${ws.id}, ${ws.projectID}, ${ws.kind}, ${ws.ownerUserID}, ${ws.ticketID},
      ${ws.branch}, ${ws.revision}, 'starting', NULL,
      ${JSON.stringify(ws.declaredApps)}::text::jsonb, ${projectAtespaceName(ws.projectID)},
      ${ws.actorName}, NULL, ${JSON.stringify(ws.spec)}::text::jsonb, NULL, ${ws.userID}, now())
    ON CONFLICT (id) DO UPDATE SET
      branch = EXCLUDED.branch,
      revision = EXCLUDED.revision,
      state = 'starting',
      failure = NULL,
      declared_apps = EXCLUDED.declared_apps,
      actor_name = EXCLUDED.actor_name,
      actor_uid = NULL,
      spec = EXCLUDED.spec,
      ready_at = NULL,
      updated_at = now()`);
}

function buildWorkspaceSpec(
  selected: SubstrateInstallationConfiguration,
  envRow: NonNullable<WorkspaceSpec["environment"]>,
  projectTemplate: NonNullable<WorkspaceSpec["projectTemplate"]>,
  contract: SystemContract | null,
  branch?: string | null,
): WorkspaceSpec {
  return {
    connectorURL: selected.connectorURL,
    ...(selected.publicOrigin ? { publicOrigin: selected.publicOrigin } : {}),
    egressHosts: selected.egressHosts,
    ...(selected.openRegistryEgress !== undefined
      ? { openRegistryEgress: selected.openRegistryEgress }
      : {}),
    workerSelector: selected.workerSelector,
    ...(branch ? { branch } : {}),
    environment: envRow,
    projectTemplate,
    systemContract: (contract as Record<string, unknown> | null) ?? null,
  };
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

  async function resolveWorkspaceTarget(
    projectID: string,
    userID: string,
    ticketID?: string,
    selectedID?: string,
  ) {
    if (!selectedID)
      return (
        ticketID ? ticketWorkspaceIdentity(ticketID) : personalWorkspaceIdentity(projectID, userID)
      ).workspaceID;
    if (ticketID)
      throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Ticket");
    const sel = await database.db.transaction((tx) =>
      workspaceWriteAuthorityIn(tx, selectedID, userID),
    );
    if (sel.kind !== "personal" || sel.projectID !== projectID || !sel.ownerID)
      throw new CommandError("not-found", "Personal Workspace not found");
    return selectedID;
  }

  async function readWorkspaceStartup(
    prior: WorkspaceActorRow | null,
    repository: string,
    branch: string,
    initialRev: string,
    path: string,
    isPersonal: boolean,
  ) {
    if (prior?.spec?.projectTemplate && prior.actorUID !== null)
      return {
        revision: prior.revision,
        contract: (prior.spec.systemContract as SystemContract | null) ?? null,
        projectTemplate: prior.spec.projectTemplate,
        actorTemplatePath: path,
      };
    if (!readConfiguration)
      throw new Error("Native Workspace requires the normal Project configuration reader");
    let revision = initialRev;
    let startup = await readConfiguration(repository, revision, path);
    if (!startup.actorTemplate && isPersonal) {
      const latestRev = await resolveRepositoryRevision(repository, branch).catch(() => null);
      const latestCfg =
        latestRev && latestRev !== revision
          ? await readConfiguration(repository, latestRev, path).catch(() => null)
          : null;
      if (latestRev && latestCfg?.actorTemplate) [revision, startup] = [latestRev, latestCfg];
    }
    if (!startup.actorTemplate)
      throw new CommandError("invalid", `Saved ${path} is required for Workspace Start`);
    return {
      revision,
      contract: startup.systemContract,
      projectTemplate: startup.actorTemplate,
      actorTemplatePath: path,
    };
  }

  async function loadWorkspaceAssets(
    db: DbExecutor,
    projectID: string,
    ticketID: string | undefined,
    existing: WorkspaceActorRow | null,
  ) {
    const [[ticketRow], [proj], envRow] = await Promise.all([
      ticketID
        ? db.execute<{ id: string; revision: string; branch: string }>(expression`
            SELECT id, COALESCE(head_sha, base_sha) AS revision, branch_name AS branch
            FROM kabiro.ticket
            WHERE id = ${ticketID} AND project_id = ${projectID}
              AND trashed_at IS NULL AND branch_name IS NOT NULL AND COALESCE(head_sha, base_sha) IS NOT NULL`)
        : Promise.resolve([]),
      db.execute<{ repository: string; branch: string; actorTemplatePath: string }>(
        expression`SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath" FROM kabiro.project WHERE id = ${projectID}`,
      ),
      resolveEnvRow(db, projectID, existing?.spec, "development"),
    ]);
    if (ticketID && !ticketRow)
      throw new CommandError("conflict", "Approved Ticket branch is not ready");
    if (!proj) throw new CommandError("not-found", "Project not found");
    const branch = ticketRow?.branch ?? existing?.branch ?? proj.branch;
    const initialRev =
      ticketRow?.revision ??
      existing?.revision ??
      (await resolveRepositoryRevision(proj.repository, proj.branch));
    const startup = await readWorkspaceStartup(
      existing,
      proj.repository,
      branch,
      initialRev,
      existing?.spec?.projectTemplate?.path ?? proj.actorTemplatePath,
      !ticketID,
    );
    return { ticketRow, envRow, branch, startup };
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
    const [existing, projectPolicy] = await Promise.all([
      lifecycle.findWorkspace(db, input.workspaceID),
      policyIn(db, input.projectID),
    ]);
    if (
      existing &&
      (input.ticketID
        ? existing.kind !== "ticket" || existing.ticketID !== input.ticketID
        : existing.kind !== "personal" || !existing.ownerUserID)
    )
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
    if (
      existing &&
      existing.actorUID !== null &&
      existing.state !== "stopped" &&
      !replaceableFailed
    )
      return lifecycle.ensureRunning(db, existing);
    if (existing && replaceableFailed) await lifecycle.stopIn(db, existing);

    const selected = applyProjectExecutionPolicy(installation, projectPolicy.effective, {
      applyTier: true,
    });
    const { ticketRow, envRow, branch, startup } = await loadWorkspaceAssets(
      db,
      input.projectID,
      input.ticketID,
      existing,
    );
    const nativeProject = parseVerifiedProjectTemplate(
      startup.projectTemplate,
      startup.actorTemplatePath,
      true,
    );
    const template = renderBoundSubstrateTemplate({
      projectID: input.projectID,
      config: selected,
      secret,
      nativeProject,
    });
    const declaredApps =
      startup.contract?.apps.map((a) => declaredAppName(a.id, startup.contract?.primaryApp)) ?? [];
    const spec = buildWorkspaceSpec(
      selected,
      envRow,
      startup.projectTemplate,
      startup.contract,
      branch,
    );
    const actorName = freshActorName(input.workspaceID);
    const isTicket = Boolean(ticketRow && input.ticketID);

    await database.db.transaction(async (tx) => {
      await admitComputeIn(tx, input.projectID);
      if (input.ticketID) await assertUntrashedTicketIn(tx, input.ticketID);
      await upsertWorkspaceIn(tx, {
        id: input.workspaceID,
        projectID: input.projectID,
        kind: isTicket ? "ticket" : "personal",
        ownerUserID: isTicket ? null : input.userID,
        ticketID: isTicket ? (input.ticketID ?? null) : null,
        branch,
        revision: startup.revision,
        declaredApps,
        actorName,
        spec,
        userID: input.userID,
      });
      await notifyRuntimeAttemptById(tx, input.workspaceID);
      if (input.recordStart && !startRecorded) await input.recordStart(tx, input.workspaceID);
    });
    return lifecycle.ensureRunning(
      db,
      await lifecycle.loadWorkspace(db, input.workspaceID),
      template,
    );
  }

  async function provisionStaging(
    projectID: string,
    userID: string,
    options?: { revision?: string | undefined; replacement?: boolean | undefined },
  ): Promise<string> {
    const [projRow] = await database.db.execute<{ stagingWorkspaceId: string | null }>(
      expression`SELECT staging_workspace_id AS "stagingWorkspaceId" FROM kabiro.project WHERE id = ${projectID}`,
    );
    if (!options?.replacement && projRow?.stagingWorkspaceId) {
      const cur = await lifecycle.findWorkspace(database.db, projRow.stagingWorkspaceId);
      if (cur && cur.state !== "stopped" && !(cur.state === "starting" && cur.actorUID === null))
        return cur.id;
    }
    const workspaceID = options?.replacement
      ? crypto.randomUUID()
      : (projRow?.stagingWorkspaceId ?? substrateStagingOwner(projectID));

    return lifecycle.lockOwner(workspaceID, async (db) => {
      const [proj, projectPolicy] = await Promise.all([
        database.db.transaction(async (tx) => {
          await projectAuthorityIn(tx, userID, projectID);
          const [row] = await tx.execute<{
            repository: string;
            branch: string;
            actorTemplatePath: string;
          }>(
            expression`SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath" FROM kabiro.project WHERE id = ${projectID}`,
          );
          if (!row) throw new CommandError("not-found", "Project not found");
          return row;
        }),
        policyIn(db, projectID),
      ]);
      const revision =
        options?.revision ?? (await resolveRepositoryRevision(proj.repository, proj.branch));
      const selected = applyProjectExecutionPolicy(installation, projectPolicy.effective, {
        applyTier: true,
        kind: "preview",
      });
      if (!readConfiguration)
        throw new Error("Native execution requires the normal exact-revision Project reader");
      const [envRow, cfg, contract] = await Promise.all([
        resolveEnvRow(db, projectID, null, "main-preview"),
        readConfiguration(proj.repository, revision, proj.actorTemplatePath),
        readContract ? readContract(proj.repository, revision) : Promise.resolve(null),
      ]);
      if (!cfg.actorTemplate)
        throw new Error(`Saved ${proj.actorTemplatePath} is required for native execution`);
      const nativeProject = parseVerifiedProjectTemplate(
        cfg.actorTemplate,
        proj.actorTemplatePath,
        false,
      );
      const template = renderBoundSubstrateTemplate({
        projectID,
        config: selected,
        secret,
        nativeProject,
      });
      const declaredApps =
        contract?.apps.map((a) => declaredAppName(a.id, contract.primaryApp)) ?? [];
      const spec = buildWorkspaceSpec(selected, envRow, cfg.actorTemplate, contract);
      const actorName = freshActorName(workspaceID);

      await database.db.transaction(async (tx) => {
        await admitComputeIn(tx, projectID);
        await upsertWorkspaceIn(tx, {
          id: workspaceID,
          projectID,
          kind: "staging",
          ownerUserID: null,
          ticketID: null,
          branch: proj.branch,
          revision,
          declaredApps,
          actorName,
          spec,
          userID,
        });
        await notifyRuntimeAttemptById(tx, workspaceID);
        if (!options?.replacement) {
          await tx.execute(
            expression`UPDATE kabiro.project SET staging_workspace_id = ${workspaceID}, updated_at = now() WHERE id = ${projectID}`,
          );
          await notifyInvalidation(tx, { projectId: projectID, scope: "lifecycle" });
        }
      });
      return lifecycle.ensureRunning(db, await lifecycle.loadWorkspace(db, workspaceID), template);
    });
  }

  async function provisionEphemeral(input: {
    kind: "verification" | "publication";
    projectID: string;
    ownerID: string;
    userID: string;
  }): Promise<string> {
    return lifecycle.lockOwner(input.ownerID, async (db) => {
      const [scope, projectPolicy] = await Promise.all([
        database.db.transaction(async (tx) => {
          await (input.kind === "publication" ? projectDevelopmentAuthorityIn : projectAuthorityIn)(
            tx,
            input.userID,
            input.projectID,
          );
          if (input.kind === "verification") {
            const [row] = await tx.execute<{
              repository: string;
              actorTemplatePath: string;
              revision: string;
              ticketID: string;
            }>(expression`
              SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
                v.commit_sha AS revision, v.ticket_id AS "ticketID"
              FROM kabiro.verification v
              JOIN kabiro.ticket t ON t.id = v.ticket_id
              JOIN kabiro.project p ON p.id = t.project_id
              WHERE v.id = ${input.ownerID} AND t.project_id = ${input.projectID}
                AND t.trashed_at IS NULL AND v.state IN ('pending', 'runner-starting', 'running')`);
            if (!row) throw new CommandError("conflict", "Verification is no longer active");
            return row;
          }
          const [row] = await tx.execute<{
            repository: string;
            actorTemplatePath: string;
            revision: string;
          }>(expression`
            SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath", r.commit_sha AS revision
            FROM kabiro.project_release r JOIN kabiro.project p ON p.id = r.project_id
            WHERE r.id = ${input.ownerID} AND r.project_id = ${input.projectID} AND r.state = 'running' AND r.ended_at IS NULL`);
          if (!row) throw new CommandError("conflict", "Publication job is no longer active");
          return { ...row, ticketID: null };
        }),
        policyIn(db, input.projectID),
      ]);

      const selected = applyProjectExecutionPolicy(installation, projectPolicy.effective, {
        applyTier: input.kind !== "publication",
      });
      new URL(substrateRepositoryCloneURL(scope.repository, selected));
      if (!readConfiguration)
        throw new Error("Native execution requires the normal exact-revision Project reader");
      const [envRow, cfg] = await Promise.all([
        resolveEnvRow(
          db,
          input.projectID,
          null,
          input.kind === "verification" ? "development" : null,
        ),
        readConfiguration(scope.repository, scope.revision, scope.actorTemplatePath),
      ]);
      if (!cfg.actorTemplate)
        throw new Error(`Saved ${scope.actorTemplatePath} is required for native execution`);
      const nativeProject = parseVerifiedProjectTemplate(
        cfg.actorTemplate,
        scope.actorTemplatePath,
        false,
      );
      const template = renderBoundSubstrateTemplate({
        projectID: input.projectID,
        config: selected,
        secret,
        nativeProject,
      });
      await database.db.transaction((tx) => admitComputeIn(tx, input.projectID));
      const spec = buildWorkspaceSpec(selected, envRow, cfg.actorTemplate, null);
      return lifecycle.ensureEphemeralRunning({
        id: input.ownerID,
        kind: input.kind,
        projectID: input.projectID,
        ticketID: scope.ticketID,
        revision: scope.revision,
        repository: scope.repository,
        actorName: freshActorName(input.ownerID),
        spec,
        template,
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
      const workspaceID = await resolveWorkspaceTarget(
        input.projectID,
        input.userID,
        ticketID,
        input.selectedWorkspaceID,
      );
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
    startStaging: (
      projectID: string,
      userID: string,
      options?: { revision?: string | undefined; replacement?: boolean | undefined },
    ) => provisionStaging(projectID, userID, options),
    startVerification: (projectID: string, verificationID: string, userID: string) =>
      provisionEphemeral({ kind: "verification", projectID, ownerID: verificationID, userID }),
    startPublication: (projectID: string, publicationID: string, userID: string) =>
      provisionEphemeral({ kind: "publication", projectID, ownerID: publicationID, userID }),
    async resumeForSource(workspaceID: string, userID: string) {
      await database.db.transaction(async (tx) => {
        const [row] = await tx.execute<{ id: string }>(expression`
          SELECT w.id
          FROM kabiro.workspace w
          LEFT JOIN kabiro.ticket t ON t.id = w.ticket_id AND t.trashed_at IS NULL
          WHERE w.id = ${workspaceID}
            AND w.ready_at IS NOT NULL
            AND w.actor_uid IS NOT NULL
            AND w.state IN ('paused', 'starting', 'ready')
            AND (w.kind = 'personal' OR (w.kind = 'ticket' AND t.id IS NOT NULL))`);
        if (!row)
          throw new CommandError("conflict", "Current retained Actor Source grant required");
        await workspaceAuthorityIn(tx, row.id, userID);
      });
      return lifecycle.resume(workspaceID);
    },
    recoverAll: () => lifecycle.recoverAll(),
  };
}
