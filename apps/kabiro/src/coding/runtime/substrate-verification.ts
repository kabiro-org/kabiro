import { and, eq, inArray, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { runtimeAttempt, substrateProvision } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import { runtimeVerificationProcess } from "#runtime-kubernetes/agent-process";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateExecution,
  type SubstrateVerificationConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import {
  createSubstrateControls,
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  type ProjectConfigurationReader,
  readProjectEnvironmentIn,
  recoverProvisions,
  renderBoundSubstrateTemplate,
  type SubstrateWorkspaceConfiguration,
  VERIFICATION_CHANNEL,
} from "./substrate-configuration";
import { withRuntimeSingleflight } from "./substrate-grant";
import {
  type BoundNativeProvisioningFacts,
  buildBoundSubstrateBase,
  loadSavedProvision,
  provisionOwnedSubstrateAttempt,
} from "./substrate-provisioning";
import { substrateVerificationAuthorityIn } from "./substrate-verification-grant";

type Database = ReturnType<typeof createDatabase>;

type VerificationIntent = {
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

type Provision = BoundNativeProvisioningFacts & {
  ownerId: string;
  runtimeAttemptId: string;
  generation: number;
  retained: SubstrateWorkspaceConfiguration;
  intent: VerificationIntent;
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
  const { config, editor, owner } = createSubstrateControls(input, editorCall, provisionerCall);

  async function saved(
    verificationID: string,
    attemptID: string,
    sql = database.client,
  ): Promise<Provision> {
    const row = await loadSavedProvision<VerificationIntent>(
      sql,
      config,
      and(
        eq(substrateProvision.ownerId, verificationID),
        eq(substrateProvision.kind, "verification"),
        eq(substrateProvision.runtimeAttemptId, attemptID),
      ),
      "Native Verification configuration or identity differs from saved intent",
      (r) =>
        Boolean(r.runtimeAttemptId) &&
        runtimeIdentity(verificationID, r.generation).attemptID === r.runtimeAttemptId,
    );
    return { ...row, runtimeAttemptId: row.runtimeAttemptId as string };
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
      await recoverProvisions(rows, "Verification recovery skipped an attempt", async (row) => {
        await (await this.forAttempt(row.id))?.recover();
      });
    },
    async start(verificationID: string, userID: string) {
      const row = await withRuntimeSingleflight(`native-verification:${verificationID}`, () =>
        provisionOwnedSubstrateAttempt<
          VerificationIntent,
          Awaited<ReturnType<typeof substrateVerificationAuthorityIn>>,
          Provision
        >(database.client, {
          label: "Verification",
          dbError: "Native Verification database differs from its configuration",
          config,
          ownerID: verificationID,
          kind: "verification",
          editor,
          owner,
          isReplaceable: (prev) =>
            hasRetryablePredecessor(database.client, verificationID, prev.attemptID),
          applyTier: () => true,
          authorizeIn: (tx, attemptID) =>
            substrateVerificationAuthorityIn(
              tx,
              config.projectID,
              verificationID,
              userID,
              attemptID,
            ),
          async buildPlan({ selected, generation, attemptID, scope, priorIntent }) {
            const environment = priorIntent?.environment ??
              (await readProjectEnvironmentIn(
                database.client,
                config.projectID,
                "development",
              )) ?? {
                version: 0,
                secretKey: null,
              };
            const forgeURL = new URL(substrateRepositoryCloneURL(scope.repository, selected))
              .origin;
            const nativeProject = await nativeProjectConfiguration(
              priorIntent?.projectTemplate,
              readConfiguration,
              scope.repository,
              scope.revision,
              scope.actorTemplatePath,
            );
            const template = renderBoundSubstrateTemplate({
              config: selected,
              secret,
              attemptID,
              generation,
              revision: scope.revision,
              actorTemplatePath: scope.actorTemplatePath,
              projectTemplate: nativeProject.frozen,
              nativeProject: nativeProject.template,
              environmentVersion: environment.version,
              channels: VERIFICATION_CHANNEL,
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
            return {
              template,
              intent: {
                configuration: selected,
                revision: scope.revision,
                repository: scope.repository,
                actorTemplatePath: scope.actorTemplatePath,
                projectTemplate: nativeProject.frozen,
                runnerUUID: scope.runnerUUID,
                jobHandle: scope.jobHandle,
                templateSHA256: substrateTemplateSHA256(template),
                environment,
              },
            };
          },
          identity: (attemptID) =>
            and(
              eq(substrateProvision.ownerId, verificationID),
              eq(substrateProvision.kind, "verification"),
              eq(substrateProvision.runtimeAttemptId, attemptID),
            ),
          read: (attemptID) => saved(verificationID, attemptID, database.client),
        }),
      );
      return execution(verificationID, row).start(userID);
    },
  };
}
