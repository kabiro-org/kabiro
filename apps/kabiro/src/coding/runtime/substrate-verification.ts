import { and, desc, eq, inArray, isNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { runtimeAttempt, substrateProvision } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import { runtimeVerificationProcess } from "#runtime-kubernetes/agent-process";
import {
  createPersistentSubstrateControl,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { reportFailure } from "../../platform/server/failure-log";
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
  type ProjectConfigurationReader,
  previousCrashedOomResources,
  provisionAndPrepareBoundResources,
  readProjectEnvironmentIn,
  readProvisionResources,
  renderBoundSubstrateTemplate,
  resolveProjectSubstrateConfig,
  substrateAtespaceName,
} from "./substrate-configuration";
import { withRuntimeSingleflight } from "./substrate-grant";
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

async function hasRetryablePredecessor(
  sql: Database["client"],
  verificationID: string,
  previousAttemptID: string,
) {
  const [row] = await sql`
    SELECT v.id FROM kabiro.verification v
    JOIN kabiro.runtime_attempt a ON a.id=${previousAttemptID}
    WHERE v.id=${verificationID} AND v.runtime_attempt_id IS NULL AND v.state='pending'
      AND a.verification_id=v.id AND a.state='stopped' AND a.deleted_at IS NOT NULL
      AND v.meta->>'retryablePredecessorAttemptId'=${previousAttemptID}`;
  return Boolean(row);
}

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
      throw new Error("Native Verification configuration or identity differs from saved intent");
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
    const bound: SubstrateVerificationConfiguration = {
      ...buildBoundSubstrateBase(
        row.retained,
        { ...row, templateSHA256: row.intent.templateSHA256 },
        "Native Verification provisioning outcome is unconfirmed",
      ),
      verificationID,
      environment: row.intent.environment,
    };
    return createSubstrateExecution(database, hub, secret, bound, shutdownCoding, editor);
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
      const row = await withRuntimeSingleflight(
        `native-verification:${verificationID}`,
        async () => {
          const sql = database.client;
          await assertCurrentSubstrateDatabase(
            sql,
            config.database,
            "Native Verification database differs from its configuration",
          );
          const [previous] = await drizzleTransaction(sql)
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
          const replacement = previous
            ? await hasRetryablePredecessor(sql, verificationID, previous.attemptID)
            : false;
          const prior = replacement ? undefined : previous;
          const desired = await resolveProjectSubstrateConfig(sql, config, {
            applyTier: true,
            oomStepFrom: replacement
              ? await previousCrashedOomResources(sql, verificationID, "verification")
              : null,
          });
          const selectedConfiguration = prior
            ? retainedSubstrateConfiguration(desired, prior.intent.configuration)
            : desired;
          const generation = replacement
            ? (previous?.generation ?? 0) + 1
            : (prior?.generation ?? 1);
          const attemptID = runtimeIdentity(verificationID, generation).attemptID;
          const scope = await sql.begin((tx) =>
            substrateVerificationAuthorityIn(
              tx,
              config.projectID,
              verificationID,
              userID,
              attemptID,
            ),
          );
          const environment = prior?.intent.environment ??
            (await readProjectEnvironmentIn(sql, config.projectID, "development")) ?? {
              version: 0,
              secretKey: null,
            };
          const forgeURL = new URL(
            substrateRepositoryCloneURL(scope.repository, selectedConfiguration),
          ).origin;
          const nativeProject = await nativeProjectConfiguration(
            prior?.intent.projectTemplate,
            readConfiguration,
            scope.repository,
            scope.revision,
            scope.actorTemplatePath,
          );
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
          if (!prior) {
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
          }
          return provisionAndPrepareBoundResources(sql, {
            label: "Verification",
            atespace: substrateAtespaceName(attemptID, selectedConfiguration.atespace),
            ...(selectedConfiguration.atespace ? { sharedAtespace: true } : {}),
            editorPrincipal: selectedConfiguration.editorPrincipal,
            template,
            templateSHA256: intent.templateSHA256,
            identity: and(
              eq(substrateProvision.ownerId, verificationID),
              eq(substrateProvision.kind, "verification"),
              eq(substrateProvision.runtimeAttemptId, attemptID),
            ),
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
