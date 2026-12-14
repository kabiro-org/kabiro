import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import type { RuntimeHub } from "./hub";
import type { SubstrateVerificationConfiguration } from "./substrate";
import { substrateVerificationAuthorityIn, withRuntimeSingleflight } from "./substrate-authority";
import type {
  FrozenProjectTemplate,
  ProjectConfigurationReader,
  SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import {
  createSubstrateOwner,
  provisionOwnedSubstrateAttempt,
  renderOwnedProjectTemplate,
  type SavedProvisionRow,
} from "./substrate-provisioning";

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

async function hasRetryablePredecessor(
  sql: Database["client"],
  verificationID: string,
  previousAttemptID: string,
) {
  const [row] = await sql`
    SELECT v.id FROM kabiro.verification v
    JOIN kabiro.runtime_attempt a ON a.id=${previousAttemptID}
    WHERE v.id=${verificationID} AND v.runtime_attempt_id IS NULL AND v.state='pending'
      AND a.verification_id=v.id AND a.state='stopped'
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
  const runtime = createSubstrateOwner<VerificationIntent, SubstrateVerificationConfiguration>({
    database,
    hub,
    secret,
    input,
    editorCall,
    provisionerCall,
    shutdownCoding,
    savedErrorMessage: "Native Verification configuration or identity differs from saved intent",
    unconfirmedMessage: "Native Verification provisioning outcome is unconfirmed",
    verifySaved: (r) =>
      Boolean(r.runtimeAttemptId) &&
      runtimeIdentity(r.ownerId, r.generation).attemptID === r.runtimeAttemptId,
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

  const saved = (verificationID: string, attemptID: string) =>
    runtime.loadByWhere(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.verificationId, verificationID),
        eq(runtimeAttempt.isolatedKind, "verification"),
      ),
    );

  return {
    forAttempt: (attemptID: string) => runtime.forAttempt(attemptID),
    recover: runtime.recover,
    async start(verificationID: string, userID: string) {
      const row = await withRuntimeSingleflight(`native-verification:${verificationID}`, () =>
        provisionOwnedSubstrateAttempt<
          VerificationIntent,
          Awaited<ReturnType<typeof substrateVerificationAuthorityIn>>,
          SavedProvisionRow<VerificationIntent>
        >(database.client, {
          config: runtime.config,
          ownerID: verificationID,
          userID,
          kind: "verification",
          editor: runtime.editor,
          owner: runtime.owner,
          isReplaceable: (prev) =>
            hasRetryablePredecessor(database.client, verificationID, prev.attemptID),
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
                templateSHA256: rendered.templateSHA256,
                environment: priorIntent?.environment ??
                  rendered.envRow ?? { version: 0, secretKey: null },
              },
            };
          },
          identity: (attemptID) =>
            and(
              eq(runtimeAttempt.id, attemptID),
              eq(runtimeAttempt.verificationId, verificationID),
              eq(runtimeAttempt.isolatedKind, "verification"),
            ),
          read: (attemptID) => saved(verificationID, attemptID),
        }),
      );
      return runtime.execution(row).start(userID);
    },
  };
}
