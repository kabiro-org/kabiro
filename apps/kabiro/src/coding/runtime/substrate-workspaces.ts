import { sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { runtimeIdentity } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import type { NativeTagRef, SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { type CodingRuntimeShutdown, createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import type { IdlePreemptHandler } from "./idle";
import { createSubstrateExecution } from "./substrate";
import {
  applyActorEdgeConfiguration,
  applyProjectExecutionPolicy,
  configuredSubstrateInstallation,
  createSubstrateControls,
  ensureSubstrateResources,
  type FrozenProjectTemplate,
  type ProjectConfigurationReader,
  previousCrashedOomResources,
  projectAtespaceName,
  readProjectEnvironmentIn,
  renderBoundSubstrateTemplate,
  resolveProjectBaseTag,
  retainedSubstrateConfiguration,
  type SubstrateDatabase,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
  substrateWorkspaceGrantIn,
} from "./substrate-configuration";
import { trackNativeOperation } from "./substrate-resources";
import {
  declaredAppName,
  parseVerifiedProjectTemplate,
  type PreauthorizedSubstrateGrant,
  type SubstrateConfiguration,
  type SubstrateExecutionConfig,
  substrateTemplateSHA256,
} from "./substrate-template";

export {
  applyActorEdgeConfiguration,
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
};

type OwnerScope = "workspace" | "isolated" | "verification";
type ProvisionIntentBase = {
  configuration: SubstrateWorkspaceConfiguration;
  templateName?: string;
  templateSHA256?: string;
  projectTemplate?: FrozenProjectTemplate;
};
export type SavedProvisionRow<Intent extends ProvisionIntentBase> = {
  ownerId: string;
  kind: string;
  projectId: string;
  generation: number;
  runtimeAttemptId: string;
  state: string;
  actorUid: string | null;
  intent: Intent;
  retained: SubstrateWorkspaceConfiguration;
};
export type RawProvisionRow<Intent extends ProvisionIntentBase> = {
  id: string;
  ownerId: string | null;
  kind: string | null;
  projectId: string;
  generation: number;
  state: string;
  actorUid: string | null;
  intent: Intent | null;
};

const PROVISION_SELECT = expression`
  SELECT id, COALESCE(workspace_id, verification_id, isolated_owner_id) AS "ownerId",
    isolated_kind AS kind, project_id AS "projectId", generation::int AS generation,
    state, actor_uid AS "actorUid", provision_intent AS intent
  FROM kabiro.runtime_attempt WHERE provision_intent IS NOT NULL AND `;

const SCOPE_META: Record<OwnerScope, { recoverLabel: string; ignoreCommandError: boolean }> = {
  workspace: { recoverLabel: "Workspace recovery skipped an attempt", ignoreCommandError: true },
  isolated: {
    recoverLabel: "Isolated runtime recovery skipped an attempt",
    ignoreCommandError: false,
  },
  verification: {
    recoverLabel: "Verification recovery skipped an attempt",
    ignoreCommandError: false,
  },
};

const intentTemplateName = (i: Pick<ProvisionIntentBase, "templateName" | "templateSHA256">) =>
  i.templateName ?? (i.templateSHA256 ? `tpl-${i.templateSHA256.slice(0, 16)}` : "runtime");

export function createSubstrateOwner<
  Intent extends ProvisionIntentBase,
  Bound extends SubstrateExecutionConfig,
>(opts: {
  database: SubstrateDatabase;
  hub: RuntimeHub;
  secret: string;
  input: SubstrateWorkspaceConfiguration;
  scope: OwnerScope;
  editorCall?: SubstrateCall | undefined;
  provisionerCall?: SubstrateCall | undefined;
  preemptIdle?: IdlePreemptHandler | undefined;
  shutdownCoding: CodingRuntimeShutdown;
  bindExtra: (row: SavedProvisionRow<Intent>) => Record<string, unknown>;
  recoverRow?: (
    row: SavedProvisionRow<Intent>,
    runtime: ReturnType<typeof createSubstrateExecution>,
  ) => Promise<void>;
}) {
  const { config, editor, owner } = createSubstrateControls(
    opts.input,
    opts.editorCall,
    opts.provisionerCall,
  );
  const { database, hub, secret, shutdownCoding, scope } = opts;
  const meta = SCOPE_META[scope];

  const toRow = (raw: RawProvisionRow<Intent>): SavedProvisionRow<Intent> | undefined =>
    raw.ownerId && raw.intent
      ? {
          ownerId: raw.ownerId,
          kind: raw.kind ?? "workspace",
          projectId: raw.projectId,
          generation: raw.generation,
          runtimeAttemptId: raw.id,
          state: raw.state,
          actorUid: raw.actorUid,
          intent: raw.intent,
          retained: retainedSubstrateConfiguration(config, raw.intent.configuration),
        }
      : undefined;

  const execution = (row: SavedProvisionRow<Intent>) => {
    const {
      provisioner: _1,
      editorPrincipal: _2,
      workloadImage: _3,
      kabiroCAFile: _4,
      browserResources: _5,
      publicOrigin: _6,
      ...cfg
    } = row.retained;
    return createSubstrateExecution(
      database,
      hub,
      secret,
      {
        ...cfg,
        generation: row.generation,
        atespace: projectAtespaceName(row.retained.projectID),
        templateName: intentTemplateName(row.intent),
        templateSHA256: row.intent.templateSHA256 ?? "",
        ...opts.bindExtra(row),
      } as Bound,
      shutdownCoding,
      editor,
      opts.preemptIdle,
    );
  };

  const ensureResources = (
    selected: SubstrateWorkspaceConfiguration,
    template: { metadata: { name: string } } & Record<string, unknown>,
  ) =>
    ensureSubstrateResources({
      atespace: projectAtespaceName(selected.projectID),
      projectID: selected.projectID,
      editorPrincipal: selected.editorPrincipal,
      template,
      editor,
      owner,
    });

  const forAttempt = async (attemptID: string, db: DbExecutor = database.db) => {
    const scopeSQL =
      scope === "workspace"
        ? expression`workspace_id IS NOT NULL`
        : scope === "verification"
          ? expression`isolated_kind='verification' AND verification_id IS NOT NULL AND workspace_id IS NULL`
          : expression`workspace_id IS NULL AND change_id IS NULL AND isolated_kind IN ('staging','publication')`;
    const [raw] = await db.execute<RawProvisionRow<Intent>>(
      expression`${PROVISION_SELECT}id=${attemptID} AND project_id=${config.projectID} AND ${scopeSQL}`,
    );
    const row = raw ? toRow(raw) : undefined;
    return row ? execution(row) : undefined;
  };

  const recover = async () => {
    const filter =
      scope === "workspace"
        ? expression`workspace_id IS NOT NULL AND atespace IS NOT NULL AND deleted_at IS NULL
            AND (state NOT IN ('stopped','failed') OR (state='failed' AND ready_at IS NULL AND failure IS NOT NULL))
            ORDER BY created_at, id`
        : scope === "verification"
          ? expression`isolated_kind='verification' AND state IN ('starting','ready')`
          : expression`atespace IS NOT NULL AND deleted_at IS NULL
              AND isolated_kind IN ('staging','publication') AND state IN ('starting','ready')`;
    const rows = await database.db.execute<RawProvisionRow<Intent>>(
      expression`${PROVISION_SELECT}project_id=${config.projectID} AND ${filter}`,
    );
    await runBounded(rows, 8, async (raw) => {
      try {
        const row = toRow(raw);
        if (!row) return;
        const rt = execution(row);
        await (opts.recoverRow ? opts.recoverRow(row, rt) : rt.recover());
      } catch (cause) {
        if (!meta.ignoreCommandError || !(cause instanceof CommandError))
          reportFailure(meta.recoverLabel)(cause);
      }
    });
  };

  return { config, editor, owner, toRow, execution, ensureResources, forAttempt, recover };
}

type WorkspaceIntent = {
  configuration: SubstrateWorkspaceConfiguration;
  revision: string;
  repositoryURL: string;
  branch: string;
  actorTemplatePath: string;
  projectTemplate: FrozenProjectTemplate;
  templateName?: string;
  templateSHA256: string;
  environment: { version: number; secretKey: string | null };
  systemContract: SystemContract | null;
  sourceTag?: NativeTagRef | undefined;
};
type WorkspaceRecord = {
  owner: string | null;
  changeID: string | null;
  branch: string;
  sourceRevision: string;
  kind: "personal" | "ticket";
};
type RecordStart = (tx: DbExecutor, workspaceID: string) => Promise<void>;

async function resolveWorkspaceTarget(
  database: ReturnType<typeof createDatabase>,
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
  if (selectedID !== personalWorkspaceIdentity(projectID, sel.ownerID).workspaceID)
    throw new CommandError(
      "conflict",
      "Personal Workspace identity differs from its retained owner",
    );
  return selectedID;
}

export function createSubstrateWorkspaces(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateWorkspaceConfiguration,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
  readConfiguration?: ProjectConfigurationReader,
  shutdownCoding = createCodingRuntimeShutdown(database, hub),
  preemptIdle?: IdlePreemptHandler,
) {
  const runtime = createSubstrateOwner<WorkspaceIntent, SubstrateConfiguration>({
    database,
    hub,
    secret,
    input,
    scope: "workspace",
    editorCall,
    provisionerCall,
    preemptIdle,
    shutdownCoding,
    bindExtra: (row) => ({
      workspaceID: row.ownerId,
      environment: row.intent.environment,
      ...(row.intent.sourceTag ? { sourceTag: row.intent.sourceTag } : {}),
      declaredApps:
        row.intent.systemContract?.apps.map((a) =>
          declaredAppName(a.id, row.intent.systemContract?.primaryApp),
        ) ?? [],
    }),
  });
  const { config, editor } = runtime;

  async function resolveStartupConfig(
    db: DbExecutor,
    workspace: WorkspaceRecord | undefined,
    prior: SavedProvisionRow<WorkspaceIntent> | undefined,
    workspaceID: string,
    repository: string,
    branch: string,
    initialRevision: string,
    path: string,
  ) {
    if (prior)
      return {
        revision: initialRevision,
        systemContract: prior.intent.systemContract,
        projectTemplate: prior.intent.projectTemplate,
        nativeProject: parseVerifiedProjectTemplate(prior.intent.projectTemplate, path, true),
      };
    if (!readConfiguration)
      throw new Error("Native Workspace requires the normal Project configuration reader");
    let revision = initialRevision;
    let startup = await readConfiguration(repository, revision, path);
    if (!startup.actorTemplate && workspace && !workspace.changeID) {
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

  async function resolveGeneration(
    db: DbExecutor,
    workspaceID: string,
    userID: string,
    changeID: string | undefined,
    recordStart: RecordStart | undefined,
    sourceOnly: boolean,
  ) {
    const [[latest], projectPolicy, [workspace]] = await Promise.all([
      db.execute<
        RawProvisionRow<WorkspaceIntent> & { readyAt: Date | null; deletedAt: Date | null }
      >(
        expression`SELECT id, workspace_id AS "ownerId", isolated_kind AS kind, project_id AS "projectId",
          generation::int AS generation, state, actor_uid AS "actorUid", provision_intent AS intent,
          ready_at AS "readyAt", deleted_at AS "deletedAt"
          FROM kabiro.runtime_attempt WHERE workspace_id=${workspaceID} AND provision_intent IS NOT NULL
          ORDER BY generation DESC LIMIT 1`,
      ),
      policyIn(db, config.projectID),
      db.execute<WorkspaceRecord>(expression`
        SELECT owner_user_id AS owner, change_id AS "changeID", source_branch AS branch,
          source_revision AS "sourceRevision", kind FROM kabiro.development_workspace WHERE id=${workspaceID}`),
    ]);
    const latestRow = latest ? runtime.toRow(latest) : undefined;
    const projectID = latestRow?.retained.projectID ?? config.projectID;
    if (workspace && (changeID ? workspace.changeID !== changeID : !workspace.owner))
      throw new CommandError("conflict", "Retained Workspace is never converted or adopted");

    let startRecorded = false;
    let grant: PreauthorizedSubstrateGrant | undefined;
    await database.db.transaction(async (tx) => {
      if (!workspace)
        return (changeID ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
          tx,
          userID,
          projectID,
        );
      const ws = await substrateWorkspaceGrantIn(tx, workspaceID, userID, sourceOnly);
      if (ws.projectID !== projectID)
        throw new CommandError("forbidden", "Native Workspace Project differs from its grant");
      grant = ws;
      if (recordStart) {
        await recordStart(tx, workspaceID);
        startRecorded = true;
      }
    });

    let prior = latestRow;
    let generation = latestRow?.generation ?? 1;
    const replaceableFailed =
      Boolean(latestRow) &&
      !sourceOnly &&
      latest?.state === "failed" &&
      (latest.readyAt === null || workspace?.kind === "personal") &&
      latest.actorUid !== null &&
      latest.deletedAt === null;
    if (latestRow && (replaceableFailed || latestRow.state === "stopped")) {
      if (replaceableFailed)
        await trackNativeOperation(runtime.execution(latestRow).stopUnlocked(db));
      generation++;
      prior = undefined;
    }

    const selectedConfig = prior
      ? prior.retained
      : applyProjectExecutionPolicy(config, projectPolicy.effective, {
          applyTier: true,
          oomStepFrom:
            generation > 1 ? await previousCrashedOomResources(db, workspaceID, "workspace") : null,
        });
    return {
      generation,
      attemptID: runtimeIdentity(workspaceID, generation).attemptID,
      selectedConfig,
      workspace,
      prior,
      grant,
      startRecorded,
    };
  }

  async function provisionWorkspace(
    db: DbExecutor,
    workspaceID: string,
    userID: string,
    changeID: string | undefined,
    recordStart: RecordStart | undefined,
    sourceOnly: boolean,
    resolved: Awaited<ReturnType<typeof resolveGeneration>>,
  ) {
    const { generation, attemptID, selectedConfig, workspace, prior, grant, startRecorded } =
      resolved;
    const atespace = projectAtespaceName(selectedConfig.projectID);
    const [[ticket], [proj], environment] = await Promise.all([
      changeID
        ? db.execute<{ id: string; revision: string; branch: string }>(expression`
            SELECT c.ticket_id AS id, COALESCE(c.head_sha, c.base_sha) AS revision, c.branch_name AS branch
            FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
            WHERE c.id=${changeID} AND c.project_id=${selectedConfig.projectID}
              AND (c.state IN ('active','failed') OR (c.state='starting' AND c.runtime_attempt_id IS NOT NULL))
              AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL`)
        : Promise.resolve([]),
      db.execute<{ repository: string; branch: string; actorTemplatePath: string }>(expression`
        SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath"
        FROM kabiro.project WHERE id=${selectedConfig.projectID}`),
      prior?.intent.environment
        ? Promise.resolve(prior.intent.environment)
        : readProjectEnvironmentIn(db, selectedConfig.projectID, "development").then(
            (e) => e ?? { version: 0, secretKey: null },
          ),
    ]);
    if (changeID && !ticket)
      throw new CommandError("conflict", "Approved Ticket branch is not ready");
    if (!proj) throw new CommandError("not-found", "Project not found");

    const branch = workspace?.branch ?? ticket?.branch ?? proj.branch;
    const actorTemplatePath = prior?.intent.actorTemplatePath ?? proj.actorTemplatePath;
    const initialRev =
      ticket?.revision ??
      workspace?.sourceRevision ??
      (await resolveRepositoryRevision(proj.repository, proj.branch));
    const startup = await resolveStartupConfig(
      db,
      workspace,
      prior,
      workspaceID,
      proj.repository,
      branch,
      initialRev,
      actorTemplatePath,
    );
    const template = renderBoundSubstrateTemplate({
      config: selectedConfig,
      secret,
      nativeProject: startup.nativeProject,
    });
    const templateName = prior?.intent.templateName ?? template.metadata.name;
    const sourceTag =
      prior?.intent.sourceTag ??
      (await resolveProjectBaseTag(
        editor,
        atespace,
        intentTemplateName({ templateName }),
        environment.version,
      ));
    const intent: WorkspaceIntent = {
      configuration: selectedConfig,
      revision: startup.revision,
      repositoryURL: proj.repository,
      branch,
      actorTemplatePath,
      projectTemplate: startup.projectTemplate,
      templateName,
      templateSHA256: substrateTemplateSHA256(template),
      environment,
      systemContract: startup.systemContract,
      ...(sourceTag ? { sourceTag } : {}),
    };
    const row: SavedProvisionRow<WorkspaceIntent> = prior
      ? { ...prior, intent }
      : {
          ownerId: workspaceID,
          kind: "workspace",
          projectId: selectedConfig.projectID,
          generation,
          runtimeAttemptId: attemptID,
          state: "starting",
          actorUid: null,
          intent,
          retained: selectedConfig,
        };
    const isTicket = Boolean(ticket && changeID);
    const preGrant: PreauthorizedSubstrateGrant = grant
      ? { ...grant, revision: startup.revision }
      : {
          projectID: selectedConfig.projectID,
          changeID: workspace?.changeID ?? changeID ?? null,
          ownerID: isTicket ? null : userID,
          revision: startup.revision,
        };

    return runtime.execution(row).startUnlocked(db, userID, sourceOnly, preGrant, {
      provisionIntent: intent,
      beforeInsertInTx: async (tx) => {
        if (!workspace) {
          await tx.execute(expression`
            INSERT INTO kabiro.development_workspace(
              id, project_id, kind, ticket_id, change_id, owner_user_id, source_branch, source_revision, created_by)
            VALUES(
              ${workspaceID}, ${selectedConfig.projectID}, ${isTicket ? "ticket" : "personal"},
              ${isTicket ? (ticket?.id ?? null) : null}, ${isTicket ? (changeID ?? null) : null},
              ${isTicket ? null : userID}, ${branch}, ${startup.revision}, ${userID})
            ON CONFLICT DO NOTHING`);
        }
        if (!grant) await substrateWorkspaceGrantIn(tx, workspaceID, userID, sourceOnly);
      },
      afterInsertInTx: async (tx) => {
        if (recordStart && !startRecorded) await recordStart(tx, workspaceID);
      },
      beforeCreate: () => runtime.ensureResources(selectedConfig, template),
    });
  }

  return {
    forAttempt: runtime.forAttempt,
    recover: runtime.recover,
    async start(
      userID: string,
      changeID?: string,
      selectedWorkspaceID?: string,
      recordStart?: RecordStart,
      sourceOnly = false,
    ) {
      const workspaceID = await resolveWorkspaceTarget(
        database,
        config.projectID,
        userID,
        changeID,
        selectedWorkspaceID,
      );
      return withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
        const db = database.db;
        const resolved = await resolveGeneration(
          db,
          workspaceID,
          userID,
          changeID,
          recordStart,
          sourceOnly,
        );
        if (resolved.prior && resolved.prior.actorUid !== null)
          return runtime
            .execution(resolved.prior)
            .startUnlocked(db, userID, sourceOnly, resolved.grant);
        return provisionWorkspace(
          db,
          workspaceID,
          userID,
          changeID,
          recordStart,
          sourceOnly,
          resolved,
        );
      });
    },
  };
}
