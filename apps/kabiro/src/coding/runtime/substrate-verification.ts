import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import type { RuntimeHub } from "./hub";
import type { IdlePreemptHandler } from "./idle";
import {
  type SubstrateVerificationConfiguration,
  substrateVerificationAuthorityIn,
  withRuntimeSingleflight,
} from "./substrate";
import {
  type FrozenProjectTemplate,
  type ProjectConfigurationReader,
  renderOwnedProjectTemplate,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { createSubstrateOwner, startOwnedSubstrateAttempt } from "./substrate-workspaces";

type VerificationIntent = {
  configuration: SubstrateWorkspaceConfiguration;
  revision: string;
  repository: string;
  actorTemplatePath: string;
  projectTemplate: FrozenProjectTemplate;
  runnerUUID: string;
  jobHandle: string;
  templateName?: string;
  templateSHA256: string;
  environment: { version: number; secretKey: string | null };
};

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
    editorCall,
    provisionerCall,
    preemptIdle,
    shutdownCoding,
    savedErrorMessage: "Native Verification configuration or identity differs from saved intent",
    attemptWhere: and(
      eq(runtimeAttempt.isolatedKind, "verification"),
      isNotNull(runtimeAttempt.verificationId),
      isNull(runtimeAttempt.workspaceId),
    ),
    recoverWhere: and(
      eq(runtimeAttempt.isolatedKind, "verification"),
      inArray(runtimeAttempt.state, ["starting", "ready"]),
    ),
    recoverLabel: "Verification recovery skipped an attempt",
    bindExtra: (row) => ({ verificationID: row.ownerId, environment: row.intent.environment }),
  });

  return {
    forAttempt: (attemptID: string) => runtime.forAttempt(attemptID),
    recover: runtime.recover,
    start(verificationID: string, userID: string) {
      return withRuntimeSingleflight(`native-verification:${verificationID}`, () =>
        startOwnedSubstrateAttempt<
          VerificationIntent,
          Awaited<ReturnType<typeof substrateVerificationAuthorityIn>>
        >(database.client, {
          config: runtime.config,
          ownerID: verificationID,
          userID,
          kind: "verification",
          editor: runtime.editor,
          owner: runtime.owner,
          isReplaceable: async (prev) => {
            const [hit] = await database.client`
              SELECT v.id FROM kabiro.verification v JOIN kabiro.runtime_attempt a ON a.id=${prev.attemptID}
              WHERE v.id=${verificationID} AND v.runtime_attempt_id IS NULL AND v.state='pending'
                AND a.verification_id=v.id AND a.state='stopped'
                AND v.meta->>'retryablePredecessorAttemptId'=${prev.attemptID}`;
            return Boolean(hit);
          },
          applyTier: () => true,
          authorizeIn: (tx, attemptID) =>
            substrateVerificationAuthorityIn(
              tx,
              runtime.config.projectID,
              verificationID,
              userID,
              attemptID,
            ),
          async buildPlan({ selected, scope, priorIntent }) {
            new URL(substrateRepositoryCloneURL(scope.repository, selected));
            const rendered = await renderOwnedProjectTemplate({
              sql: database.client,
              secret,
              config: selected,
              envName: priorIntent ? null : "development",
              priorTemplate: priorIntent?.projectTemplate,
              readConfiguration,
              repository: scope.repository,
              revision: scope.revision,
              actorTemplatePath: scope.actorTemplatePath,
            });
            return {
              template: rendered.template,
              revision: scope.revision,
              intent: {
                configuration: selected,
                revision: scope.revision,
                repository: scope.repository,
                actorTemplatePath: scope.actorTemplatePath,
                projectTemplate: rendered.projectTemplate,
                runnerUUID: scope.runnerUUID,
                jobHandle: scope.jobHandle,
                templateName: rendered.template.metadata.name,
                templateSHA256: rendered.templateSHA256,
                environment: priorIntent?.environment ??
                  rendered.envRow ?? { version: 0, secretKey: null },
              },
            };
          },
          executionFor: runtime.execution,
        }),
      );
    },
  };
}
