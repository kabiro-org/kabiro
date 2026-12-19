import { sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import type { RuntimeAttemptSpec } from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import type { SubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import { LIVE_TURN_STATES } from "../../agents/turn-authority/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import {
  readChangeScopeIn,
  workspaceAuthorityIn,
  workspaceWriteAuthorityIn,
} from "../../platform/access/workspace";
import { assertUntrashedChangeTicketIn } from "../../platform/installation/maintenance";
import { policyIn } from "../../platform/usage/api";
import { admitComputeIn } from "../../platform/usage/compute";
import { CommandError } from "../../shared/command-error";
import { resolveRepositoryRevision } from "./git-http";
import type { AttemptRow, createSubstrateLifecycle } from "./substrate";
import {
  actorNameForAttempt,
  applyProjectExecutionPolicy,
  previousCrashedOomResources,
  projectAtespaceName,
  readProjectEnvironmentIn,
  resolveProjectBaseTag,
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
type EnvScope = "development" | "main-preview";
type WorkspaceRow = {
  owner: string | null;
  changeID: string | null;
  branch: string;
  sourceRevision: string;
  kind: "personal" | "ticket";
};

const inList = (values: readonly string[]) =>
  expression.join(
    values.map((v) => expression`${v}`),
    expression`, `,
  );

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
    SELECT created_by AS "createdBy"
    FROM kabiro.agent_turn WHERE change_id=${ws.changeID} AND state IN (${inList(LIVE_TURN_STATES)}) ORDER BY created_at DESC LIMIT 1`);
  if (turn) {
    await projectAuthorityIn(tx, userID, ws.projectID);
    if (turn.createdBy !== userID)
      throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
    return;
  }
  const [integration] = await tx.execute<{ id: string }>(expression`
    SELECT c.id FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id AND p.delivery_queue_change_id=c.id
    WHERE c.id=${ws.changeID} AND c.state='active' AND c.cancel_requested_at IS NULL AND c.created_by=${userID} AND c.session_state='committed'`);
  await (integration
    ? projectAuthorityIn(tx, userID, ws.projectID)
    : workspaceWriteAuthorityIn(tx, workspaceID, userID));
}

async function authorizeIsolatedScopeIn(
  tx: DbExecutor,
  opts: {
    kind: IsolatedKind;
    projectID: string;
    ownerID: string;
    promotionID: string | null;
    userID: string;
    attemptID: string;
    revision?: string | undefined;
  },
): Promise<{ revision: string; repository: string; actorTemplatePath: string }> {
  const { kind, projectID, ownerID, promotionID, userID, attemptID } = opts;
  await (kind === "publication" ? projectDevelopmentAuthorityIn : projectAuthorityIn)(
    tx,
    userID,
    projectID,
  );
  type Scope = { revision: string; repository: string; actorTemplatePath: string };
  if (kind === "verification") {
    const [row] = await tx.execute<Scope>(expression`
      SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath", v.commit_sha AS revision
      FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL
        JOIN kabiro.project p ON p.id=c.project_id JOIN kabiro.verification v ON v.change_id=c.id AND v.id=${ownerID}
      WHERE c.project_id=${projectID} AND c.state='active' AND c.cancel_requested_at IS NULL AND c.session_state IS DISTINCT FROM 'stopped'
        AND v.created_by=${userID} AND v.state IN ('pending','runner-starting','running') AND v.action_run_id IS NOT NULL
        AND (v.meta->>'runnerUuid') IS NOT NULL AND (v.meta->>'runnerToken') IS NOT NULL AND (v.meta->>'runnerJobHandle') IS NOT NULL
        AND (v.runtime_attempt_id IS NULL OR v.runtime_attempt_id=${attemptID})`);
    if (!row)
      throw new CommandError("conflict", "Current exact native Verification authority is required");
    return row;
  }
  if (kind === "publication") {
    const [row] = await tx.execute<Scope>(expression`
      SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath", r.commit_sha AS revision
      FROM kabiro.project_release r JOIN kabiro.project p ON p.id=r.project_id
      WHERE (r.id=${ownerID} OR r.attempt_id=${ownerID}) AND r.attempt_id IS NOT NULL AND r.project_id=${projectID}
        AND r.created_by=${userID} AND r.state='running' AND r.attempt_state='running' AND r.run_id IS NOT NULL
        AND r.runner_uuid IS NOT NULL AND r.runner_token IS NOT NULL AND r.job_handle IS NOT NULL AND r.version IS NOT NULL
        AND (r.runtime_attempt_id IS NULL OR r.runtime_attempt_id=${attemptID})`);
    if (!row)
      throw new CommandError("conflict", "Current exact native publication job is required");
    return row;
  }
  if (promotionID) {
    const [row] = await tx.execute<Scope>(expression`
      SELECT p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath", c.staging_promotion->>'commitSha' AS revision
      FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL JOIN kabiro.project p ON p.id=c.project_id
      WHERE c.project_id=${projectID} AND c.staging_promotion->>'id'=${promotionID}
        AND c.meta->'merge'->>'state'='succeeded' AND c.meta->'merge'->>'commitSha'=c.staging_promotion->>'commitSha'
        AND (((c.staging_promotion->>'state') IN ('pending','starting') AND c.state='delivering' AND c.cancel_requested_at IS NULL)
          OR (c.staging_promotion->>'state'='succeeded' AND c.state='delivered' AND p.staging_attempt_id=${attemptID}))
        AND ((${ownerID === promotionID} AND (c.staging_promotion->>'replacementRuntimeAttemptId') IS NULL)
          OR c.staging_promotion->>'replacementRuntimeAttemptId'=${attemptID})`);
    if (!row)
      throw new CommandError(
        "conflict",
        "Current approved exact-commit native promotion is required",
      );
    return row;
  }
  const [proj] = await tx.execute<{
    repository: string;
    branch: string;
    actorTemplatePath: string;
  }>(expression`
    SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath"
    FROM kabiro.project WHERE id=${projectID}`);
  if (!proj) throw new CommandError("not-found", "Project not found");
  const revision = opts.revision ?? (await resolveRepositoryRevision(proj.repository, proj.branch));
  return { revision, repository: proj.repository, actorTemplatePath: proj.actorTemplatePath };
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
    changeID?: string,
    selectedID?: string,
  ): Promise<string> {
    if (!selectedID)
      return changeID
        ? ticketWorkspaceIdentity(changeID).workspaceID
        : personalWorkspaceIdentity(projectID, userID).workspaceID;
    if (changeID)
      throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Change");
    const sel = await database.db.transaction((tx) =>
      workspaceWriteAuthorityIn(tx, selectedID, userID),
    );
    if (sel.kind !== "personal" || sel.projectID !== projectID || !sel.ownerID)
      throw new CommandError("not-found", "Personal Workspace not found");
    return selectedID;
  }

  async function linkIsolatedOwnerIn(
    tx: DbExecutor,
    o: {
      kind: IsolatedKind;
      projectID: string;
      ownerID: string;
      promotionID: string | null;
      attemptID: string;
    },
  ) {
    if (o.kind === "verification") {
      const [bound] = await tx.execute<{ changeId: string }>(expression`
        UPDATE kabiro.verification SET runtime_attempt_id=${o.attemptID}, state='runner-starting', updated_at=now()
        WHERE id=${o.ownerID} AND runtime_attempt_id IS NULL AND state IN ('pending','runner-starting','running')
        RETURNING change_id AS "changeId"`);
      if (!bound) throw new CommandError("conflict", "Verification is no longer active");
      return notifyChangeById(tx, bound.changeId);
    }
    if (o.kind === "publication") {
      const [linked] = await tx.execute<{ id: string }>(expression`
        UPDATE kabiro.project_release SET runtime_attempt_id=${o.attemptID}, attempt_updated_at=now()
        WHERE attempt_id IS NOT NULL AND (id=${o.ownerID} OR attempt_id=${o.ownerID})
          AND runtime_attempt_id IS NULL AND attempt_state='running' RETURNING id`);
      if (!linked) throw new Error("Publication execution owner changed before binding");
      return notifyInvalidation(tx, [
        { projectId: o.projectID, scope: "system" },
        { projectId: o.projectID, scope: "releases" },
      ]);
    }
    if (o.promotionID) {
      const [linked] = await tx.execute<{ id: string }>(expression`
        UPDATE kabiro.change
        SET staging_promotion = staging_promotion || jsonb_build_object('replacementRuntimeAttemptId', ${o.attemptID}::text, 'state', 'starting', 'updatedAt', now())
        WHERE project_id=${o.projectID} AND staging_promotion->>'id'=${o.promotionID}
          AND (staging_promotion->>'replacementRuntimeAttemptId') IS NULL AND staging_promotion->>'state'='pending' RETURNING id`);
      if (!linked) throw new Error("Promotion execution owner changed before binding");
      return notifyChangeById(tx, linked.id, { releases: true });
    }
    const [linked] = await tx.execute<{ id: string }>(expression`
      UPDATE kabiro.project SET staging_attempt_id = ${o.attemptID}, updated_at = now()
      WHERE id=${o.projectID}
        AND (staging_attempt_id IS NULL
          OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt p WHERE p.id=staging_attempt_id AND p.state='stopped'))
      RETURNING id`);
    if (!linked) throw new Error("Staging Preview changed before binding");
    return notifyInvalidation(tx, { projectId: o.projectID, scope: "lifecycle" });
  }

  /** Shared provisioning tail for both Workspace and Isolated attempts. */
  async function finalizeAndRun(opts: {
    db: DbExecutor;
    projectID: string;
    attemptID: string;
    generation: number;
    revision: string;
    userID: string;
    selected: SubstrateInstallationConfiguration;
    nativeProject: SubstrateProjectTemplate;
    projectTemplate: FrozenProjectTemplate;
    envRow: NonNullable<RuntimeAttemptSpec["environment"]>;
    contract: SystemContract | null;
    prior: AttemptRow | undefined;
    tagScope: EnvScope | null;
    specExtra?: Partial<RuntimeAttemptSpec>;
    ownerColumns: {
      workspaceID?: string | null;
      changeID?: string | null;
      verificationID?: string | null;
      isolatedOwnerID?: string | null;
      isolatedKind?: IsolatedKind | null;
    };
    beforeInsertInTx?: (tx: DbExecutor) => Promise<void>;
    afterInsertInTx?: (tx: DbExecutor) => Promise<void>;
  }): Promise<string> {
    const template = renderBoundSubstrateTemplate({
      projectID: opts.projectID,
      config: opts.selected,
      secret,
      nativeProject: opts.nativeProject,
    });
    const atespace = projectAtespaceName(opts.projectID);
    const templateName = opts.prior?.templateName ?? template.metadata.name;
    const sourceTagName =
      opts.prior?.sourceTagName ??
      (opts.tagScope
        ? ((
            await resolveProjectBaseTag(
              lifecycle.editor,
              atespace,
              templateName,
              opts.envRow.version,
              undefined,
              opts.tagScope,
            )
          )?.name ?? null)
        : null);
    if (!opts.prior) {
      const resources = substrateResourceReservation(opts.selected);
      const declaredApps =
        opts.contract?.apps.map((a) => declaredAppName(a.id, opts.contract?.primaryApp)) ?? [];
      const spec: RuntimeAttemptSpec = {
        connectorURL: opts.selected.connectorURL,
        ...(opts.selected.publicOrigin ? { publicOrigin: opts.selected.publicOrigin } : {}),
        egressHosts: opts.selected.egressHosts,
        ...(opts.selected.openRegistryEgress !== undefined
          ? { openRegistryEgress: opts.selected.openRegistryEgress }
          : {}),
        workerSelector: opts.selected.workerSelector,
        environment: opts.envRow,
        projectTemplate: opts.projectTemplate,
        systemContract: (opts.contract as Record<string, unknown> | null) ?? null,
        ...opts.specExtra,
      };
      await database.db.transaction(async (tx) => {
        await opts.beforeInsertInTx?.(tx);
        await admitComputeIn(tx, opts.projectID, resources);
        if (opts.ownerColumns.changeID)
          await assertUntrashedChangeTicketIn(tx, opts.ownerColumns.changeID);
        await tx.execute(expression`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, workspace_id, verification_id, isolated_owner_id, isolated_kind,
            change_id, declared_apps, generation, revision, state, created_by,
            atespace, actor_name, template_name, source_tag_name, cpu_milli, memory_mib, spec)
          VALUES(
            ${opts.attemptID}, ${opts.projectID}, ${opts.ownerColumns.workspaceID ?? null},
            ${opts.ownerColumns.verificationID ?? null}, ${opts.ownerColumns.isolatedOwnerID ?? null},
            ${opts.ownerColumns.isolatedKind ?? null}, ${opts.ownerColumns.changeID ?? null},
            ${JSON.stringify(declaredApps)}::text::jsonb, ${opts.generation}, ${opts.revision},
            'starting', ${opts.userID}, ${atespace}, ${actorNameForAttempt(opts.attemptID)},
            ${templateName}, ${sourceTagName}, ${resources.cpuMilli}, ${resources.memoryMiB},
            ${JSON.stringify(spec)}::text::jsonb)`);
        await notifyRuntimeAttemptById(tx, opts.attemptID);
        await opts.afterInsertInTx?.(tx);
      });
    }
    return lifecycle.ensureRunning(
      opts.db,
      await lifecycle.loadAttempt(opts.db, opts.attemptID),
      template,
    );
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
        systemContract: (prior.spec.systemContract as SystemContract | null) ?? null,
        projectTemplate: prior.spec.projectTemplate,
        nativeProject: parseVerifiedProjectTemplate(prior.spec.projectTemplate, path, true),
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
            AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt WHERE workspace_id=${workspaceID})
          RETURNING id`);
        if (updated) [revision, startup] = [latestRev, latestCfg];
      }
    }
    if (!startup.actorTemplate)
      throw new CommandError("invalid", `Saved ${path} is required for Workspace Start`);
    return {
      revision,
      systemContract: startup.systemContract,
      projectTemplate: startup.actorTemplate,
      nativeProject: parseVerifiedProjectTemplate(startup.actorTemplate, path, true),
    };
  }

  async function resolveWorkspaceGeneration(
    db: DbExecutor,
    projectID: string,
    workspaceID: string,
    userID: string,
    changeID: string | undefined,
    recordStart: RecordStart | undefined,
    sourceOnly: boolean,
  ) {
    const [[latestID], projectPolicy, [workspace]] = await Promise.all([
      db.execute<{ id: string }>(
        expression`SELECT id FROM kabiro.runtime_attempt WHERE workspace_id=${workspaceID} ORDER BY generation DESC LIMIT 1`,
      ),
      policyIn(db, projectID),
      db.execute<WorkspaceRow>(expression`
        SELECT owner_user_id AS owner, change_id AS "changeID", source_branch AS branch,
          source_revision AS "sourceRevision", kind FROM kabiro.development_workspace WHERE id=${workspaceID}`),
    ]);
    if (workspace && (changeID ? workspace.changeID !== changeID : !workspace.owner))
      throw new CommandError("conflict", "Retained Workspace is never converted or adopted");

    let startRecorded = false;
    await database.db.transaction(async (tx) => {
      if (!workspace) {
        await (changeID ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
          tx,
          userID,
          projectID,
        );
        return;
      }
      await authorizeWorkspaceStartIn(tx, workspaceID, projectID, userID, sourceOnly);
      if (recordStart) {
        await recordStart(tx, workspaceID);
        startRecorded = true;
      }
    });

    const latest = latestID
      ? ((await lifecycle.findAttempt(db, latestID.id)) ?? undefined)
      : undefined;
    let prior = latest;
    let generation = latest?.generation ?? 1;
    const replaceableFailed =
      !sourceOnly &&
      latest?.state === "failed" &&
      (latest.readyAt === null || workspace?.kind === "personal") &&
      latest.actorUID !== null;
    if (latest && (replaceableFailed || latest.state === "stopped")) {
      if (replaceableFailed) await lifecycle.stopIn(db, latest);
      generation++;
      prior = undefined;
    }
    return { workspace, projectPolicy, prior, generation, startRecorded };
  }

  async function provisionWorkspaceIn(
    db: DbExecutor,
    projectID: string,
    workspaceID: string,
    userID: string,
    changeID: string | undefined,
    recordStart: RecordStart | undefined,
    sourceOnly: boolean,
  ): Promise<string> {
    const { workspace, projectPolicy, prior, generation, startRecorded } =
      await resolveWorkspaceGeneration(
        db,
        projectID,
        workspaceID,
        userID,
        changeID,
        recordStart,
        sourceOnly,
      );
    if (prior && prior.actorUID !== null) return lifecycle.ensureRunning(db, prior);

    const attemptID = runtimeIdentity(workspaceID, generation).attemptID;
    const selected = applyProjectExecutionPolicy(installation, projectPolicy.effective, {
      applyTier: true,
      oomStepFrom:
        generation > 1 ? await previousCrashedOomResources(db, workspaceID, "workspace") : null,
    });
    const [[ticket], [proj], envRow] = await Promise.all([
      changeID
        ? db.execute<{ id: string; revision: string; branch: string }>(expression`
            SELECT c.ticket_id AS id, COALESCE(c.head_sha, c.base_sha) AS revision, c.branch_name AS branch
            FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
            WHERE c.id=${changeID} AND c.project_id=${projectID}
              AND (c.state IN ('active','failed') OR (c.state='starting' AND c.runtime_attempt_id IS NOT NULL))
              AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL`)
        : Promise.resolve([]),
      db.execute<{ repository: string; branch: string; actorTemplatePath: string }>(expression`
        SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath"
        FROM kabiro.project WHERE id=${projectID}`),
      prior?.spec?.environment
        ? Promise.resolve(prior.spec.environment)
        : readProjectEnvironmentIn(db, projectID, "development").then((e) => ({
            environment: "development" as const,
            version: e?.version ?? 0,
            secretKey: e?.secretKey ?? null,
          })),
    ]);
    if (changeID && !ticket)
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
      workspaceID,
      proj.repository,
      branch,
      initialRev,
      prior?.spec?.projectTemplate?.path ?? proj.actorTemplatePath,
    );
    const isTicket = Boolean(ticket && changeID);
    const linkedChange = workspace?.changeID ?? changeID ?? null;
    return finalizeAndRun({
      db,
      projectID,
      attemptID,
      generation,
      revision: startup.revision,
      userID,
      selected,
      nativeProject: startup.nativeProject,
      projectTemplate: startup.projectTemplate,
      envRow,
      contract: startup.systemContract,
      prior,
      tagScope: "development",
      specExtra: { branch },
      ownerColumns: { workspaceID, changeID: linkedChange },
      beforeInsertInTx: async (tx) => {
        if (!workspace) {
          await tx.execute(expression`
            INSERT INTO kabiro.development_workspace(
              id, project_id, kind, ticket_id, change_id, owner_user_id, source_branch, source_revision, created_by)
            VALUES(
              ${workspaceID}, ${projectID}, ${isTicket ? "ticket" : "personal"},
              ${isTicket ? (ticket?.id ?? null) : null}, ${isTicket ? (changeID ?? null) : null},
              ${isTicket ? null : userID}, ${branch}, ${startup.revision}, ${userID})
            ON CONFLICT DO NOTHING`);
        }
      },
      afterInsertInTx: async (tx) => {
        if (linkedChange) {
          const [updated] = await tx.execute<{ id: string }>(expression`
            UPDATE kabiro.change SET runtime_attempt_id=${attemptID}, state='starting', failure=NULL, version=version+1
            WHERE id=${linkedChange} AND cancel_requested_at IS NULL AND state NOT IN ('cancelling','cancelled','delivered')
            RETURNING id`);
          if (!updated) throw new CommandError("conflict", "Change is no longer startable");
          await notifyChangeById(tx, linkedChange);
        }
        if (recordStart && !startRecorded) await recordStart(tx, workspaceID);
      },
    });
  }

  async function resolveExistingStagingIn(
    db: DbExecutor,
    projectID: string,
  ): Promise<string | null> {
    const [proj] = await db.execute<{ stagingAttemptId: string | null }>(
      expression`SELECT staging_attempt_id AS "stagingAttemptId" FROM kabiro.project WHERE id=${projectID}`,
    );
    if (!proj?.stagingAttemptId) return null;
    const cur = await lifecycle.findAttempt(db, proj.stagingAttemptId);
    if (!cur) throw new Error("Staging must use its original native execution identity");
    if (cur.state === "failed" && cur.oomCrashed) {
      await lifecycle.stopIn(db, cur);
      return null;
    }
    const uncreated = cur.state === "starting" && cur.actorUID === null;
    return cur.state === "stopped" || uncreated ? null : proj.stagingAttemptId;
  }

  async function isIsolatedReplaceable(
    db: DbExecutor,
    kind: IsolatedKind,
    ownerID: string,
    promotionID: string | null,
    previous: AttemptRow,
  ): Promise<boolean> {
    if (kind === "staging") return !promotionID && previous.state === "stopped";
    if (kind !== "verification") return false;
    return (
      (
        await db.execute(expression`
          SELECT v.id FROM kabiro.verification v JOIN kabiro.runtime_attempt a ON a.id=${previous.id}
          WHERE v.id=${ownerID} AND v.runtime_attempt_id IS NULL AND v.state='pending'
            AND a.verification_id=v.id AND a.state='stopped'
            AND v.meta->>'retryablePredecessorAttemptId'=${previous.id}`)
      ).length > 0
    );
  }

  async function loadIsolatedAssets(
    db: DbExecutor,
    kind: IsolatedKind,
    projectID: string,
    priorSpec: RuntimeAttemptSpec | null,
    scope: { revision: string; repository: string; actorTemplatePath: string },
  ) {
    const envName: EnvScope | null =
      kind === "verification" ? "development" : kind === "staging" ? "main-preview" : null;
    const [envRow, projectTemplate, contract] = await Promise.all([
      priorSpec?.environment
        ? Promise.resolve(priorSpec.environment)
        : envName
          ? readProjectEnvironmentIn(db, projectID, envName).then((e) => ({
              environment: envName,
              version: e?.version ?? 0,
              secretKey: e?.secretKey ?? null,
            }))
          : Promise.resolve({ environment: "development" as const, version: 0, secretKey: null }),
      priorSpec?.projectTemplate
        ? Promise.resolve(priorSpec.projectTemplate)
        : (async (): Promise<FrozenProjectTemplate> => {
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
      kind === "staging" && readContract
        ? readContract(scope.repository, scope.revision)
        : Promise.resolve((priorSpec?.systemContract as SystemContract | null | undefined) ?? null),
    ]);
    return { envRow, projectTemplate, contract };
  }

  async function resolveIsolatedGeneration(
    db: DbExecutor,
    kind: IsolatedKind,
    projectID: string,
    ownerID: string,
    promotionID: string | null,
  ) {
    const [prevID] = await db.execute<{ id: string }>(expression`
      SELECT id FROM kabiro.runtime_attempt
      WHERE isolated_kind=${kind}
        AND ${kind === "verification" ? expression`verification_id=${ownerID}` : expression`isolated_owner_id=${ownerID} AND project_id=${projectID}`}
      ORDER BY generation DESC LIMIT 1`);
    const previous = prevID
      ? ((await lifecycle.findAttempt(db, prevID.id)) ?? undefined)
      : undefined;
    const replaced = previous
      ? await isIsolatedReplaceable(db, kind, ownerID, promotionID, previous)
      : false;
    const prior = replaced ? undefined : previous;
    const generation = prior ? prior.generation : (previous?.generation ?? 0) + 1;
    const selected = applyProjectExecutionPolicy(
      installation,
      (await policyIn(db, projectID)).effective,
      {
        applyTier: kind === "verification" || kind === "staging",
        ...(kind === "staging" ? { kind: "preview" as const } : {}),
        oomStepFrom: replaced ? await previousCrashedOomResources(db, ownerID, kind) : null,
      },
    );
    return {
      prior,
      generation,
      attemptID: runtimeIdentity(ownerID, generation).attemptID,
      selected,
    };
  }

  async function provisionIsolatedIn(
    db: DbExecutor,
    kind: IsolatedKind,
    projectID: string,
    ownerID: string,
    userID: string,
    promotionID: string | null,
    explicitRevision?: string,
  ): Promise<string> {
    if (kind === "staging" && !promotionID) {
      const reused = await resolveExistingStagingIn(db, projectID);
      if (reused) return reused;
    }

    const { prior, generation, attemptID, selected } = await resolveIsolatedGeneration(
      db,
      kind,
      projectID,
      ownerID,
      promotionID,
    );
    const scope = await database.db.transaction((tx) =>
      authorizeIsolatedScopeIn(tx, {
        kind,
        projectID,
        ownerID,
        promotionID,
        userID,
        attemptID,
        revision: explicitRevision,
      }),
    );
    if (kind === "verification" || kind === "publication")
      new URL(substrateRepositoryCloneURL(scope.repository, selected));

    const { envRow, projectTemplate, contract } = await loadIsolatedAssets(
      db,
      kind,
      projectID,
      prior?.spec ?? null,
      scope,
    );
    return finalizeAndRun({
      db,
      projectID,
      attemptID,
      generation,
      revision: scope.revision,
      userID,
      selected,
      nativeProject: parseVerifiedProjectTemplate(projectTemplate, scope.actorTemplatePath, false),
      projectTemplate,
      envRow,
      contract,
      prior,
      tagScope: kind === "staging" ? "main-preview" : null,
      ...(promotionID ? { specExtra: { promotionID } } : {}),
      ownerColumns: {
        verificationID: kind === "verification" ? ownerID : null,
        isolatedOwnerID: kind === "verification" ? null : ownerID,
        isolatedKind: kind,
      },
      afterInsertInTx: (tx) =>
        linkIsolatedOwnerIn(tx, { kind, projectID, ownerID, promotionID, attemptID }),
    });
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
      provisionIsolatedIn(
        db,
        input.kind,
        input.projectID,
        input.ownerID,
        input.userID,
        input.promotionID ?? null,
        input.revision,
      ),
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
        provisionWorkspaceIn(
          db,
          input.projectID,
          workspaceID,
          input.userID,
          input.changeID,
          input.recordStart,
          Boolean(input.sourceOnly),
        ),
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
    async recoverAll() {
      await lifecycle.recoverAll(async (row) => {
        if (!row.isolatedKind || !row.isolatedOwnerID) return;
        const [ownerRow] = await database.db.execute<{ createdBy: string }>(
          expression`SELECT created_by AS "createdBy" FROM kabiro.runtime_attempt WHERE id=${row.id}`,
        );
        if (!ownerRow) return;
        await startIsolated({
          kind: row.isolatedKind,
          projectID: row.projectID,
          ownerID: row.isolatedOwnerID,
          userID: ownerRow.createdBy,
          promotionID: row.spec?.promotionID ?? null,
        });
      });
    },
  };
}
