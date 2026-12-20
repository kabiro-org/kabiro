import { sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import type { RuntimeAttemptSpec } from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import { LIVE_TURN_STATES } from "../../agents/turn-authority/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import {
  readChangeScopeIn,
  workspaceAuthorityIn,
  workspaceWriteAuthorityIn,
} from "../../platform/access/workspace";
import {
  assertUntrashedChangeTicketIn,
  withRuntimeSingleflight,
} from "../../platform/installation/maintenance";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { resolveRepositoryRevision } from "./git-http";
import type { AttemptRow, createSubstrateLifecycle } from "./substrate";
import {
  actorNameForAttempt,
  applyProjectExecutionPolicy,
  projectAtespaceName,
  readProjectEnvironmentIn,
  type SubstrateInstallationConfiguration,
  substrateResourceReservation,
  substrateStagingOwner,
} from "./substrate-config";
import {
  declaredAppName,
  type FrozenProjectTemplate,
  type ProjectConfigurationReader,
  parseVerifiedProjectTemplate,
  renderBoundSubstrateTemplate,
} from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type Lifecycle = ReturnType<typeof createSubstrateLifecycle>;
type RecordStart = (tx: DbExecutor, workspaceID: string) => Promise<void>;
type IsolatedKind = "staging" | "publication" | "verification";
type WorkspaceRow = {
  owner: string | null;
  changeID: string | null;
  branch: string;
  sourceRevision: string;
  kind: "personal" | "ticket";
};
type ProvisionRequest =
  | {
      kind: "workspace";
      projectID: string;
      ownerID: string;
      userID: string;
      changeID?: string | undefined;
      recordStart?: RecordStart | undefined;
      sourceOnly: boolean;
    }
  | {
      kind: IsolatedKind;
      projectID: string;
      ownerID: string;
      userID: string;
      promotionID: string | null;
      revision?: string | undefined;
    };

const inList = (values: readonly string[]) =>
  expression.join(
    values.map((v) => expression`${v}`),
    expression`, `,
  );

const insertWorkspaceIn = (
  tx: DbExecutor,
  ws: {
    id: string;
    projectID: string;
    kind: "personal" | "ticket";
    ticketID: string | null;
    changeID: string | null;
    ownerUserID: string | null;
    branch: string;
    revision: string;
    userID: string;
  },
) =>
  tx.execute(expression`
    INSERT INTO kabiro.development_workspace(
      id, project_id, kind, ticket_id, change_id, owner_user_id, source_branch, source_revision, created_by)
    VALUES(${ws.id}, ${ws.projectID}, ${ws.kind}, ${ws.ticketID}, ${ws.changeID},
      ${ws.ownerUserID}, ${ws.branch}, ${ws.revision}, ${ws.userID})
    ON CONFLICT DO NOTHING`);

export async function ensureWorkspaceRecord(
  database: Database,
  userID: string,
  selection: { projectID: string } | { changeID: string },
  workspaceID: string,
): Promise<void> {
  const personal = "projectID" in selection;
  const readIn = async (tx: DbExecutor) => {
    const [existing] = await tx.execute<{ id: string }>(
      expression`SELECT id FROM kabiro.development_workspace WHERE id=${workspaceID}`,
    );
    if (existing) return { existing: true as const };
    const [approved] = personal
      ? []
      : await tx.execute<{
          projectID: string;
          ticketID: string;
          revision: string;
          branch: string;
        }>(expression`
          SELECT c.project_id AS "projectID", c.ticket_id AS "ticketID",
            COALESCE(c.head_sha, c.base_sha) AS revision, c.branch_name AS branch
          FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
          WHERE c.id=${selection.changeID} AND c.state IN ('active','failed')
            AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL`);
    if (!personal && !approved)
      throw new CommandError("unavailable", "Approved Ticket source is not ready");
    const projectID = personal ? selection.projectID : approved?.projectID;
    if (!projectID) throw new CommandError("not-found", "Project not found");
    await projectDevelopmentAuthorityIn(tx, userID, projectID);
    const [proj] = await tx.execute<{ repositoryURL: string; branch: string }>(expression`
      SELECT repository_url AS "repositoryURL", default_branch AS branch FROM kabiro.project WHERE id=${projectID}`);
    if (!proj) throw new CommandError("not-found", "Project not found");
    return { existing: false as const, projectID, proj, approved };
  };

  await withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
    const current = await database.db.transaction(readIn);
    if (current.existing) return;
    const revision =
      current.approved?.revision ??
      (await resolveRepositoryRevision(current.proj.repositoryURL, current.proj.branch));
    const branch = current.approved?.branch ?? current.proj.branch;
    await database.db.transaction(async (tx) => {
      if ((await readIn(tx)).existing) return;
      await insertWorkspaceIn(tx, {
        id: workspaceID,
        projectID: current.projectID,
        kind: personal ? "personal" : "ticket",
        ticketID: current.approved?.ticketID ?? null,
        changeID: personal ? null : selection.changeID,
        ownerUserID: personal ? userID : null,
        branch,
        revision,
        userID,
      });
    });
  });
}

async function authorizeWorkspaceStartIn(
  tx: DbExecutor,
  workspaceID: string,
  projectID: string,
  userID: string,
  sourceOnly: boolean,
) {
  const [ws] = await tx.execute<{ projectID: string; kind: string; changeID: string | null }>(
    expression`SELECT project_id AS "projectID", kind, change_id AS "changeID" FROM kabiro.development_workspace WHERE id=${workspaceID}`,
  );
  if (!ws || ws.projectID !== projectID)
    throw new CommandError("forbidden", "Current native Workspace grant required");
  if (ws.kind === "personal")
    return void (await workspaceWriteAuthorityIn(tx, workspaceID, userID));
  if (!ws.changeID) throw new CommandError("forbidden", "Ticket Workspace identity missing");
  if (!(await readChangeScopeIn(tx, ws.changeID)).available)
    throw new CommandError("conflict", "Ticket execution is no longer active");
  if (sourceOnly) return void (await workspaceAuthorityIn(tx, workspaceID, userID));
  const [turn] = await tx.execute<{ createdBy: string }>(expression`
    SELECT created_by AS "createdBy" FROM kabiro.agent_turn
    WHERE change_id=${ws.changeID} AND state IN (${inList(LIVE_TURN_STATES)}) ORDER BY created_at DESC LIMIT 1`);
  if (turn) {
    await projectAuthorityIn(tx, userID, ws.projectID);
    if (turn.createdBy !== userID)
      throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
    return;
  }
  const [committed] = await tx.execute<{ id: string }>(expression`
    SELECT id FROM kabiro.change WHERE id=${ws.changeID} AND state='active'
      AND cancel_requested_at IS NULL AND created_by=${userID} AND session_state='committed'`);
  await (committed
    ? projectAuthorityIn(tx, userID, ws.projectID)
    : workspaceWriteAuthorityIn(tx, workspaceID, userID));
}

async function resolveEnvRow(
  db: DbExecutor,
  projectID: string,
  priorSpec: RuntimeAttemptSpec | null | undefined,
  envScope: "development" | "main-preview" | null,
): Promise<NonNullable<RuntimeAttemptSpec["environment"]>> {
  if (priorSpec?.environment) return priorSpec.environment;
  if (!envScope) return { environment: "development", version: 0, secretKey: null };
  const e = await readProjectEnvironmentIn(db, projectID, envScope);
  return { environment: envScope, version: e?.version ?? 0, secretKey: e?.secretKey ?? null };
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

  type PreparedAssets = {
    revision: string;
    projectTemplate: FrozenProjectTemplate;
    actorTemplatePath: string;
    contract: SystemContract | null;
    envRow: NonNullable<RuntimeAttemptSpec["environment"]>;
    specExtra?: Partial<RuntimeAttemptSpec> | undefined;
    ownerColumns: {
      workspaceID?: string | null;
      changeID?: string | null;
      verificationID?: string | null;
      isolatedOwnerID?: string | null;
      isolatedKind?: IsolatedKind | null;
    };
    beforeInsertInTx?: ((tx: DbExecutor) => Promise<void>) | undefined;
    afterInsertInTx?: ((tx: DbExecutor) => Promise<void>) | undefined;
  };

  async function resolveWorkspaceTarget(
    projectID: string,
    userID: string,
    changeID?: string,
    selectedID?: string,
  ) {
    if (!selectedID)
      return (
        changeID ? ticketWorkspaceIdentity(changeID) : personalWorkspaceIdentity(projectID, userID)
      ).workspaceID;
    if (changeID)
      throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Change");
    const sel = await database.db.transaction((tx) =>
      workspaceWriteAuthorityIn(tx, selectedID, userID),
    );
    if (sel.kind !== "personal" || sel.projectID !== projectID || !sel.ownerID)
      throw new CommandError("not-found", "Personal Workspace not found");
    return selectedID;
  }

  async function readWorkspaceStartup(
    db: DbExecutor,
    ws: WorkspaceRow | undefined,
    prior: AttemptRow | undefined,
    workspaceID: string,
    repository: string,
    branch: string,
    initialRev: string,
    path: string,
  ) {
    if (prior?.spec?.projectTemplate)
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
    if (!startup.actorTemplate && ws && !ws.changeID) {
      const latestRev = await resolveRepositoryRevision(repository, branch).catch(() => null);
      const latestCfg =
        latestRev && latestRev !== revision
          ? await readConfiguration(repository, latestRev, path).catch(() => null)
          : null;
      if (latestRev && latestCfg?.actorTemplate) {
        const [updated] = await db.execute<{ id: string }>(expression`
          UPDATE kabiro.development_workspace SET source_revision=${latestRev}, updated_at=now()
          WHERE id=${workspaceID} AND kind='personal' AND change_id IS NULL AND source_revision=${revision}
            AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt WHERE workspace_id=${workspaceID}) RETURNING id`);
        if (updated) [revision, startup] = [latestRev, latestCfg];
      }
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

  async function resolveGeneration(
    db: DbExecutor,
    req: ProvisionRequest,
    latest: AttemptRow | undefined,
    workspace: WorkspaceRow | undefined,
  ) {
    if (req.kind !== "workspace") {
      const replaced = Boolean(
        latest?.state === "stopped" &&
          (req.kind === "verification" || (req.kind === "staging" && !req.promotionID)),
      );
      const prior = replaced ? undefined : latest;
      return {
        prior,
        generation: prior ? prior.generation : (latest?.generation ?? 0) + 1,
        startRecorded: false,
      };
    }
    let startRecorded = false;
    await database.db.transaction(async (tx) => {
      if (!workspace)
        return void (await (req.changeID ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
          tx,
          req.userID,
          req.projectID,
        ));
      await authorizeWorkspaceStartIn(tx, req.ownerID, req.projectID, req.userID, req.sourceOnly);
      if (req.recordStart) {
        await req.recordStart(tx, req.ownerID);
        startRecorded = true;
      }
    });
    const replaceableFailed =
      !req.sourceOnly &&
      latest?.state === "failed" &&
      (latest.readyAt === null || workspace?.kind === "personal") &&
      latest.actorUID !== null;
    if (latest && (replaceableFailed || latest.state === "stopped")) {
      if (replaceableFailed) await lifecycle.stopIn(db, latest);
      return { prior: undefined, generation: latest.generation + 1, startRecorded };
    }
    return { prior: latest, generation: latest?.generation ?? 1, startRecorded };
  }

  async function prepareWorkspaceAssets(
    db: DbExecutor,
    req: Extract<ProvisionRequest, { kind: "workspace" }>,
    workspace: WorkspaceRow | undefined,
    prior: AttemptRow | undefined,
    attemptID: string,
    startRecorded: boolean,
  ): Promise<PreparedAssets> {
    const [[ticket], [proj], envRow] = await Promise.all([
      req.changeID
        ? db.execute<{ id: string; revision: string; branch: string }>(expression`
            SELECT c.ticket_id AS id, COALESCE(c.head_sha, c.base_sha) AS revision, c.branch_name AS branch
            FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
            WHERE c.id=${req.changeID} AND c.project_id=${req.projectID}
              AND (c.state IN ('active','failed') OR (c.state='starting' AND c.runtime_attempt_id IS NOT NULL))
              AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL`)
        : Promise.resolve([]),
      db.execute<{ repository: string; branch: string; actorTemplatePath: string }>(expression`
        SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath"
        FROM kabiro.project WHERE id=${req.projectID}`),
      resolveEnvRow(db, req.projectID, prior?.spec, "development"),
    ]);
    if (req.changeID && !ticket)
      throw new CommandError("conflict", "Approved Ticket branch is not ready");
    if (!proj) throw new CommandError("not-found", "Project not found");
    const branch = workspace?.branch ?? ticket?.branch ?? proj.branch;
    const initialRev =
      ticket?.revision ??
      workspace?.sourceRevision ??
      (await resolveRepositoryRevision(proj.repository, proj.branch));
    const startup = await readWorkspaceStartup(
      db,
      workspace,
      prior,
      req.ownerID,
      proj.repository,
      branch,
      initialRev,
      prior?.spec?.projectTemplate?.path ?? proj.actorTemplatePath,
    );
    const isTicket = Boolean(ticket && req.changeID);
    const linkedChange = workspace?.changeID ?? req.changeID ?? null;
    return {
      ...startup,
      envRow,
      specExtra: { branch },
      ownerColumns: { workspaceID: req.ownerID, changeID: linkedChange },
      beforeInsertInTx: workspace
        ? undefined
        : (tx) =>
            insertWorkspaceIn(tx, {
              id: req.ownerID,
              projectID: req.projectID,
              kind: isTicket ? "ticket" : "personal",
              ticketID: isTicket ? (ticket?.id ?? null) : null,
              changeID: isTicket ? (req.changeID ?? null) : null,
              ownerUserID: isTicket ? null : req.userID,
              branch,
              revision: startup.revision,
              userID: req.userID,
            }).then(() => undefined),
      afterInsertInTx: async (tx) => {
        if (linkedChange) {
          const [updated] = await tx.execute<{ id: string }>(expression`
            UPDATE kabiro.change SET runtime_attempt_id=${attemptID}, state='starting', failure=NULL, version=version+1
            WHERE id=${linkedChange} AND cancel_requested_at IS NULL AND state NOT IN ('cancelling','cancelled','delivered') RETURNING id`);
          if (!updated) throw new CommandError("conflict", "Change is no longer startable");
          await notifyChangeById(tx, linkedChange);
        }
        if (req.recordStart && !startRecorded) await req.recordStart(tx, req.ownerID);
      },
    };
  }

  type IsolatedScope = { revision: string; repository: string; actorTemplatePath: string };

  async function readStagingScopeIn(
    tx: DbExecutor,
    req: Extract<ProvisionRequest, { kind: IsolatedKind }>,
  ): Promise<IsolatedScope> {
    if (req.promotionID) {
      const [row] = await tx.execute<IsolatedScope>(expression`
        SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath", c.staging_promotion->>'commitSha' AS revision
        FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id
        WHERE c.project_id=${req.projectID} AND c.staging_promotion->>'id'=${req.promotionID} AND c.meta->'merge'->>'state'='succeeded'`);
      if (!row)
        throw new CommandError(
          "conflict",
          "Staging promotion requires an approved exact-commit merge",
        );
      return row;
    }
    const [proj] = await tx.execute<{
      repository: string;
      branch: string;
      actorTemplatePath: string;
    }>(expression`
      SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath"
      FROM kabiro.project WHERE id=${req.projectID}`);
    if (!proj) throw new CommandError("not-found", "Project not found");
    return {
      revision: req.revision ?? (await resolveRepositoryRevision(proj.repository, proj.branch)),
      repository: proj.repository,
      actorTemplatePath: proj.actorTemplatePath,
    };
  }

  async function readIsolatedScope(
    req: Extract<ProvisionRequest, { kind: IsolatedKind }>,
  ): Promise<IsolatedScope> {
    return database.db.transaction(async (tx) => {
      await (req.kind === "publication" ? projectDevelopmentAuthorityIn : projectAuthorityIn)(
        tx,
        req.userID,
        req.projectID,
      );
      if (req.kind === "verification") {
        const [row] = await tx.execute<IsolatedScope>(expression`
          SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath", v.commit_sha AS revision
          FROM kabiro.verification v JOIN kabiro.change c ON c.id=v.change_id
          JOIN kabiro.ticket t ON t.id=c.ticket_id JOIN kabiro.project p ON p.id=c.project_id
          WHERE v.id=${req.ownerID} AND c.project_id=${req.projectID}
            AND c.state='active' AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL
            AND c.session_state IS DISTINCT FROM 'stopped' AND v.state IN ('pending','runner-starting','running')`);
        if (!row) throw new CommandError("conflict", "Verification is no longer active");
        return row;
      }
      if (req.kind === "publication") {
        const [row] = await tx.execute<IsolatedScope>(expression`
          SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath", r.commit_sha AS revision
          FROM kabiro.project_release r JOIN kabiro.project p ON p.id=r.project_id
          WHERE r.id=${req.ownerID} AND r.project_id=${req.projectID} AND r.state='running'`);
        if (!row) throw new CommandError("conflict", "Publication job is no longer active");
        return row;
      }
      return readStagingScopeIn(tx, req);
    });
  }

  async function prepareIsolatedAssets(
    db: DbExecutor,
    req: Extract<ProvisionRequest, { kind: IsolatedKind }>,
    selected: SubstrateInstallationConfiguration,
    prior: AttemptRow | undefined,
    attemptID: string,
  ): Promise<PreparedAssets> {
    const scope = await readIsolatedScope(req);
    if (req.kind !== "staging") new URL(substrateRepositoryCloneURL(scope.repository, selected));
    const envScope =
      req.kind === "verification" ? "development" : req.kind === "staging" ? "main-preview" : null;
    const [envRow, projectTemplate, contract] = await Promise.all([
      resolveEnvRow(db, req.projectID, prior?.spec, envScope),
      prior?.spec?.projectTemplate
        ? Promise.resolve(prior.spec.projectTemplate)
        : (async () => {
            if (!readConfiguration)
              throw new Error("Native execution requires the normal exact-revision Project reader");
            const cfg = await readConfiguration(
              scope.repository,
              scope.revision,
              scope.actorTemplatePath,
            );
            if (!cfg.actorTemplate)
              throw new Error(`Saved ${scope.actorTemplatePath} is required for native execution`);
            return cfg.actorTemplate;
          })(),
      req.kind === "staging" && readContract
        ? readContract(scope.repository, scope.revision)
        : Promise.resolve((prior?.spec?.systemContract as SystemContract | null) ?? null),
    ]);
    return {
      revision: scope.revision,
      projectTemplate,
      actorTemplatePath: scope.actorTemplatePath,
      contract,
      envRow,
      ...(req.promotionID ? { specExtra: { promotionID: req.promotionID } } : {}),
      ownerColumns: {
        verificationID: req.kind === "verification" ? req.ownerID : null,
        isolatedOwnerID: req.kind === "verification" ? null : req.ownerID,
        isolatedKind: req.kind,
      },
      afterInsertInTx: async (tx) => {
        if (req.kind === "verification") {
          const [bound] = await tx.execute<{ changeId: string }>(expression`
            UPDATE kabiro.verification SET runtime_attempt_id=${attemptID}, state='runner-starting', updated_at=now()
            WHERE id=${req.ownerID} AND runtime_attempt_id IS NULL RETURNING change_id AS "changeId"`);
          if (bound) await notifyChangeById(tx, bound.changeId);
        } else if (req.kind === "publication") {
          await tx.execute(expression`
            UPDATE kabiro.project_release SET runtime_attempt_id=${attemptID}
            WHERE id=${req.ownerID} AND runtime_attempt_id IS NULL`);
          await notifyInvalidation(tx, [
            { projectId: req.projectID, scope: "system" },
            { projectId: req.projectID, scope: "releases" },
          ]);
        } else if (req.promotionID) {
          const [linked] = await tx.execute<{ id: string }>(expression`
            UPDATE kabiro.change
            SET staging_promotion = staging_promotion || jsonb_build_object('replacementRuntimeAttemptId', ${attemptID}::text, 'state', 'starting', 'updatedAt', now())
            WHERE project_id=${req.projectID} AND staging_promotion->>'id'=${req.promotionID} RETURNING id`);
          if (linked) await notifyChangeById(tx, linked.id, { releases: true });
        } else {
          await tx.execute(expression`
            UPDATE kabiro.project SET staging_attempt_id=${attemptID}, updated_at=now() WHERE id=${req.projectID}`);
          await notifyInvalidation(tx, { projectId: req.projectID, scope: "lifecycle" });
        }
      },
    };
  }

  async function persistAttempt(
    req: ProvisionRequest,
    selected: SubstrateInstallationConfiguration,
    assets: PreparedAssets,
    attemptID: string,
    generation: number,
    templateName: string,
  ) {
    const resources = substrateResourceReservation(selected);
    const declaredApps =
      assets.contract?.apps.map((a) => declaredAppName(a.id, assets.contract?.primaryApp)) ?? [];
    const spec: RuntimeAttemptSpec = {
      connectorURL: selected.connectorURL,
      ...(selected.publicOrigin ? { publicOrigin: selected.publicOrigin } : {}),
      egressHosts: selected.egressHosts,
      ...(selected.openRegistryEgress !== undefined
        ? { openRegistryEgress: selected.openRegistryEgress }
        : {}),
      workerSelector: selected.workerSelector,
      environment: assets.envRow,
      projectTemplate: assets.projectTemplate,
      systemContract: (assets.contract as Record<string, unknown> | null) ?? null,
      ...assets.specExtra,
    };
    await database.db.transaction(async (tx) => {
      await assets.beforeInsertInTx?.(tx);
      await admitComputeIn(tx, req.projectID);
      if (assets.ownerColumns.changeID)
        await assertUntrashedChangeTicketIn(tx, assets.ownerColumns.changeID);
      await tx.execute(expression`
        INSERT INTO kabiro.runtime_attempt(
          id, project_id, workspace_id, verification_id, isolated_owner_id, isolated_kind,
          change_id, declared_apps, generation, revision, state, created_by,
          atespace, actor_name, template_name, cpu_milli, memory_mib, spec)
        VALUES(
          ${attemptID}, ${req.projectID}, ${assets.ownerColumns.workspaceID ?? null},
          ${assets.ownerColumns.verificationID ?? null}, ${assets.ownerColumns.isolatedOwnerID ?? null},
          ${assets.ownerColumns.isolatedKind ?? null}, ${assets.ownerColumns.changeID ?? null},
          ${JSON.stringify(declaredApps)}::text::jsonb, ${generation}, ${assets.revision},
          'starting', ${req.userID}, ${projectAtespaceName(req.projectID)}, ${actorNameForAttempt(attemptID)},
          ${templateName}, ${resources.cpuMilli}, ${resources.memoryMiB},
          ${JSON.stringify(spec)}::text::jsonb)`);
      await notifyRuntimeAttemptById(tx, attemptID);
      await assets.afterInsertInTx?.(tx);
    });
  }

  async function findReusableStaging(db: DbExecutor, projectID: string) {
    const [proj] = await db.execute<{ stagingAttemptId: string | null }>(
      expression`SELECT staging_attempt_id AS "stagingAttemptId" FROM kabiro.project WHERE id=${projectID}`,
    );
    if (!proj?.stagingAttemptId) return null;
    const cur = await lifecycle.findAttempt(db, proj.stagingAttemptId);
    if (!cur) throw new Error("Staging must use its original native execution identity");
    return cur.state !== "stopped" && !(cur.state === "starting" && cur.actorUID === null)
      ? proj.stagingAttemptId
      : null;
  }

  async function loadProvisionContext(db: DbExecutor, req: ProvisionRequest) {
    const latestQuery =
      req.kind === "workspace"
        ? expression`SELECT id FROM kabiro.runtime_attempt WHERE workspace_id=${req.ownerID} ORDER BY generation DESC LIMIT 1`
        : expression`SELECT id FROM kabiro.runtime_attempt WHERE isolated_kind=${req.kind}
            AND ${req.kind === "verification" ? expression`verification_id=${req.ownerID}` : expression`isolated_owner_id=${req.ownerID} AND project_id=${req.projectID}`}
            ORDER BY generation DESC LIMIT 1`;
    const [[latestID], projectPolicy, wsRows] = await Promise.all([
      db.execute<{ id: string }>(latestQuery),
      policyIn(db, req.projectID),
      req.kind === "workspace"
        ? db.execute<WorkspaceRow>(expression`
            SELECT owner_user_id AS owner, change_id AS "changeID", source_branch AS branch,
              source_revision AS "sourceRevision", kind FROM kabiro.development_workspace WHERE id=${req.ownerID}`)
        : Promise.resolve<WorkspaceRow[]>([]),
    ]);
    const workspace = wsRows[0];
    if (
      req.kind === "workspace" &&
      workspace &&
      (req.changeID ? workspace.changeID !== req.changeID : !workspace.owner)
    )
      throw new CommandError("conflict", "Retained Workspace is never converted or adopted");
    const latest = latestID
      ? ((await lifecycle.findAttempt(db, latestID.id)) ?? undefined)
      : undefined;
    return { latest, projectPolicy, workspace };
  }

  async function provisionAttempt(db: DbExecutor, req: ProvisionRequest): Promise<string> {
    if (req.kind === "staging" && !req.promotionID) {
      const reused = await findReusableStaging(db, req.projectID);
      if (reused) return reused;
    }
    const { latest, projectPolicy, workspace } = await loadProvisionContext(db, req);
    const { prior, generation, startRecorded } = await resolveGeneration(
      db,
      req,
      latest,
      workspace,
    );
    if (req.kind === "workspace" && prior && prior.actorUID !== null)
      return lifecycle.ensureRunning(db, prior);

    const attemptID = runtimeIdentity(req.ownerID, generation).attemptID;
    const selected = applyProjectExecutionPolicy(installation, projectPolicy.effective, {
      applyTier: req.kind !== "publication",
      ...(req.kind === "staging" ? { kind: "preview" as const } : {}),
    });
    const assets =
      req.kind === "workspace"
        ? await prepareWorkspaceAssets(db, req, workspace, prior, attemptID, startRecorded)
        : await prepareIsolatedAssets(db, req, selected, prior, attemptID);
    const nativeProject = parseVerifiedProjectTemplate(
      assets.projectTemplate,
      assets.actorTemplatePath,
      req.kind === "workspace",
    );
    const template = renderBoundSubstrateTemplate({
      projectID: req.projectID,
      config: selected,
      secret,
      nativeProject,
    });
    if (!prior)
      await persistAttempt(req, selected, assets, attemptID, generation, template.metadata.name);
    return lifecycle.ensureRunning(db, await lifecycle.loadAttempt(db, attemptID), template);
  }

  const startIsolated = (input: {
    kind: IsolatedKind;
    projectID: string;
    ownerID: string;
    userID: string;
    promotionID?: string | null;
    revision?: string | undefined;
  }) =>
    lifecycle.lockOwner(input.ownerID, (db) =>
      provisionAttempt(db, { ...input, promotionID: input.promotionID ?? null }),
    );

  return {
    async startWorkspace(input: {
      projectID: string;
      userID: string;
      changeID?: string | undefined;
      selectedWorkspaceID?: string | undefined;
      recordStart?: RecordStart | undefined;
      sourceOnly?: boolean | undefined;
    }) {
      const workspaceID = await resolveWorkspaceTarget(
        input.projectID,
        input.userID,
        input.changeID,
        input.selectedWorkspaceID,
      );
      return lifecycle.lockOwner(workspaceID, (db) =>
        provisionAttempt(db, {
          kind: "workspace",
          projectID: input.projectID,
          ownerID: workspaceID,
          userID: input.userID,
          changeID: input.changeID,
          recordStart: input.recordStart,
          sourceOnly: Boolean(input.sourceOnly),
        }),
      );
    },
    startIsolated,
    startStaging: (projectID: string, userID: string, promotionID?: string, revision?: string) =>
      startIsolated({
        kind: "staging",
        projectID,
        ownerID: promotionID ?? substrateStagingOwner(projectID),
        userID,
        promotionID: promotionID ?? null,
        revision,
      }),
    startVerification: (projectID: string, verificationID: string, userID: string) =>
      startIsolated({ kind: "verification", projectID, ownerID: verificationID, userID }),
    startPublication: (projectID: string, publicationID: string, userID: string) =>
      startIsolated({ kind: "publication", projectID, ownerID: publicationID, userID }),
    async resumeForSource(attemptID: string, userID: string) {
      await database.db.transaction(async (tx) => {
        const [row] = await tx.execute<{ workspaceID: string | null }>(expression`
          SELECT a.workspace_id AS "workspaceID" FROM kabiro.runtime_attempt a
          JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
          LEFT JOIN kabiro.change c ON c.id=w.change_id LEFT JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL
          WHERE a.id=${attemptID} AND a.ready_at IS NOT NULL AND a.actor_uid IS NOT NULL
            AND a.state IN ('paused','starting','ready')
            AND (w.kind='personal' OR (t.id IS NOT NULL AND (c.cancel_requested_at IS NULL OR c.state='delivered')))
            AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=w.id AND n.generation>a.generation)`);
        if (!row?.workspaceID)
          throw new CommandError("conflict", "Current retained Actor Source grant required");
        await workspaceAuthorityIn(tx, row.workspaceID, userID);
      });
      return lifecycle.resume(attemptID);
    },
    recoverAll: () =>
      lifecycle.recoverAll(async (row) => {
        if (!row.isolatedKind || !row.isolatedOwnerID) return;
        const [ownerRow] = await database.db.execute<{ createdBy: string }>(
          expression`SELECT created_by AS "createdBy" FROM kabiro.runtime_attempt WHERE id=${row.id}`,
        );
        if (ownerRow)
          await startIsolated({
            kind: row.isolatedKind,
            projectID: row.projectID,
            ownerID: row.isolatedOwnerID,
            userID: ownerRow.createdBy,
            promotionID: row.spec?.promotionID ?? null,
          });
      }),
  };
}
