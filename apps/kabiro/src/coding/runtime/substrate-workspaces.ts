import {
  and,
  eq,
  sql as expression,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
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
  resolveProjectSubstrateConfig,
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
type ProvisionIntentBase = {
  configuration: SubstrateWorkspaceConfiguration;
  templateName?: string;
  templateSHA256?: string;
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

const resolveIntentTemplateName = (
  intent: Pick<ProvisionIntentBase, "templateName" | "templateSHA256">,
) =>
  intent.templateName ??
  (intent.templateSHA256 ? `tpl-${intent.templateSHA256.slice(0, 16)}` : "runtime");

async function prepareNativeBeforeCreate(opts: {
  atespace: string;
  projectID: string;
  editorPrincipal: string;
  template: ReturnType<typeof renderSubstrateTemplate>;
  editor: SubstrateCall;
  owner: SubstrateCall;
  attemptID: string;
  repository?: string | undefined;
  revision?: string | undefined;
}) {
  await Promise.all([
    ensureSubstrateResources({
      atespace: opts.atespace,
      projectID: opts.projectID,
      editorPrincipal: opts.editorPrincipal,
      template: opts.template,
      editor: opts.editor,
      owner: opts.owner,
    }),
    ...(opts.repository?.startsWith("file://") && opts.revision
      ? [prepareRuntimeRepository(opts.attemptID, opts.repository, opts.revision)]
      : []),
  ]);
}

export function createSubstrateOwner<
  Intent extends ProvisionIntentBase,
  Bound extends SubstrateExecutionConfig,
>(opts: {
  database: SubstrateDatabase;
  hub: RuntimeHub;
  secret: string;
  input: SubstrateWorkspaceConfiguration;
  editorCall?: SubstrateCall | undefined;
  provisionerCall?: SubstrateCall | undefined;
  preemptIdle?: IdlePreemptHandler | undefined;
  shutdownCoding: CodingRuntimeShutdown;
  savedErrorMessage: string;
  attemptWhere: SQL | undefined;
  recoverWhere: SQL | undefined;
  recoverOrderBy?: (SQL | AnyPgColumn)[];
  recoverLabel: string;
  ignoreRecoverCommandError?: boolean;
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
  const { database, hub, secret, shutdownCoding } = opts;

  async function hydrate(
    sql: SubstrateSQL,
    where: SQL | undefined,
  ): Promise<SavedProvisionRow<Intent> | undefined> {
    const [raw] = await drizzleTransaction(sql)
      .select({
        id: runtimeAttempt.id,
        workspaceId: runtimeAttempt.workspaceId,
        verificationId: runtimeAttempt.verificationId,
        isolatedOwnerId: runtimeAttempt.isolatedOwnerId,
        isolatedKind: runtimeAttempt.isolatedKind,
        projectId: runtimeAttempt.projectId,
        generation: runtimeAttempt.generation,
        state: runtimeAttempt.state,
        actorUid: runtimeAttempt.actorUid,
        intent: expression<Intent | null>`${runtimeAttempt.provisionIntent}`,
      })
      .from(runtimeAttempt)
      .where(and(where, isNotNull(runtimeAttempt.provisionIntent)));
    const ownerId = raw?.workspaceId ?? raw?.verificationId ?? raw?.isolatedOwnerId ?? null;
    if (!raw || !ownerId || !raw.intent) return undefined;
    return {
      ownerId,
      kind: raw.isolatedKind ?? "workspace",
      projectId: raw.projectId,
      generation: raw.generation,
      runtimeAttemptId: raw.id,
      state: raw.state,
      actorUid: raw.actorUid,
      intent: raw.intent,
      retained: retainedSubstrateConfiguration(
        await resolveProjectSubstrateConfig(sql, config),
        raw.intent.configuration,
      ),
    };
  }

  const loadByWhere = async (where: SQL | undefined, sql: SubstrateSQL = database.client) => {
    const row = await hydrate(sql, where);
    if (!row) throw new Error(opts.savedErrorMessage);
    return row;
  };

  const boundConfiguration = (row: SavedProvisionRow<Intent>): Bound => {
    const {
      projectID,
      connection,
      connectorURL,
      profile,
      runtime: rt,
      workerSelector,
      egressHosts,
      openRegistryEgress,
      resources,
    } = row.retained;
    return {
      projectID,
      generation: row.generation,
      connection,
      connectorURL,
      profile,
      runtime: rt,
      workerSelector,
      egressHosts,
      ...(openRegistryEgress !== undefined ? { openRegistryEgress } : {}),
      ...(resources ? { resources } : {}),
      atespace: projectAtespaceName(projectID),
      templateName: resolveIntentTemplateName(row.intent),
      templateSHA256: row.intent.templateSHA256 ?? "",
      ...opts.bindExtra(row),
    } as Bound;
  };

  const execution = (row: SavedProvisionRow<Intent>) =>
    createSubstrateExecution(
      database,
      hub,
      secret,
      boundConfiguration(row),
      shutdownCoding,
      editor,
      opts.preemptIdle,
    );

  const forAttempt = async (attemptID: string, sql: SubstrateSQL = database.client) => {
    const row = await hydrate(
      sql,
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.projectId, config.projectID),
        opts.attemptWhere,
      ),
    );
    return row ? execution(row) : undefined;
  };

  const recover = async () => {
    const q = database.db
      .select({
        id: runtimeAttempt.id,
        state: runtimeAttempt.state,
        actorUid: runtimeAttempt.actorUid,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.projectId, config.projectID),
          isNotNull(runtimeAttempt.provisionIntent),
          opts.recoverWhere,
        ),
      );
    const rows = opts.recoverOrderBy ? await q.orderBy(...opts.recoverOrderBy) : await q;
    await runBounded(rows, 8, async (row) => {
      try {
        const rt = await forAttempt(row.id);
        if (opts.recoverRow) await opts.recoverRow(row, rt);
        else await rt?.recover();
      } catch (cause) {
        if (!opts.ignoreRecoverCommandError || !(cause instanceof CommandError))
          reportFailure(opts.recoverLabel)(cause);
      }
    });
  };

  return { config, editor, owner, loadByWhere, boundConfiguration, execution, forAttempt, recover };
}

export async function startOwnedSubstrateAttempt<
  Intent extends ProvisionIntentBase,
  Scope extends PreauthorizedSubstrateGrant,
>(
  sql: SubstrateDatabase["client"],
  opts: {
    config: SubstrateWorkspaceConfiguration;
    ownerID: string;
    userID: string;
    kind: "verification" | "staging" | "publication" | "learning";
    scopedProjectID?: string | undefined;
    editor: SubstrateCall;
    owner: SubstrateCall;
    isReplaceable(previous: {
      attemptID: string;
      generation: number;
      intent: Intent;
    }): Promise<boolean>;
    applyTier(fresh: boolean): boolean;
    resourceKind?: "workspace" | "preview" | undefined;
    authorizeIn(tx: DatabaseTransaction, attemptID: string): Promise<Scope>;
    buildPlan(input: {
      selected: SubstrateWorkspaceConfiguration;
      generation: number;
      attemptID: string;
      scope: Scope;
      priorIntent?: Intent | undefined;
    }): Promise<{
      template: ReturnType<typeof renderSubstrateTemplate>;
      intent: Intent;
      revision: string;
      repository?: string;
    }>;
    executionFor(row: SavedProvisionRow<Intent>): ReturnType<typeof createSubstrateExecution>;
  },
): Promise<string> {
  const [previous] = await sql<
    {
      attemptID: string;
      generation: number;
      state: string;
      actorUid: string | null;
      intent: Intent;
    }[]
  >`
    SELECT id AS "attemptID", generation::int AS generation, state, actor_uid AS "actorUid", provision_intent AS intent
    FROM kabiro.runtime_attempt
    WHERE provision_intent IS NOT NULL AND isolated_kind=${opts.kind}
      AND ${opts.kind === "verification" ? sql`verification_id=${opts.ownerID}` : sql`isolated_owner_id=${opts.ownerID}`}
      ${opts.scopedProjectID ? sql`AND project_id=${opts.scopedProjectID}` : sql``}
    ORDER BY generation DESC LIMIT 1`;
  const replaced = previous ? await opts.isReplaceable(previous) : false;
  const fresh = !previous || replaced;
  const generation = fresh ? (replaced ? (previous?.generation ?? 0) + 1 : 1) : previous.generation;
  const attemptID = runtimeIdentity(opts.ownerID, generation).attemptID;
  const desired = await resolveProjectSubstrateConfig(sql, opts.config, {
    applyTier: opts.applyTier(fresh),
    ...(opts.resourceKind ? { kind: opts.resourceKind } : {}),
    oomStepFrom: replaced ? await previousCrashedOomResources(sql, opts.ownerID, opts.kind) : null,
  });
  const selected = fresh
    ? desired
    : retainedSubstrateConfiguration(desired, previous.intent.configuration);
  const scope = await sql.begin((tx) => opts.authorizeIn(tx, attemptID));
  const plan = await opts.buildPlan({
    selected,
    generation,
    attemptID,
    scope,
    priorIntent: fresh ? undefined : previous.intent,
  });
  const row: SavedProvisionRow<Intent> = {
    ownerId: opts.ownerID,
    kind: opts.kind,
    projectId: opts.config.projectID,
    generation,
    runtimeAttemptId: attemptID,
    state: fresh ? "starting" : previous.state,
    actorUid: fresh ? null : previous.actorUid,
    intent: plan.intent,
    retained: selected,
  };
  return opts.executionFor(row).start(opts.userID, false, scope, {
    provisionIntent: plan.intent,
    beforeCreate: () =>
      prepareNativeBeforeCreate({
        atespace: projectAtespaceName(selected.projectID),
        projectID: selected.projectID,
        editorPrincipal: selected.editorPrincipal,
        template: plan.template,
        editor: opts.editor,
        owner: opts.owner,
        attemptID,
        repository: plan.repository,
        revision: plan.revision,
      }),
  });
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
type WorkspaceProvision = SavedProvisionRow<WorkspaceIntent>;
type WorkspaceRecord = {
  owner: string | null;
  changeID: string | null;
  branch: string;
  kind: "personal" | "ticket";
};
type RecordStart = (sql: DatabaseTransaction, workspaceID: string) => Promise<void>;

const declaredAppNames = (contract: SystemContract | null) =>
  contract ? contract.apps.map((app) => declaredAppName(app.id, contract.primaryApp)) : [];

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
  const selected = await database.client.begin((sql) =>
    workspaceWriteAuthorityIn(sql, selectedWorkspaceID, userID),
  );
  if (
    selected.kind !== "personal" ||
    selected.projectID !== projectID ||
    !selected.ownerID ||
    selectedWorkspaceID !== personalWorkspaceIdentity(projectID, selected.ownerID).workspaceID
  )
    throw new CommandError("not-found", "Personal Workspace not found");
  return selectedWorkspaceID;
}

/** Resolves generation & config for a workspace start (exported for E2E compute-tier checks). */
export async function classifyWorkspaceProvisionPhase(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  desiredConfiguration: SubstrateWorkspaceConfiguration;
  editor?: SubstrateCall;
  workspaceID: string;
  userID: string;
  changeID: string | undefined;
  sourceOnly?: boolean | undefined;
  recordStart: RecordStart | undefined;
  loadSaved(
    workspaceID: string,
    generation: number,
    sql: SubstrateDatabase["client"],
  ): Promise<WorkspaceProvision>;
  stopPredecessor?:
    | ((workspaceID: string, generation: number, sql: SubstrateDatabase["client"]) => Promise<void>)
    | undefined;
}) {
  const {
    database,
    sql,
    desiredConfiguration,
    workspaceID,
    userID,
    changeID,
    sourceOnly,
    recordStart,
  } = options;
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
    policyIn(sql, desiredConfiguration.projectID),
    sql<WorkspaceRecord[]>`
      SELECT owner_user_id AS owner, change_id AS "changeID", source_branch AS branch, kind
      FROM kabiro.development_workspace WHERE id=${workspaceID}`,
  ]);
  const resolvedDesired = applyProjectExecutionPolicy(
    desiredConfiguration,
    projectPolicy.effective,
  );
  const projectID = latest
    ? retainedSubstrateConfiguration(resolvedDesired, latest.intent.configuration).projectID
    : resolvedDesired.projectID;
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
        Boolean(sourceOnly),
      );
      if (ws.projectID !== projectID)
        throw new CommandError("forbidden", "Native Workspace Project differs from its grant");
      grant = ws;
      if (recordStart) {
        await recordStart(tx, workspaceID);
        startRecorded = true;
      }
    } else if (changeID) await projectAuthorityIn(tx, userID, projectID);
    else await projectDevelopmentAuthorityIn(tx, userID, projectID);
  });

  let prior = latest;
  let generation = latest?.generation ?? 1;
  const replaceableFailed =
    Boolean(latest) &&
    Boolean(options.stopPredecessor) &&
    !sourceOnly &&
    latest?.state === "failed" &&
    (latest.readyAt === null || workspace?.kind === "personal") &&
    latest.actorUID !== null &&
    latest.deletedAt === null;
  if (latest && (replaceableFailed || latest.state === "stopped")) {
    if (replaceableFailed && options.stopPredecessor)
      await options.stopPredecessor(workspaceID, generation, sql);
    generation++;
    prior = undefined;
  }

  const attemptID = runtimeIdentity(workspaceID, generation).attemptID;
  const config = prior
    ? retainedSubstrateConfiguration(resolvedDesired, prior.intent.configuration)
    : applyProjectExecutionPolicy(desiredConfiguration, projectPolicy.effective, {
        applyTier: true,
        oomStepFrom:
          generation > 1 ? await previousCrashedOomResources(sql, workspaceID, "workspace") : null,
      });
  const base = {
    generation,
    attemptID,
    atespace: projectAtespaceName(config.projectID),
    config,
    grant,
  };
  if (!prior) return { phase: "fresh-generation" as const, ...base, workspace, startRecorded };
  const original = await options.loadSaved(workspaceID, generation, sql);
  if (original.actorUid !== null)
    return { phase: "reuse-confirmed" as const, ...base, provision: original };
  return {
    phase: "resume-incomplete" as const,
    ...base,
    prior: original,
    workspace,
    startRecorded,
  };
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
    editorCall,
    provisionerCall,
    preemptIdle,
    shutdownCoding,
    savedErrorMessage: "Native provisioning configuration differs from immutable intent",
    attemptWhere: isNotNull(runtimeAttempt.workspaceId),
    recoverWhere: and(
      isNotNull(runtimeAttempt.workspaceId),
      isNotNull(runtimeAttempt.atespace),
      isNull(runtimeAttempt.deletedAt),
      or(
        notInArray(runtimeAttempt.state, ["stopped", "failed"]),
        and(
          eq(runtimeAttempt.state, "failed"),
          isNull(runtimeAttempt.readyAt),
          isNotNull(runtimeAttempt.failure),
        ),
      ),
    ),
    recoverOrderBy: [runtimeAttempt.createdAt, runtimeAttempt.id],
    recoverLabel: "Workspace recovery skipped an attempt",
    ignoreRecoverCommandError: true,
    bindExtra: (row) => ({
      workspaceID: row.ownerId,
      environment: row.intent.environment,
      ...(row.intent.sourceTag ? { sourceTag: row.intent.sourceTag } : {}),
      declaredApps: declaredAppNames(row.intent.systemContract),
    }),
  });

  const { config, editor, owner } = runtime;
  const saved = (workspaceID: string, generation: number, sql: SubstrateSQL = database.client) =>
    runtime.loadByWhere(
      and(eq(runtimeAttempt.workspaceId, workspaceID), eq(runtimeAttempt.generation, generation)),
      sql,
    );

  const stopPredecessor = async (
    workspaceID: string,
    generation: number,
    sql: typeof database.client,
  ) => {
    const prior = await saved(workspaceID, generation, sql);
    await trackNativeOperation(
      createSubstrateExecution(
        database,
        hub,
        secret,
        runtime.boundConfiguration(prior),
        shutdownCoding,
        editor,
      ).stopUnlocked(sql),
    );
  };

  async function resolveStartupConfig(
    sql: typeof database.client,
    workspace: WorkspaceRecord | undefined,
    prior: WorkspaceProvision | undefined,
    workspaceID: string,
    repository: string,
    branch: string,
    initialRevision: string,
    actorTemplatePath: string,
  ) {
    if (prior) {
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
    }
    if (!readConfiguration)
      throw new Error("Native Workspace requires the normal Project configuration reader");
    let revision = initialRevision;
    let startup = await readConfiguration(repository, revision, actorTemplatePath);
    if (!startup.actorTemplate && workspace && !workspace.changeID) {
      const latestRev = await resolveRepositoryRevision(repository, branch).catch(() => null);
      if (latestRev && latestRev !== revision) {
        const latestCfg = await readConfiguration(repository, latestRev, actorTemplatePath).catch(
          () => null,
        );
        if (latestCfg?.actorTemplate) {
          const [updated] = await sql<{ id: string }[]>`
            UPDATE kabiro.development_workspace SET source_revision=${latestRev}, updated_at=now()
            WHERE id=${workspaceID} AND kind='personal' AND change_id IS NULL AND source_revision=${revision}
              AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt WHERE workspace_id=${workspaceID})
            RETURNING id`;
          if (updated) {
            revision = latestRev;
            startup = latestCfg;
          }
        }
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

  async function loadProvisionContext(
    sql: typeof database.client,
    projectID: string,
    changeID: string | undefined,
  ) {
    const [[ticket], [proj]] = await Promise.all([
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
    ]);
    if (changeID && !ticket)
      throw new CommandError("conflict", "Approved Ticket branch is not ready");
    if (!proj) throw new CommandError("not-found", "Project not found");
    return { ticket, proj };
  }

  async function startFreshOrIncomplete(opts: {
    sql: typeof database.client;
    phase: Exclude<
      Awaited<ReturnType<typeof classifyWorkspaceProvisionPhase>>,
      { phase: "reuse-confirmed" }
    >;
    workspaceID: string;
    userID: string;
    changeID: string | undefined;
    recordStart: RecordStart | undefined;
    sourceOnly: boolean;
  }) {
    const { sql, phase, workspaceID, userID, changeID, recordStart, sourceOnly } = opts;
    const prior = phase.phase === "resume-incomplete" ? phase.prior : undefined;
    const [{ ticket, proj }, workspaceRevision, environment] = await Promise.all([
      loadProvisionContext(sql, phase.config.projectID, changeID),
      phase.workspace ? substrateWorkspaceRevisionIn(sql, workspaceID) : Promise.resolve(null),
      prior?.intent.environment
        ? Promise.resolve(prior.intent.environment)
        : readProjectEnvironmentIn(sql, phase.config.projectID, "development").then(
            (env) => env ?? { version: 0, secretKey: null },
          ),
    ]);
    const initialRevision =
      workspaceRevision ??
      ticket?.revision ??
      (await resolveRepositoryRevision(proj.repository, proj.branch));
    const branch = phase.workspace?.branch ?? ticket?.branch ?? proj.branch;
    const actorTemplatePath = prior?.intent.actorTemplatePath ?? proj.actorTemplatePath;
    const startup = await resolveStartupConfig(
      sql,
      phase.workspace,
      prior,
      workspaceID,
      proj.repository,
      branch,
      initialRevision,
      actorTemplatePath,
    );
    const template = renderBoundSubstrateTemplate({
      config: phase.config,
      secret,
      nativeProject: startup.nativeProject,
    });
    const templateName = prior?.intent.templateName ?? template.metadata.name;
    const sourceTag =
      prior?.intent.sourceTag ??
      (await resolveProjectBaseTag(
        editor,
        phase.atespace,
        resolveIntentTemplateName({ templateName }),
        environment.version,
      ));
    const intent: WorkspaceIntent = {
      configuration: phase.config,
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
    const row: WorkspaceProvision = prior
      ? { ...prior, intent }
      : {
          ownerId: workspaceID,
          kind: "workspace",
          projectId: phase.config.projectID,
          generation: phase.generation,
          runtimeAttemptId: phase.attemptID,
          state: "starting",
          actorUid: null,
          intent,
          retained: phase.config,
        };
    const preGrant: PreauthorizedSubstrateGrant = phase.grant
      ? { ...phase.grant, revision: startup.revision }
      : {
          projectID: phase.config.projectID,
          changeID: phase.workspace?.changeID ?? changeID ?? null,
          ownerID: ticket && changeID ? null : userID,
          revision: startup.revision,
        };

    return runtime.execution(row).startUnlocked(sql, userID, sourceOnly, preGrant, {
      provisionIntent: intent,
      beforeInsertInTx: async (tx) => {
        if (!phase.workspace) {
          await drizzleTransaction(tx)
            .insert(developmentWorkspace)
            .values({
              id: workspaceID,
              projectId: phase.config.projectID,
              kind: ticket && changeID ? "ticket" : "personal",
              ...(ticket && changeID
                ? { ticketId: ticket.id, changeId: changeID }
                : { ownerUserId: userID }),
              sourceBranch: branch,
              sourceRevision: startup.revision,
              createdBy: userID,
            })
            .onConflictDoNothing();
        }
        if (!phase.grant)
          await substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, sourceOnly);
      },
      afterInsertInTx: async (tx) => {
        if (recordStart && !phase.startRecorded) await recordStart(tx, workspaceID);
      },
      beforeCreate: () =>
        prepareNativeBeforeCreate({
          atespace: phase.atespace,
          projectID: phase.config.projectID,
          editorPrincipal: phase.config.editorPrincipal,
          template,
          editor,
          owner,
          attemptID: phase.attemptID,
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
        const phase = await classifyWorkspaceProvisionPhase({
          database,
          sql,
          desiredConfiguration: config,
          workspaceID,
          userID,
          changeID,
          sourceOnly,
          recordStart,
          loadSaved: saved,
          stopPredecessor,
        });
        if (phase.phase === "reuse-confirmed")
          return runtime
            .execution(phase.provision)
            .startUnlocked(sql, userID, sourceOnly, phase.grant);
        return startFreshOrIncomplete({
          sql,
          phase,
          workspaceID,
          userID,
          changeID,
          recordStart,
          sourceOnly,
        });
      });
    },
  };
}
