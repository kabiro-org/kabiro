import type { createDatabase, DatabaseTransaction } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { runtimeIdentity } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import type { NativeTagRef, SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { type CodingRuntimeShutdown, createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { prepareRuntimeRepository, resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import type { IdlePreemptHandler } from "./idle";
import { trackNativeOperation } from "./native-lock";
import {
  createSubstrateExecution,
  type PreauthorizedSubstrateGrant,
  type SubstrateConfiguration,
  type SubstrateExecutionConfig,
  substrateTemplateSHA256,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
  withRuntimeSingleflight,
} from "./substrate";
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
} from "./substrate-configuration";
import {
  declaredAppName,
  parseVerifiedProjectTemplate,
  type renderSubstrateTemplate,
} from "./substrate-template";

export {
  applyActorEdgeConfiguration,
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
};

type SubstrateSQL = SubstrateDatabase["client"] | DatabaseTransaction;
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

const SCOPE_META: Record<
  OwnerScope,
  { savedError: string; recoverLabel: string; ignoreCommandError: boolean }
> = {
  workspace: {
    savedError: "Native provisioning configuration differs from immutable intent",
    recoverLabel: "Workspace recovery skipped an attempt",
    ignoreCommandError: true,
  },
  isolated: {
    savedError: "Native isolated identity differs from its provisioning intent",
    recoverLabel: "Isolated runtime recovery skipped an attempt",
    ignoreCommandError: false,
  },
  verification: {
    savedError: "Native Verification configuration or identity differs from saved intent",
    recoverLabel: "Verification recovery skipped an attempt",
    ignoreCommandError: false,
  },
};

const resolveIntentTemplateName = (
  intent: Pick<ProvisionIntentBase, "templateName" | "templateSHA256">,
) =>
  intent.templateName ??
  (intent.templateSHA256 ? `tpl-${intent.templateSHA256.slice(0, 16)}` : "runtime");

export const prepareNativeBeforeCreate = (opts: {
  atespace: string;
  projectID: string;
  editorPrincipal: string;
  template: ReturnType<typeof renderSubstrateTemplate>;
  editor: SubstrateCall;
  owner: SubstrateCall;
  attemptID: string;
  repository?: string | undefined;
  revision?: string | undefined;
}) =>
  Promise.all([
    ensureSubstrateResources(opts),
    ...(opts.repository?.startsWith("file://") && opts.revision
      ? [prepareRuntimeRepository(opts.attemptID, opts.repository, opts.revision)]
      : []),
  ]).then(() => {});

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
    row: { id: string; state: string; actorUid: string | null },
    runtime: ReturnType<typeof createSubstrateExecution> | undefined,
  ) => Promise<void>;
}) {
  const { config, editor, owner } = createSubstrateControls(
    opts.input,
    opts.editorCall,
    opts.provisionerCall,
  );
  const { database, hub, secret, shutdownCoding, scope } = opts;
  const meta = SCOPE_META[scope];

  const hydrate = async (
    sql: SubstrateSQL,
    where: ReturnType<SubstrateSQL>,
  ): Promise<SavedProvisionRow<Intent> | undefined> => {
    const [raw] = await sql<
      {
        id: string;
        ownerId: string | null;
        kind: string | null;
        projectId: string;
        generation: number;
        state: string;
        actorUid: string | null;
        intent: Intent | null;
      }[]
    >`SELECT id, COALESCE(workspace_id, verification_id, isolated_owner_id) AS "ownerId",
        isolated_kind AS kind, project_id AS "projectId", generation::int AS generation,
        state, actor_uid AS "actorUid", provision_intent AS intent
      FROM kabiro.runtime_attempt WHERE provision_intent IS NOT NULL AND ${where}`;
    if (!raw?.ownerId || !raw.intent) return undefined;
    return {
      ownerId: raw.ownerId,
      kind: raw.kind ?? "workspace",
      projectId: raw.projectId,
      generation: raw.generation,
      runtimeAttemptId: raw.id,
      state: raw.state,
      actorUid: raw.actorUid,
      intent: raw.intent,
      retained: retainedSubstrateConfiguration(config, raw.intent.configuration),
    };
  };

  const loadBy = async (where: ReturnType<SubstrateSQL>, sql: SubstrateSQL = database.client) => {
    const row = await hydrate(sql, where);
    if (!row) throw new Error(meta.savedError);
    return row;
  };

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
        templateName: resolveIntentTemplateName(row.intent),
        templateSHA256: row.intent.templateSHA256 ?? "",
        ...opts.bindExtra(row),
      } as Bound,
      shutdownCoding,
      editor,
      opts.preemptIdle,
    );
  };

  const forAttempt = async (attemptID: string, sql: SubstrateSQL = database.client) => {
    const scopeSQL =
      scope === "workspace"
        ? sql`workspace_id IS NOT NULL`
        : scope === "verification"
          ? sql`isolated_kind='verification' AND verification_id IS NOT NULL AND workspace_id IS NULL`
          : sql`workspace_id IS NULL AND change_id IS NULL AND isolated_kind IN ('staging','publication','learning')`;
    const row = await hydrate(
      sql,
      sql`id=${attemptID} AND project_id=${config.projectID} AND ${scopeSQL}`,
    );
    return row ? execution(row) : undefined;
  };

  const recover = async () => {
    const sql = database.client;
    const filter =
      scope === "workspace"
        ? sql`workspace_id IS NOT NULL AND atespace IS NOT NULL AND deleted_at IS NULL
            AND (state NOT IN ('stopped','failed') OR (state='failed' AND ready_at IS NULL AND failure IS NOT NULL))
            ORDER BY created_at, id`
        : scope === "verification"
          ? sql`isolated_kind='verification' AND state IN ('starting','ready')`
          : sql`atespace IS NOT NULL AND deleted_at IS NULL
              AND ((isolated_kind IN ('staging','publication','learning') AND state IN ('starting','ready'))
                OR (isolated_kind='learning' AND state='failed'))`;
    const rows = await sql<{ id: string; state: string; actorUid: string | null }[]>`
      SELECT id, state, actor_uid AS "actorUid" FROM kabiro.runtime_attempt
      WHERE project_id=${config.projectID} AND provision_intent IS NOT NULL AND ${filter}`;
    await runBounded(rows, 8, async (row) => {
      try {
        const rt = await forAttempt(row.id);
        await (opts.recoverRow ? opts.recoverRow(row, rt) : rt?.recover());
      } catch (cause) {
        if (!meta.ignoreCommandError || !(cause instanceof CommandError))
          reportFailure(meta.recoverLabel)(cause);
      }
    });
  };

  return { config, editor, owner, loadBy, execution, forAttempt, recover };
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
  kind: "personal" | "ticket";
};
type RecordStart = (sql: DatabaseTransaction, workspaceID: string) => Promise<void>;

async function resolveWorkspaceTarget(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  userID: string,
  changeID: string | undefined,
  selectedWorkspaceID: string | undefined,
): Promise<string> {
  if (!selectedWorkspaceID)
    return changeID
      ? ticketWorkspaceIdentity(changeID).workspaceID
      : personalWorkspaceIdentity(projectID, userID).workspaceID;
  if (changeID)
    throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Change");
  const sel = await database.client.begin((sql) =>
    workspaceWriteAuthorityIn(sql, selectedWorkspaceID, userID),
  );
  if (sel.kind !== "personal" || sel.projectID !== projectID || !sel.ownerID)
    throw new CommandError("not-found", "Personal Workspace not found");
  if (selectedWorkspaceID !== personalWorkspaceIdentity(projectID, sel.ownerID).workspaceID)
    throw new CommandError(
      "conflict",
      "Personal Workspace identity differs from its retained owner",
    );
  return selectedWorkspaceID;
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
        row.intent.systemContract?.apps.map((app) =>
          declaredAppName(app.id, row.intent.systemContract?.primaryApp),
        ) ?? [],
    }),
  });

  const { config, editor, owner } = runtime;
  const saved = (workspaceID: string, generation: number, sql: SubstrateSQL = database.client) =>
    runtime.loadBy(sql`workspace_id=${workspaceID} AND generation=${generation}`, sql);

  async function resolveStartupConfig(
    sql: typeof database.client,
    workspace: WorkspaceRecord | undefined,
    prior: SavedProvisionRow<WorkspaceIntent> | undefined,
    workspaceID: string,
    repository: string,
    branch: string,
    initialRevision: string,
    actorTemplatePath: string,
  ) {
    if (prior)
      return {
        revision: initialRevision,
        systemContract: prior.intent.systemContract,
        projectTemplate: prior.intent.projectTemplate,
        nativeProject: parseVerifiedProjectTemplate(
          prior.intent.projectTemplate,
          actorTemplatePath,
          true,
        ),
      };
    if (!readConfiguration)
      throw new Error("Native Workspace requires the normal Project configuration reader");
    let revision = initialRevision;
    let startup = await readConfiguration(repository, revision, actorTemplatePath);
    if (!startup.actorTemplate && workspace && !workspace.changeID) {
      const latestRev = await resolveRepositoryRevision(repository, branch).catch(() => null);
      const latestCfg =
        latestRev && latestRev !== revision
          ? await readConfiguration(repository, latestRev, actorTemplatePath).catch(() => null)
          : null;
      if (latestRev && latestCfg?.actorTemplate) {
        const [updated] = await sql<{ id: string }[]>`
          UPDATE kabiro.development_workspace SET source_revision=${latestRev}, updated_at=now()
          WHERE id=${workspaceID} AND kind='personal' AND change_id IS NULL AND source_revision=${revision}
            AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt WHERE workspace_id=${workspaceID})
          RETURNING id`;
        if (updated) [revision, startup] = [latestRev, latestCfg];
      }
    }
    if (!startup.actorTemplate)
      throw new CommandError(
        "invalid",
        `Saved ${actorTemplatePath} is required for Workspace Start`,
      );
    return {
      revision,
      systemContract: startup.systemContract,
      projectTemplate: startup.actorTemplate,
      nativeProject: parseVerifiedProjectTemplate(startup.actorTemplate, actorTemplatePath, true),
    };
  }

  async function resolveGeneration(
    sql: typeof database.client,
    workspaceID: string,
    userID: string,
    changeID: string | undefined,
    recordStart: RecordStart | undefined,
    sourceOnly: boolean,
  ) {
    const [[latest], projectPolicy, [workspace]] = await Promise.all([
      sql<
        {
          generation: number;
          state: string;
          readyAt: Date | null;
          actorUID: string | null;
          deletedAt: Date | null;
          intent: WorkspaceIntent;
        }[]
      >`SELECT generation::int AS generation, state, ready_at AS "readyAt", actor_uid AS "actorUID",
          deleted_at AS "deletedAt", provision_intent AS intent
        FROM kabiro.runtime_attempt
        WHERE workspace_id=${workspaceID} AND provision_intent IS NOT NULL
        ORDER BY generation DESC LIMIT 1`,
      policyIn(sql, config.projectID),
      sql<WorkspaceRecord[]>`
        SELECT owner_user_id AS owner, change_id AS "changeID", source_branch AS branch, kind
        FROM kabiro.development_workspace WHERE id=${workspaceID}`,
    ]);
    const projectID = latest
      ? retainedSubstrateConfiguration(config, latest.intent.configuration).projectID
      : config.projectID;
    if (workspace && (changeID ? workspace.changeID !== changeID : !workspace.owner))
      throw new CommandError("conflict", "Retained Workspace is never converted or adopted");

    let startRecorded = false;
    let grant: PreauthorizedSubstrateGrant | undefined;
    await sql.begin(async (tx) => {
      if (workspace) {
        const ws = await substrateWorkspaceGrantIn(
          database,
          tx,
          workspaceID,
          userID,
          true,
          sourceOnly,
        );
        if (ws.projectID !== projectID)
          throw new CommandError("forbidden", "Native Workspace Project differs from its grant");
        grant = ws;
        if (recordStart) {
          await recordStart(tx, workspaceID);
          startRecorded = true;
        }
      } else
        await (changeID ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
          tx,
          userID,
          projectID,
        );
    });

    let priorLatest = latest;
    let generation = latest?.generation ?? 1;
    const replaceableFailed =
      Boolean(latest) &&
      !sourceOnly &&
      latest?.state === "failed" &&
      (latest.readyAt === null || workspace?.kind === "personal") &&
      latest.actorUID !== null &&
      latest.deletedAt === null;
    if (latest && (replaceableFailed || latest.state === "stopped")) {
      if (replaceableFailed)
        await trackNativeOperation(
          runtime.execution(await saved(workspaceID, generation, sql)).stopUnlocked(sql),
        );
      generation++;
      priorLatest = undefined;
    }

    const selectedConfig = priorLatest
      ? retainedSubstrateConfiguration(config, priorLatest.intent.configuration)
      : applyProjectExecutionPolicy(config, projectPolicy.effective, {
          applyTier: true,
          oomStepFrom:
            generation > 1
              ? await previousCrashedOomResources(sql, workspaceID, "workspace")
              : null,
        });
    const prior = priorLatest ? await saved(workspaceID, generation, sql) : undefined;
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

  async function loadWorkspaceContext(
    sql: typeof database.client,
    projectID: string,
    workspaceID: string,
    changeID: string | undefined,
    hasWorkspace: boolean,
    priorEnv: WorkspaceIntent["environment"] | undefined,
  ) {
    const [[ticket], [proj], workspaceRevision, environment] = await Promise.all([
      changeID
        ? sql<{ id: string; revision: string; branch: string }[]>`
            SELECT c.ticket_id AS id, COALESCE(c.head_sha, c.base_sha) AS revision, c.branch_name AS branch
            FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
            WHERE c.id=${changeID} AND c.project_id=${projectID}
              AND (c.state IN ('active','failed') OR (c.state='starting' AND c.runtime_attempt_id IS NOT NULL))
              AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL`
        : Promise.resolve([]),
      sql<{ repository: string; branch: string; actorTemplatePath: string }[]>`
        SELECT repository_url AS repository, default_branch AS branch, actor_template_path AS "actorTemplatePath"
        FROM kabiro.project WHERE id=${projectID}`,
      hasWorkspace ? substrateWorkspaceRevisionIn(sql, workspaceID) : Promise.resolve(null),
      priorEnv
        ? Promise.resolve(priorEnv)
        : readProjectEnvironmentIn(sql, projectID, "development").then(
            (env) => env ?? { version: 0, secretKey: null },
          ),
    ]);
    if (changeID && !ticket)
      throw new CommandError("conflict", "Approved Ticket branch is not ready");
    if (!proj) throw new CommandError("not-found", "Project not found");
    return { ticket, proj, workspaceRevision, environment };
  }

  async function provisionWorkspace(
    sql: typeof database.client,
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
    const { ticket, proj, workspaceRevision, environment } = await loadWorkspaceContext(
      sql,
      selectedConfig.projectID,
      workspaceID,
      changeID,
      Boolean(workspace),
      prior?.intent.environment,
    );

    const branch = workspace?.branch ?? ticket?.branch ?? proj.branch;
    const actorTemplatePath = prior?.intent.actorTemplatePath ?? proj.actorTemplatePath;
    const startup = await resolveStartupConfig(
      sql,
      workspace,
      prior,
      workspaceID,
      proj.repository,
      branch,
      workspaceRevision ??
        ticket?.revision ??
        (await resolveRepositoryRevision(proj.repository, proj.branch)),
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
        resolveIntentTemplateName({ templateName }),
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

    const ensureWorkspaceInTx = async (tx: DatabaseTransaction) => {
      if (!workspace) {
        await tx`
          INSERT INTO kabiro.development_workspace(
            id, project_id, kind, ticket_id, change_id, owner_user_id, source_branch, source_revision, created_by)
          VALUES(
            ${workspaceID}, ${selectedConfig.projectID}, ${isTicket ? "ticket" : "personal"},
            ${isTicket ? (ticket?.id ?? null) : null}, ${isTicket ? (changeID ?? null) : null},
            ${isTicket ? null : userID}, ${branch}, ${startup.revision}, ${userID})
          ON CONFLICT DO NOTHING`;
      }
      if (!grant)
        await substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, sourceOnly);
    };

    return runtime.execution(row).startUnlocked(sql, userID, sourceOnly, preGrant, {
      provisionIntent: intent,
      beforeInsertInTx: ensureWorkspaceInTx,
      afterInsertInTx: async (tx) => {
        if (recordStart && !startRecorded) await recordStart(tx, workspaceID);
      },
      beforeCreate: () =>
        prepareNativeBeforeCreate({
          atespace,
          projectID: selectedConfig.projectID,
          editorPrincipal: selectedConfig.editorPrincipal,
          template,
          editor,
          owner,
          attemptID,
          repository: proj.repository,
          revision: startup.revision,
        }),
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
        const sql = database.client;
        const resolved = await resolveGeneration(
          sql,
          workspaceID,
          userID,
          changeID,
          recordStart,
          sourceOnly,
        );
        if (resolved.prior && resolved.prior.actorUid !== null)
          return runtime
            .execution(resolved.prior)
            .startUnlocked(sql, userID, sourceOnly, resolved.grant);
        return provisionWorkspace(
          sql,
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
