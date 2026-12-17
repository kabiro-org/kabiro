import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import type { project } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import type { IdlePreemptHandler } from "./idle";
import {
  type createSubstrateExecution,
  type SubstrateIsolatedConfiguration,
  type SubstrateIsolatedOwner,
  type SubstrateVerificationConfiguration,
  substrateIsolatedAuthorityIn,
  substrateStagingOwner,
  substrateVerificationAuthorityIn,
  withRuntimeSingleflight,
} from "./substrate";
import {
  type FrozenProjectTemplate,
  type ProjectConfigurationReader,
  previousCrashedOomResources,
  projectAtespaceName,
  renderOwnedProjectTemplate,
  resolveProjectBaseTag,
  resolveProjectSubstrateConfig,
  retainedSubstrateConfiguration,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { type buildAppChannels, buildDeclaredAppAssignment } from "./substrate-template";
import {
  createSubstrateOwner,
  prepareNativeBeforeCreate,
  type SavedProvisionRow,
} from "./substrate-workspaces";

type OwnedIntentBase = {
  configuration: SubstrateWorkspaceConfiguration;
  revision: string;
  repository: string;
  actorTemplatePath: string;
  projectTemplate: FrozenProjectTemplate;
  templateName?: string;
  templateSHA256: string;
};
type IsolatedIntent = OwnedIntentBase & {
  createdBy: string;
  promotionID: string | null;
  runnerUUID: string | null;
  jobHandle: string | null;
  version: string | null;
  environment: SubstrateIsolatedConfiguration["environment"];
  declaration: {
    actorTemplatePath: string;
    channels: ReturnType<typeof buildAppChannels>;
    processes: Array<{ name: string; label: string; command: string[] }>;
  } | null;
  systemContract?: SystemContract | null;
  sourceTag?: { atespace: string; name: string } | undefined;
};
type VerificationIntent = OwnedIntentBase & {
  runnerUUID: string;
  jobHandle: string;
  environment: { version: number; secretKey: string | null };
};

type OwnedTarget =
  | { kind: "verification"; ownerID: string }
  | { kind: "staging" | "publication" | "learning"; ownerID: string; promotionID: string | null };

async function isOwnedAttemptReplaceable(
  sql: ReturnType<typeof createDatabase>["client"],
  target: OwnedTarget,
  previousAttemptID: string,
): Promise<boolean> {
  if (target.kind === "verification")
    return (
      (
        await sql`
          SELECT v.id FROM kabiro.verification v JOIN kabiro.runtime_attempt a ON a.id=${previousAttemptID}
          WHERE v.id=${target.ownerID} AND v.runtime_attempt_id IS NULL AND v.state='pending'
            AND a.verification_id=v.id AND a.state='stopped'
            AND v.meta->>'retryablePredecessorAttemptId'=${previousAttemptID}`
      ).length > 0
    );
  return (
    target.kind === "staging" &&
    !target.promotionID &&
    (
      await sql`SELECT id FROM kabiro.runtime_attempt WHERE id=${previousAttemptID} AND state='stopped'`
    ).length > 0
  );
}

type OwnedScope = {
  projectID: string;
  changeID: null;
  revision: string;
  repository: string;
  actorTemplatePath: string;
  runnerUUID: string | null;
  runnerToken: string | null;
  jobHandle: string | null;
  version?: string | null;
};

async function authorizeOwnedScope(
  sql: ReturnType<typeof createDatabase>["client"],
  config: SubstrateWorkspaceConfiguration,
  selected: SubstrateWorkspaceConfiguration,
  target: OwnedTarget,
  userID: string,
  attemptID: string,
): Promise<OwnedScope> {
  const isVerification = target.kind === "verification";
  const scope: OwnedScope = await sql.begin(
    async (tx): Promise<OwnedScope> =>
      isVerification
        ? substrateVerificationAuthorityIn(tx, config.projectID, target.ownerID, userID, attemptID)
        : substrateIsolatedAuthorityIn(
            tx,
            config.projectID,
            {
              isolatedID: target.ownerID,
              isolatedKind: target.kind,
              promotionID: target.promotionID,
            },
            userID,
            attemptID,
          ),
  );
  if (isVerification || target.kind === "publication") {
    new URL(substrateRepositoryCloneURL(scope.repository, selected));
    if (
      target.kind === "publication" &&
      (!scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
    )
      throw new Error("Native publication requires its bound runner and version");
  }
  return scope;
}

const ownedEnvName = (kind: OwnedTarget["kind"], hasPrior: boolean) =>
  hasPrior
    ? null
    : kind === "verification"
      ? ("development" as const)
      : kind === "staging"
        ? ("main-preview" as const)
        : null;

async function startOwnedAttempt<Intent extends OwnedIntentBase>(
  sql: ReturnType<typeof createDatabase>["client"],
  opts: {
    config: SubstrateWorkspaceConfiguration;
    secret: string;
    editor: SubstrateCall;
    owner: SubstrateCall;
    readConfiguration?: ProjectConfigurationReader | undefined;
    readContract?: (repository: string, revision: string) => Promise<SystemContract>;
    userID: string;
    target: OwnedTarget;
    executionFor(row: SavedProvisionRow<Intent>): ReturnType<typeof createSubstrateExecution>;
  },
): Promise<string> {
  const { config, secret, editor, owner, userID, target } = opts;
  const isVerification = target.kind === "verification";
  const isStaging = target.kind === "staging";
  const [previous] = await sql<
    {
      attemptID: string;
      generation: number;
      state: string;
      actorUid: string | null;
      intent: Intent;
    }[]
  >`SELECT id AS "attemptID", generation::int AS generation, state, actor_uid AS "actorUid", provision_intent AS intent
    FROM kabiro.runtime_attempt
    WHERE provision_intent IS NOT NULL AND isolated_kind=${target.kind}
      AND ${isVerification ? sql`verification_id=${target.ownerID}` : sql`isolated_owner_id=${target.ownerID} AND project_id=${config.projectID}`}
    ORDER BY generation DESC LIMIT 1`;
  const replaced = previous
    ? await isOwnedAttemptReplaceable(sql, target, previous.attemptID)
    : false;
  const fresh = !previous || replaced;
  const generation = fresh ? (replaced ? (previous?.generation ?? 0) + 1 : 1) : previous.generation;
  const attemptID = runtimeIdentity(target.ownerID, generation).attemptID;
  const selected = fresh
    ? await resolveProjectSubstrateConfig(sql, config, {
        applyTier: isVerification || isStaging,
        ...(isStaging ? { kind: "preview" as const } : {}),
        oomStepFrom: replaced
          ? await previousCrashedOomResources(sql, target.ownerID, target.kind)
          : null,
      })
    : retainedSubstrateConfiguration(config, previous.intent.configuration);
  const scope = await authorizeOwnedScope(sql, config, selected, target, userID, attemptID);
  const priorIntent = fresh ? undefined : previous.intent;
  const [rendered, contract] = await Promise.all([
    renderOwnedProjectTemplate({
      sql,
      secret,
      config: selected,
      envName: ownedEnvName(target.kind, Boolean(priorIntent)),
      priorTemplate: priorIntent?.projectTemplate,
      readConfiguration: opts.readConfiguration,
      repository: scope.repository,
      revision: scope.revision,
      actorTemplatePath: scope.actorTemplatePath,
    }),
    isStaging && opts.readContract
      ? opts.readContract(scope.repository, scope.revision)
      : Promise.resolve(undefined),
  ]);
  const baseIntent: OwnedIntentBase = {
    configuration: selected,
    revision: scope.revision,
    repository: scope.repository,
    actorTemplatePath: scope.actorTemplatePath,
    projectTemplate: rendered.projectTemplate,
    templateName: rendered.template.metadata.name,
    templateSHA256: rendered.templateSHA256,
  };
  const intent = (isVerification
    ? {
        ...baseIntent,
        runnerUUID: scope.runnerUUID ?? "",
        jobHandle: scope.jobHandle ?? "",
        environment: (priorIntent as VerificationIntent | undefined)?.environment ??
          rendered.envRow ?? { version: 0, secretKey: null },
      }
    : await buildIsolatedIntent({
        target,
        userID,
        selected,
        attemptID,
        scope,
        priorIntent: priorIntent as IsolatedIntent | undefined,
        rendered,
        contract,
        baseIntent,
        editor,
      })) as unknown as Intent;
  return opts
    .executionFor({
      ownerId: target.ownerID,
      kind: target.kind,
      projectId: config.projectID,
      generation,
      runtimeAttemptId: attemptID,
      state: fresh ? "starting" : previous.state,
      actorUid: fresh ? null : previous.actorUid,
      intent,
      retained: selected,
    })
    .start(userID, false, scope, {
      provisionIntent: intent,
      beforeCreate: () =>
        prepareNativeBeforeCreate({
          atespace: projectAtespaceName(selected.projectID),
          projectID: selected.projectID,
          editorPrincipal: selected.editorPrincipal,
          template: rendered.template,
          editor,
          owner,
          attemptID,
          ...(isVerification ? {} : { repository: scope.repository }),
          revision: scope.revision,
        }),
    });
}

async function buildIsolatedIntent(opts: {
  target: { kind: "staging" | "publication" | "learning"; promotionID: string | null };
  userID: string;
  selected: SubstrateWorkspaceConfiguration;
  attemptID: string;
  scope: {
    actorTemplatePath: string;
    runnerUUID: string | null;
    jobHandle: string | null;
    version?: string | null;
  };
  priorIntent?: IsolatedIntent | undefined;
  rendered: Awaited<ReturnType<typeof renderOwnedProjectTemplate>>;
  contract?: SystemContract | undefined;
  baseIntent: OwnedIntentBase;
  editor: SubstrateCall;
}): Promise<IsolatedIntent> {
  const { target, selected, scope, priorIntent, rendered, contract } = opts;
  const isStaging = target.kind === "staging";
  const envRow = isStaging ? rendered.envRow : undefined;
  const environment: SubstrateIsolatedConfiguration["environment"] = priorIntent?.environment ?? {
    environment: isStaging ? "main-preview" : "development",
    version: envRow?.version ?? 0,
    secretKey: envRow?.secretKey ?? null,
  };
  const sourceTag =
    target.kind === "learning"
      ? (priorIntent?.sourceTag ??
        (await resolveProjectBaseTag(
          opts.editor,
          selected.atespace ?? projectAtespaceName(selected.projectID),
          rendered.template.metadata.name,
          0,
        )))
      : undefined;
  const assignment = contract
    ? buildDeclaredAppAssignment(contract, selected, opts.attemptID)
    : null;
  return {
    ...opts.baseIntent,
    createdBy: opts.userID,
    promotionID: target.promotionID,
    runnerUUID: scope.runnerUUID,
    jobHandle: scope.jobHandle,
    version: scope.version ?? null,
    environment,
    declaration: assignment
      ? {
          actorTemplatePath: scope.actorTemplatePath,
          channels: assignment.channels,
          processes: assignment.processes.map(({ name, label, command }) => ({
            name,
            label,
            command,
          })),
        }
      : null,
    systemContract: contract ?? null,
    ...(sourceTag ? { sourceTag } : {}),
  };
}

export function createSubstrateIsolated(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateWorkspaceConfiguration,
  readContract: (repository: string, revision: string) => Promise<SystemContract>,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
  shutdownCoding = createCodingRuntimeShutdown(database, hub),
  readConfiguration?: ProjectConfigurationReader,
  preemptIdle?: IdlePreemptHandler,
) {
  const runtime = createSubstrateOwner<IsolatedIntent, SubstrateIsolatedConfiguration>({
    database,
    hub,
    secret,
    input,
    scope: "isolated",
    editorCall,
    provisionerCall,
    preemptIdle,
    shutdownCoding,
    bindExtra: (row) => ({
      isolatedID: row.ownerId,
      isolatedKind: row.kind as "staging" | "publication" | "learning",
      promotionID: row.intent.promotionID,
      environment: row.intent.environment,
      ...(row.intent.sourceTag ? { sourceTag: row.intent.sourceTag } : {}),
      ...(row.intent.declaration
        ? { declaredApps: row.intent.declaration.channels.map((c) => c.name) }
        : {}),
    }),
    recoverRow: async (row, exec) => {
      const sql = database.client;
      const bound = await runtime.loadBy(
        sql`id=${row.id} AND project_id=${runtime.config.projectID} AND isolated_kind IN ('staging','publication','learning')`,
        sql,
      );
      if (bound.kind === "learning") return void (await exec?.stop());
      await (row.state === "starting" && row.actorUid === null
        ? exec?.start(bound.intent.createdBy)
        : exec?.recover());
    },
  });

  const { config, editor, owner, execution } = runtime;

  async function ensureStagingPreview(sql: typeof database.client, userID: string) {
    const [proj] = await sql<
      {
        repository: string;
        branch: string;
        stagingPreview: typeof project.$inferSelect.stagingPreview;
      }[]
    >`SELECT repository_url AS repository, default_branch AS branch, staging_preview AS "stagingPreview" FROM kabiro.project WHERE id=${config.projectID}`;
    const preview = proj?.stagingPreview ?? null;
    if (preview?.runtimeAttemptId) {
      const [cur] = await sql<
        { state: string; actorUID: string | null; actorState: string | null }[]
      >`SELECT state, actor_uid AS "actorUID", observation->>'state' AS "actorState" FROM kabiro.runtime_attempt WHERE id=${preview.runtimeAttemptId} AND atespace IS NOT NULL`;
      if (!cur) throw new Error("Staging must use its original native execution identity");
      if (cur.state === "failed" && cur.actorState === "ACTOR_STATE_CRASHED") {
        const bound = await runtime.loadBy(
          sql`id=${preview.runtimeAttemptId} AND project_id=${config.projectID}`,
          sql,
        );
        await execution(bound).stop();
      } else if (cur.state !== "stopped" && !(cur.state === "starting" && cur.actorUID === null))
        return preview.runtimeAttemptId;
      return null;
    }
    if (!preview) {
      if (!proj) throw new Error("Staging Project is unavailable");
      const revision = await resolveRepositoryRevision(proj.repository, proj.branch);
      await readContract(proj.repository, revision);
      await sql.begin(async (tx) => {
        await projectAuthorityIn(tx, userID, config.projectID);
        const [ins] = await tx<{ id: string }[]>`
          UPDATE kabiro.project
          SET staging_preview=${JSON.stringify({ state: "pending", revision, runtimeAttemptId: null })}::text::jsonb,
              updated_at=now()
          WHERE id=${config.projectID} AND staging_preview IS NULL RETURNING id`;
        if (ins) await notifyInvalidation(tx, { projectId: config.projectID, scope: "lifecycle" });
      });
    }
    return null;
  }

  const startIsolated = (purpose: SubstrateIsolatedOwner, userID: string) =>
    startOwnedAttempt<IsolatedIntent>(database.client, {
      config,
      secret,
      editor,
      owner,
      readConfiguration,
      readContract,
      userID,
      target: {
        kind: purpose.isolatedKind,
        ownerID: purpose.isolatedID,
        promotionID: purpose.promotionID,
      },
      executionFor: execution,
    });

  return {
    forAttempt: runtime.forAttempt,
    recover: runtime.recover,
    stage: (userID: string, promotionID?: string) =>
      withRuntimeSingleflight(
        promotionID ? `native-isolated:${promotionID}` : `staging:${config.projectID}`,
        async () => {
          await database.client.begin((tx) => projectAuthorityIn(tx, userID, config.projectID));
          const reused = !promotionID ? await ensureStagingPreview(database.client, userID) : null;
          return (
            reused ??
            startIsolated(
              {
                isolatedID: promotionID ?? substrateStagingOwner(config.projectID),
                isolatedKind: "staging",
                promotionID: promotionID ?? null,
              },
              userID,
            )
          );
        },
      ),
    publish: (publicationID: string, userID: string) =>
      withRuntimeSingleflight(`native-isolated:${publicationID}`, () =>
        startIsolated(
          { isolatedID: publicationID, isolatedKind: "publication", promotionID: null },
          userID,
        ),
      ),
    learn: (reviewID: string, userID: string) =>
      withRuntimeSingleflight(`native-isolated:learning:${reviewID}`, async () => {
        try {
          return await startIsolated(
            { isolatedID: reviewID, isolatedKind: "learning", promotionID: null },
            userID,
          );
        } catch (cause) {
          await runtime
            .forAttempt(runtimeIdentity(reviewID, 1).attemptID)
            .then((exec) => exec?.stop())
            .catch(() => {});
          throw cause;
        }
      }),
  };
}

export function createSubstrateVerification(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateWorkspaceConfiguration,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
  shutdownCoding = createCodingRuntimeShutdown(database, hub),
  readConfiguration?: ProjectConfigurationReader,
  preemptIdle?: IdlePreemptHandler,
) {
  const runtime = createSubstrateOwner<VerificationIntent, SubstrateVerificationConfiguration>({
    database,
    hub,
    secret,
    input,
    scope: "verification",
    editorCall,
    provisionerCall,
    preemptIdle,
    shutdownCoding,
    bindExtra: (row) => ({ verificationID: row.ownerId, environment: row.intent.environment }),
  });

  return {
    forAttempt: runtime.forAttempt,
    recover: runtime.recover,
    start: (verificationID: string, userID: string) =>
      withRuntimeSingleflight(`native-verification:${verificationID}`, () =>
        startOwnedAttempt<VerificationIntent>(database.client, {
          config: runtime.config,
          secret,
          editor: runtime.editor,
          owner: runtime.owner,
          readConfiguration,
          userID,
          target: { kind: "verification", ownerID: verificationID },
          executionFor: runtime.execution,
        }),
      ),
  };
}
