import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, exists, inArray, isNotNull, isNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction, withAdvisoryLock } from "#db/client";
import { auditEvent, runtimeAttempt, substrateProvision, verification } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import {
  createPersistentSubstrateControl,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import { runtimeVerificationProcess } from "#runtime-kubernetes/agent-process";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateExecution,
  type SubstrateVerificationConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import {
  assertCurrentSubstrateDatabase,
  type BoundNativeProvisioningFacts,
  buildBoundSubstrateBase,
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  previousCrashedOomResources,
  type ProjectConfigurationReader,
  provisionAndPrepareBoundResources,
  readProjectEnvironmentIn,
  readProvisionResources,
  renderBoundSubstrateTemplate,
  resolveProjectSubstrateConfig,
  substrateAtespaceName,
} from "./substrate-configuration";
import { reportFailure } from "../../platform/server/failure-log";
import { substrateVerificationAuthorityIn } from "./substrate-verification-grant";
import {
  retainedSubstrateConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-workspaces";

type Database = ReturnType<typeof createDatabase>;
type Provision = BoundNativeProvisioningFacts & {
  ownerId: string;
  runtimeAttemptId: string;
  generation: number;
  retained: SubstrateWorkspaceConfiguration;
  intent: {
    configuration: SubstrateWorkspaceConfiguration;
    revision: string;
    repository: string;
    actorTemplatePath: string;
    projectTemplate: FrozenProjectTemplate;
    runnerUUID: string;
    jobHandle: string;
    templateSHA256: string;
    environment: { version: number; secretKey: string | null };
  };
};

// External create facts only. Verification remains the existing product owner;
// the same Substrate adapter owns Actor lifecycle, observation and exact cleanup.
export function createSubstrateVerification(
  database: Database,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateWorkspaceConfiguration,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
  shutdownCoding = createCodingRuntimeShutdown(database, hub),
  readConfiguration?: ProjectConfigurationReader,
) {
  const config = substrateWorkspaceConfiguration(input);
  if (config.deployment === "owned-test" && !/^owned_[a-f0-9]{32}$/.test(config.database))
    throw new Error("Owned native Verification requires its explicitly owned database");
  const editor = editorCall ?? createPersistentSubstrateControl(config.connection);
  const owner = provisionerCall ?? createPersistentSubstrateControl(config.provisioner);
  async function saved(
    verificationID: string,
    attemptID: string,
    sql = database.client,
  ): Promise<Provision> {
    const [selected] = await drizzleTransaction(sql)
      .select({
        ownerId: substrateProvision.ownerId,
        runtimeAttemptId: substrateProvision.runtimeAttemptId,
        generation: substrateProvision.generation,
        intent: query<Provision["intent"]>`${substrateProvision.intent}`,
        resources: substrateProvision.resources,
      })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, verificationID),
          eq(substrateProvision.kind, "verification"),
          eq(substrateProvision.runtimeAttemptId, attemptID),
        ),
      );
    if (
      !selected?.runtimeAttemptId ||
      runtimeIdentity(verificationID, selected.generation).attemptID !== selected.runtimeAttemptId
    )
      throw new Error(
        "Native Verification configuration or deterministic identity differs from immutable intent",
      );
    const desired = await resolveProjectSubstrateConfig(sql, config);
    const retained = retainedSubstrateConfiguration(desired, selected.intent.configuration, {
      allowRevokedEgress: true,
    });
    return {
      ownerId: selected.ownerId,
      runtimeAttemptId: selected.runtimeAttemptId,
      generation: selected.generation,
      retained,
      intent: selected.intent,
      ...readProvisionResources(selected.resources),
    };
  }
  function execution(verificationID: string, row: Provision) {
    const config = row.retained;
    const bound: SubstrateVerificationConfiguration = {
      ...buildBoundSubstrateBase(
        config,
        { ...row, templateSHA256: row.intent.templateSHA256 },
        "Native Verification provisioning outcome is unconfirmed",
      ),
      verificationID,
      environment: row.intent.environment,
    };
    return createSubstrateExecution(database, hub, secret, bound, shutdownCoding, editor);
  }
  async function hasRetryablePredecessor(
    db: ReturnType<typeof drizzleTransaction>,
    verificationID: string,
    previousAttemptID: string,
  ) {
    const [replacement] = await db
      .select({ id: verification.id })
      .from(verification)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, previousAttemptID))
      .where(
        and(
          eq(verification.id, verificationID),
          isNull(verification.runtimeAttemptId),
          eq(verification.state, "pending"),
          eq(runtimeAttempt.verificationId, verification.id),
          eq(runtimeAttempt.state, "stopped"),
          isNotNull(runtimeAttempt.deletedAt),
          exists(
            db
              .select({ id: auditEvent.id })
              .from(auditEvent)
              .where(
                and(
                  eq(auditEvent.kind, "usage.policy_command"),
                  eq(auditEvent.scopeType, "execution_policy"),
                  eq(
                    auditEvent.scopeId,
                    query`'checks-bootstrap-retry:' || ${verification.changeId}::text`,
                  ),
                  eq(
                    query`${auditEvent.payload}->'input'->>'verificationID'`,
                    query`${verification.id}::text`,
                  ),
                  eq(
                    query`${auditEvent.payload}->'input'->>'runtimeAttemptID'`,
                    query`${runtimeAttempt.id}::text`,
                  ),
                  eq(
                    query`${auditEvent.payload}->'result'->>'runtimeAttemptID'`,
                    query`${runtimeAttempt.id}::text`,
                  ),
                  eq(query`${auditEvent.payload}->'result'->>'state'`, "failed"),
                ),
              ),
          ),
        ),
      );
    return Boolean(replacement);
  }

  async function resolveVerificationPlan(
    sql: Database["client"],
    verificationID: string,
    userID: string,
  ) {
    const db = drizzleTransaction(sql);
    const [previous] = await db
      .select({
        attemptID: query<string>`${substrateProvision.runtimeAttemptId}`,
        generation: substrateProvision.generation,
        intent: query<Provision["intent"]>`${substrateProvision.intent}`,
      })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, verificationID),
          eq(substrateProvision.kind, "verification"),
        ),
      )
      .orderBy(desc(substrateProvision.generation))
      .limit(1);
    // A saved explicit retry releases only its exact cleaned-up predecessor.
    // Provisioning without an Attempt, lost replies and retained executions
    // continue observing their original names, never allocate a successor.
    const replacement = previous
      ? await hasRetryablePredecessor(db, verificationID, previous.attemptID)
      : false;
    const prior = replacement ? undefined : previous;
    const oomStepFrom = replacement
      ? await previousCrashedOomResources(sql, verificationID, "verification")
      : null;
    const desired = await resolveProjectSubstrateConfig(sql, config, {
      applyTier: true,
      oomStepFrom,
    });
    const selectedConfiguration = prior
      ? retainedSubstrateConfiguration(desired, prior.intent.configuration)
      : desired;
    const generation = replacement ? (previous?.generation ?? 0) + 1 : (prior?.generation ?? 1);
    const attemptID = runtimeIdentity(verificationID, generation).attemptID;
    const scope = await sql.begin((tx) =>
      substrateVerificationAuthorityIn(tx, config.projectID, verificationID, userID, attemptID),
    );
    const environment = prior?.intent.environment ??
      (await readProjectEnvironmentIn(sql, config.projectID, "development")) ?? {
        version: 0,
        secretKey: null,
      };
    return { prior, selectedConfiguration, generation, attemptID, scope, environment };
  }

  return {
    async forAttempt(attemptID: string) {
      const [row] = await database.db
        .select({ verificationID: substrateProvision.ownerId })
        .from(substrateProvision)
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, substrateProvision.runtimeAttemptId))
        .where(
          and(
            eq(substrateProvision.kind, "verification"),
            eq(runtimeAttempt.id, attemptID),
            eq(runtimeAttempt.projectId, config.projectID),
            eq(runtimeAttempt.verificationId, substrateProvision.ownerId),
            eq(runtimeAttempt.isolatedKind, "verification"),
            isNull(runtimeAttempt.workspaceId),
          ),
        );
      return row
        ? execution(row.verificationID, await saved(row.verificationID, attemptID))
        : undefined;
    },
    async recover() {
      const rows = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .innerJoin(
          substrateProvision,
          and(
            eq(substrateProvision.kind, "verification"),
            eq(substrateProvision.runtimeAttemptId, runtimeAttempt.id),
          ),
        )
        .where(
          and(
            eq(runtimeAttempt.projectId, config.projectID),
            inArray(runtimeAttempt.state, ["starting", "ready"]),
            isNull(runtimeAttempt.stopIntendedAt),
          ),
        );
      for (const row of rows) {
        try {
          await (await this.forAttempt(row.id))?.recover();
        } catch (cause) {
          reportFailure("Verification recovery skipped an attempt")(cause);
        }
      }
    },
    async start(verificationID: string, userID: string) {
      const row = await withAdvisoryLock(
        database,
        `native-verification:${verificationID}`,
        async (sql) => {
          await assertCurrentSubstrateDatabase(
            sql,
            config.database,
            "Native Verification database differs from its configuration",
          );
          const { prior, selectedConfiguration, generation, attemptID, scope, environment } =
            await resolveVerificationPlan(sql, verificationID, userID);
          const atespace = substrateAtespaceName(attemptID, selectedConfiguration.atespace);
          const forgeURL = new URL(substrateRepositoryCloneURL(scope.repository, config)).origin;
          const nativeProject = await nativeProjectConfiguration(
            prior?.intent.projectTemplate,
            readConfiguration,
            scope.repository,
            scope.revision,
            scope.actorTemplatePath,
          );
          // The initializer's private checkout marker is this Attempt, not a
          // product Workspace. No canonical Source or editor grant is allocated.
          const template = renderBoundSubstrateTemplate({
            config: selectedConfiguration,
            secret,
            attemptID,
            generation,
            revision: scope.revision,
            actorTemplatePath: scope.actorTemplatePath,
            projectTemplate: nativeProject.frozen,
            nativeProject: nativeProject.template,
            environmentVersion: environment.version,
            channels: [
              {
                name: "verification",
                kind: "verification",
                target: "http://127.0.0.1:4500",
                healthPath: "/health",
              },
            ],
            processes: [
              runtimeVerificationProcess({
                forgeURL,
                runnerUUID: scope.runnerUUID,
                runnerToken: scope.runnerToken,
                runnerLabel: "kabiro-verification",
                handle: scope.jobHandle,
              }),
            ],
            sourceWorkspaceID: attemptID,
          });
          const intent: Provision["intent"] = {
            configuration: selectedConfiguration,
            revision: scope.revision,
            repository: scope.repository,
            actorTemplatePath: scope.actorTemplatePath,
            projectTemplate: nativeProject.frozen,
            runnerUUID: scope.runnerUUID,
            jobHandle: scope.jobHandle,
            templateSHA256: substrateTemplateSHA256(template),
            environment,
          };
          if (!prior)
            await sql.begin(async (tx) => {
              await substrateVerificationAuthorityIn(
                tx,
                config.projectID,
                verificationID,
                userID,
                attemptID,
              );
              await drizzleTransaction(tx).insert(substrateProvision).values({
                ownerId: verificationID,
                kind: "verification",
                runtimeAttemptId: attemptID,
                generation,
                intent,
              });
            });
          const existing = await saved(verificationID, attemptID, sql);
          if (!isDeepStrictEqual(existing.intent, intent))
            throw new Error("Native Verification inputs differ from immutable provisioning intent");
          const identity = and(
            eq(substrateProvision.ownerId, verificationID),
            eq(substrateProvision.kind, "verification"),
            eq(substrateProvision.runtimeAttemptId, attemptID),
          );
          return provisionAndPrepareBoundResources(sql, {
            label: "Verification",
            atespace,
            ...(selectedConfiguration.atespace ? { sharedAtespace: true } : {}),
            editorPrincipal: config.editorPrincipal,
            template,
            templateSHA256: intent.templateSHA256,
            identity,
            editor,
            owner,
            read: () => saved(verificationID, attemptID, sql),
            authorize: () =>
              sql.begin((tx) =>
                substrateVerificationAuthorityIn(
                  tx,
                  config.projectID,
                  verificationID,
                  userID,
                  attemptID,
                ),
              ),
          });
        },
      );
      return execution(verificationID, row).start(userID);
    },
  };
}
