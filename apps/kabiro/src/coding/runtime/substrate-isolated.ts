import { and, eq, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project, runtimeAttempt } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import type { IdlePreemptHandler } from "./idle";
import {
  type SubstrateIsolatedConfiguration,
  type SubstrateIsolatedOwner,
  substrateIsolatedAuthorityIn,
  substrateStagingOwner,
  withRuntimeSingleflight,
} from "./substrate";
import {
  type FrozenProjectTemplate,
  type ProjectConfigurationReader,
  projectAtespaceName,
  renderOwnedProjectTemplate,
  resolveProjectBaseTag,
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { type buildAppChannels, buildDeclaredAppAssignment } from "./substrate-template";
import { createSubstrateOwner, startOwnedSubstrateAttempt } from "./substrate-workspaces";

type Database = ReturnType<typeof createDatabase>;
type IsolatedScope = Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>;
type StagingDeclaration = {
  actorTemplatePath: string;
  channels: ReturnType<typeof buildAppChannels>;
  processes: Array<{ name: string; label: string; command: string[] }>;
};
type IsolatedIntent = {
  configuration: SubstrateWorkspaceConfiguration;
  createdBy: string;
  promotionID: string | null;
  revision: string;
  repository: string;
  actorTemplatePath: string;
  projectTemplate: FrozenProjectTemplate;
  runnerUUID: string | null;
  jobHandle: string | null;
  version: string | null;
  environment: SubstrateIsolatedConfiguration["environment"];
  declaration: StagingDeclaration | null;
  systemContract?: SystemContract | null;
  templateName?: string;
  templateSHA256: string;
  sourceTag?: { atespace: string; name: string } | undefined;
};

async function buildIsolatedPlan(opts: {
  sql: SubstrateDatabase["client"];
  secret: string;
  selected: SubstrateWorkspaceConfiguration;
  generation: number;
  attemptID: string;
  purpose: SubstrateIsolatedOwner;
  userID: string;
  scope: IsolatedScope;
  editor: SubstrateCall;
  priorIntent?: IsolatedIntent | undefined;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
  readConfiguration?: ProjectConfigurationReader | undefined;
}) {
  const { sql, secret, selected, attemptID, purpose, userID, scope, editor, priorIntent } = opts;
  const isStaging = purpose.isolatedKind === "staging";
  const isLearning = purpose.isolatedKind === "learning";
  if (purpose.isolatedKind === "publication") {
    new URL(substrateRepositoryCloneURL(scope.repository, selected));
    if (!scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
      throw new Error("Native publication requires its bound runner and version");
  }
  const [contract, rendered] = await Promise.all([
    isStaging ? opts.readContract(scope.repository, scope.revision) : Promise.resolve(undefined),
    renderOwnedProjectTemplate({
      sql,
      secret,
      config: selected,
      envName: isStaging && !priorIntent ? "main-preview" : null,
      priorTemplate: priorIntent?.projectTemplate,
      readConfiguration: opts.readConfiguration,
      repository: scope.repository,
      revision: scope.revision,
      actorTemplatePath: scope.actorTemplatePath,
    }),
  ]);
  const environment = priorIntent?.environment ?? {
    environment: isStaging ? ("main-preview" as const) : ("development" as const),
    version: isStaging ? (rendered.envRow?.version ?? 0) : 0,
    secretKey: isStaging ? (rendered.envRow?.secretKey ?? null) : null,
  };
  const atespace = selected.atespace ?? projectAtespaceName(selected.projectID);
  const sourceTag = isLearning
    ? (priorIntent?.sourceTag ??
      (await resolveProjectBaseTag(editor, atespace, rendered.template.metadata.name, 0)))
    : undefined;
  const assignment = contract ? buildDeclaredAppAssignment(contract, selected, attemptID) : null;
  const declaration: StagingDeclaration | null = assignment
    ? {
        actorTemplatePath: scope.actorTemplatePath,
        channels: assignment.channels,
        processes: assignment.processes.map(({ name, label, command }) => ({
          name,
          label,
          command,
        })),
      }
    : null;
  return {
    template: rendered.template,
    repository: scope.repository,
    revision: scope.revision,
    intent: {
      configuration: selected,
      createdBy: userID,
      promotionID: purpose.promotionID,
      revision: scope.revision,
      repository: scope.repository,
      actorTemplatePath: scope.actorTemplatePath,
      projectTemplate: rendered.projectTemplate,
      runnerUUID: scope.runnerUUID,
      jobHandle: scope.jobHandle,
      version: scope.version,
      environment,
      declaration,
      systemContract: contract ?? null,
      templateName: rendered.template.metadata.name,
      templateSHA256: rendered.templateSHA256,
      ...(sourceTag ? { sourceTag } : {}),
    },
  };
}

export function createSubstrateIsolated(
  database: Database,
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
  const isolatedKinds = ["staging", "publication", "learning"] as const;
  const saved = (attemptID: string, sql = database.client) =>
    runtime.loadByWhere(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.projectId, runtime.config.projectID),
        inArray(runtimeAttempt.isolatedKind, [...isolatedKinds]),
      ),
      sql,
    );

  const runtime = createSubstrateOwner<IsolatedIntent, SubstrateIsolatedConfiguration>({
    database,
    hub,
    secret,
    input,
    editorCall,
    provisionerCall,
    preemptIdle,
    shutdownCoding,
    savedErrorMessage: "Native isolated identity differs from its provisioning intent",
    attemptWhere: and(
      isNull(runtimeAttempt.workspaceId),
      isNull(runtimeAttempt.changeId),
      inArray(runtimeAttempt.isolatedKind, [...isolatedKinds]),
    ),
    recoverWhere: and(
      isNotNull(runtimeAttempt.atespace),
      isNull(runtimeAttempt.deletedAt),
      or(
        and(
          inArray(runtimeAttempt.isolatedKind, [...isolatedKinds]),
          inArray(runtimeAttempt.state, ["starting", "ready"]),
        ),
        and(eq(runtimeAttempt.isolatedKind, "learning"), eq(runtimeAttempt.state, "failed")),
      ),
    ),
    recoverLabel: "Isolated runtime recovery skipped an attempt",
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
      const bound = await saved(row.id);
      if (bound.kind === "learning") {
        await exec?.stop();
        return;
      }
      if (row.state === "starting" && row.actorUid === null)
        await exec?.start(bound.intent.createdBy);
      else await exec?.recover();
    },
  });

  const { config, editor, owner, execution } = runtime;

  async function ensureStagingPreview(sql: Database["client"], userID: string) {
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
      >`
        SELECT state, actor_uid AS "actorUID", observation->>'state' AS "actorState" FROM kabiro.runtime_attempt
        WHERE id=${preview.runtimeAttemptId} AND atespace IS NOT NULL`;
      if (!cur) throw new Error("Staging must use its original native execution identity");
      if (cur.state === "failed" && cur.actorState === "ACTOR_STATE_CRASHED")
        await execution(await saved(preview.runtimeAttemptId, sql)).stop();
      else if (cur.state !== "stopped" && !(cur.state === "starting" && cur.actorUID === null))
        return preview.runtimeAttemptId;
      return null;
    }
    if (!preview) {
      if (!proj) throw new Error("Staging Project is unavailable");
      const revision = await resolveRepositoryRevision(proj.repository, proj.branch);
      await readContract(proj.repository, revision);
      await sql.begin(async (tx) => {
        await projectAuthorityIn(tx, userID, config.projectID);
        const [inserted] = await drizzleTransaction(tx)
          .update(project)
          .set({
            stagingPreview: { state: "pending", revision, runtimeAttemptId: null },
            updatedAt: query`now()`,
          })
          .where(and(eq(project.id, config.projectID), isNull(project.stagingPreview)))
          .returning({ id: project.id });
        if (inserted)
          await notifyInvalidation(tx, { projectId: config.projectID, scope: "lifecycle" });
      });
    }
    return null;
  }

  const startIsolated = (
    purpose: SubstrateIsolatedOwner,
    userID: string,
    sql: Database["client"],
  ) =>
    startOwnedSubstrateAttempt<IsolatedIntent, IsolatedScope>(sql, {
      config,
      ownerID: purpose.isolatedID,
      userID,
      kind: purpose.isolatedKind,
      scopedProjectID: config.projectID,
      editor,
      owner,
      async isReplaceable(previous) {
        if (purpose.isolatedKind !== "staging" || purpose.promotionID) return false;
        const [retired] = await sql<
          { id: string }[]
        >`SELECT id FROM kabiro.runtime_attempt WHERE id=${previous.attemptID} AND state='stopped'`;
        return Boolean(retired);
      },
      applyTier: (fresh) => fresh && purpose.isolatedKind === "staging",
      resourceKind: purpose.isolatedKind === "staging" ? "preview" : "workspace",
      authorizeIn: (tx, attemptID) =>
        substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, attemptID),
      buildPlan: (args) =>
        buildIsolatedPlan({
          sql,
          secret,
          ...args,
          purpose,
          userID,
          editor,
          readContract,
          readConfiguration,
        }),
      executionFor: execution,
    });

  return {
    forAttempt: (attemptID: string) => runtime.forAttempt(attemptID),
    recover: runtime.recover,
    stage(userID: string, promotionID?: string) {
      return withRuntimeSingleflight(
        promotionID ? `native-isolated:${promotionID}` : `staging:${config.projectID}`,
        async () => {
          const sql = database.client;
          await sql.begin((tx) => projectAuthorityIn(tx, userID, config.projectID));
          if (!promotionID) {
            const reused = await ensureStagingPreview(sql, userID);
            if (reused) return reused;
          }
          return startIsolated(
            {
              isolatedID: promotionID ?? substrateStagingOwner(config.projectID),
              isolatedKind: "staging",
              promotionID: promotionID ?? null,
            },
            userID,
            sql,
          );
        },
      );
    },
    publish(publicationID: string, userID: string) {
      return withRuntimeSingleflight(`native-isolated:${publicationID}`, () =>
        startIsolated(
          { isolatedID: publicationID, isolatedKind: "publication", promotionID: null },
          userID,
          database.client,
        ),
      );
    },
    learn(reviewID: string, userID: string) {
      return withRuntimeSingleflight(`native-isolated:learning:${reviewID}`, async () => {
        try {
          return await startIsolated(
            { isolatedID: reviewID, isolatedKind: "learning", promotionID: null },
            userID,
            database.client,
          );
        } catch (cause) {
          const boundAttemptID = runtimeIdentity(reviewID, 1).attemptID;
          await runtime
            .forAttempt(boundAttemptID)
            .then((exec) => exec?.stop())
            .catch(() => {
              /* Best-effort cleanup of partially created ephemeral learning actor. */
            });
          throw cause;
        }
      });
    },
  };
}
