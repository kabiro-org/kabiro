import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { project, runtimeAttempt, substrateProvision } from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime/endpoints";
import { runtimeIdentity, runtimePublicationToken } from "#domain/runtime/identity";
import type { SystemContract } from "#domain/system-contract/system-contract";
import {
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { runtimeVerificationProcess } from "#runtime-kubernetes/verification-process";
import { projectAuthorityIn } from "../../platform/access/authority";
import { runtimeAppOrigins } from "./app-origins";
import { resolveRepositoryRevision } from "./git-http";
import {
  requireSubstrateActor,
  type SubstrateIsolatedConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import type { BoundNativeProvisioningFacts } from "./substrate-bound-provisioning";
import {
  retainedSubstrateConfiguration,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import {
  type SubstrateIsolatedOwner,
  type substrateIsolatedAuthorityIn,
  substrateIsolatedGrantIn,
} from "./substrate-isolated-grant";
import {
  assertCurrentSubstrateDatabase,
  buildAppChannels,
  declaredAppName,
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  type ProjectConfigurationReader,
  readProjectEnvironmentIn,
  renderBoundSubstrateTemplate,
  type SubstrateDatabase,
} from "./substrate-provisioning-shared";
import { actorRPCIn } from "./substrate-rpc-facts";

const stagingConfiguration = z.strictObject({
  actorTemplatePath: z.string().min(1),
  channels: z
    .array(
      z.strictObject({
        name: z.string(),
        kind: z.literal("app"),
        target: z.string(),
        healthPath: z.string(),
      }),
    )
    .min(1)
    .max(4),
  processes: z
    .array(
      z.strictObject({
        name: z.string(),
        label: z.string().optional(),
        command: z.array(z.string()).min(1),
      }),
    )
    .min(1)
    .max(4),
});

export type IsolatedProvision = BoundNativeProvisioningFacts & {
  ownerId: string;
  kind: "staging" | "publication";
  projectId: string;
  generation: number;
  runtimeAttemptId: string;
  intent: {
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
    declaration: z.infer<typeof stagingConfiguration> | null;
    templateSHA256: string;
  };
};

type IsolatedProvisionPhase =
  | {
      phase: "fresh-generation";
      generation: number;
      attemptID: string;
      config: SubstrateWorkspaceConfiguration;
    }
  | {
      phase: "continue-existing";
      generation: number;
      attemptID: string;
      config: SubstrateWorkspaceConfiguration;
      prior: { attemptID: string; generation: number; intent: IsolatedProvision["intent"] };
    };

export function classifyIsolatedRecoveryAction(state: string): "stop" | "start" | "recover" {
  if (["stop-intended", "stopping", "cleanup-failed"].includes(state)) return "stop";
  return state === "create-intended" ? "start" : "recover";
}

export async function classifyIsolatedProvisionPhase(
  sql: SubstrateDatabase["client"],
  config: SubstrateWorkspaceConfiguration,
  purpose: SubstrateIsolatedOwner,
): Promise<IsolatedProvisionPhase> {
  await assertCurrentSubstrateDatabase(
    sql,
    config.database,
    "Native isolated database differs from its installation",
  );
  const db = drizzleTransaction(sql);
  const [previous] = await db
    .select({
      attemptID: query<string>`${substrateProvision.runtimeAttemptId}`,
      generation: substrateProvision.generation,
      intent: query<IsolatedProvision["intent"]>`${substrateProvision.intent}`,
    })
    .from(substrateProvision)
    .where(
      and(
        eq(substrateProvision.ownerId, purpose.isolatedID),
        eq(substrateProvision.kind, purpose.isolatedKind),
        eq(substrateProvision.projectId, config.projectID),
      ),
    )
    .orderBy(desc(substrateProvision.generation))
    .limit(1);
  const [retired] =
    previous && purpose.isolatedKind === "staging" && !purpose.promotionID
      ? await db
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.id, previous.attemptID),
              eq(runtimeAttempt.state, "stopped"),
              isNotNull(runtimeAttempt.deletedAt),
            ),
          )
      : [];
  if (!previous || retired) {
    const generation = retired ? (previous?.generation ?? 0) + 1 : 1;
    return {
      phase: "fresh-generation",
      generation,
      attemptID: runtimeIdentity(purpose.isolatedID, generation).attemptID,
      config,
    };
  }
  return {
    phase: "continue-existing",
    generation: previous.generation,
    attemptID: runtimeIdentity(purpose.isolatedID, previous.generation).attemptID,
    config: retainedSubstrateConfiguration(config, previous.intent.configuration),
    prior: previous,
  };
}

export async function ensureStagingPreviewDecision(options: {
  sql: SubstrateDatabase["client"];
  projectID: string;
  userID: string;
  promotionID: string | undefined;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
}): Promise<{ action: "reuse-active"; attemptID: string } | { action: "provision" }> {
  const { sql, projectID, userID, promotionID, readContract } = options;
  await sql.begin((tx) => projectAuthorityIn(tx, userID, projectID));
  if (promotionID) return { action: "provision" };
  const db = drizzleTransaction(sql);
  const [selectedProject] = await db
    .select({
      repository: project.repositoryUrl,
      branch: project.defaultBranch,
      stagingPreview: project.stagingPreview,
    })
    .from(project)
    .where(eq(project.id, projectID));
  const preview = selectedProject?.stagingPreview ?? null;
  if (preview?.runtimeAttemptId) {
    const [current] = await db
      .select({ state: runtimeAttempt.state })
      .from(runtimeAttempt)
      .where(
        and(eq(runtimeAttempt.id, preview.runtimeAttemptId), isNotNull(runtimeAttempt.atespace)),
      );
    if (!current) throw new Error("Staging must use its original native execution identity");
    if (!["stopped", "create-intended"].includes(current.state))
      return { action: "reuse-active", attemptID: preview.runtimeAttemptId };
  }
  if (!preview) {
    if (!selectedProject) throw new Error("Staging Project is unavailable");
    const revision = await resolveRepositoryRevision(
      selectedProject.repository,
      selectedProject.branch,
    );
    await readContract(selectedProject.repository, revision);
    await sql.begin(async (tx) => {
      await projectAuthorityIn(tx, userID, projectID);
      await drizzleTransaction(tx)
        .update(project)
        .set({
          stagingPreview: { state: "pending", revision, runtimeAttemptId: null },
          updatedAt: query`now()`,
        })
        .where(and(eq(project.id, projectID), isNull(project.stagingPreview)));
    });
  }
  return { action: "provision" };
}

export function wrapStagingCapacityCall(options: {
  database: SubstrateDatabase;
  editor: SubstrateCall;
  projectID: string;
  row: IsolatedProvision;
  bound: SubstrateIsolatedConfiguration;
  selected: SubstrateWorkspaceConfiguration;
}): SubstrateCall {
  const { database, editor, projectID, row, bound, selected } = options;
  return async (method, request) => {
    try {
      return await editor(method, request);
    } catch (cause) {
      if (
        row.kind === "staging" &&
        method === "ResumeActor" &&
        cause instanceof SubstrateRPCError &&
        cause.code === "ResourceExhausted"
      ) {
        try {
          await database.client.begin(async (sql) => {
            const db = drizzleTransaction(sql);
            await substrateIsolatedGrantIn(
              sql,
              projectID,
              {
                isolatedID: row.ownerId,
                isolatedKind: row.kind,
                promotionID: row.intent.promotionID,
              },
              row.runtimeAttemptId,
              row.intent.createdBy,
            );
            const [binding] = await db
              .select()
              .from(runtimeAttempt)
              .where(
                and(
                  eq(runtimeAttempt.id, row.runtimeAttemptId),
                  isNotNull(runtimeAttempt.atespace),
                ),
              );
            const resumed = await actorRPCIn(sql, row.runtimeAttemptId, "resume", "initial");
            const intent = { ...bound, actorSelector: selected.workerSelector };
            const meta = binding?.meta ?? {};
            if (
              !binding?.atespace ||
              !meta.actorName ||
              !isDeepStrictEqual(meta.bindingIntent, intent) ||
              meta.createRejected ||
              binding.deleteIntendedAt ||
              binding.deletedAt ||
              (meta.checkpoint ?? null) !== null ||
              !resumed?.attempted ||
              resumed.outcome !== null ||
              resumed.originCheckpoint !== null ||
              resumed.actorUID !== binding.actorUid ||
              nativeActor.parse(binding.observation).metadata.version !== resumed.nativeVersion ||
              (await actorRPCIn(sql, row.runtimeAttemptId, "suspend", "initial"))
            )
              return;
            const actor = requireSubstrateActor(
              await editor("GetActor", {
                actor: { atespace: binding.atespace, name: meta.actorName },
              }),
              {
                ...binding,
                atespace: binding.atespace,
                actorName: meta.actorName,
                intent,
                actorUID: binding.actorUid,
                attemptedAt: meta.createAttemptedAt ?? null,
              },
            );
            if (
              actor.metadata.version !== resumed.nativeVersion ||
              actor.status.state !== "ACTOR_STATE_SUSPENDED" ||
              actor.status.workerAssignment ||
              actor.status.assignedNode ||
              actor.status.lastAssignedGeneration ||
              actor.status.snapshots?.length ||
              actor.sourceTag !== undefined
            )
              return;
            await db
              .update(runtimeAttempt)
              .set({
                state: "failed",
                failure:
                  "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.",
                updatedAt: query`now()`,
              })
              .where(
                and(
                  eq(runtimeAttempt.id, row.runtimeAttemptId),
                  eq(runtimeAttempt.state, "starting"),
                  isNull(runtimeAttempt.readyAt),
                  isNull(runtimeAttempt.stopIntendedAt),
                ),
              );
          });
        } catch {
          // Preserve original RPC error if reclassification fails.
        }
      }
      throw cause;
    }
  };
}

export async function buildIsolatedProvisionPlan(options: {
  sql: SubstrateDatabase["client"];
  secret: string;
  phase: IsolatedProvisionPhase;
  purpose: SubstrateIsolatedOwner;
  userID: string;
  scope: Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
  readConfiguration: ProjectConfigurationReader | undefined;
}) {
  const { sql, secret, phase, purpose, userID, scope, readContract, readConfiguration } = options;
  const { config: selected, generation, attemptID } = phase;
  const prior = phase.phase === "continue-existing" ? phase.prior : undefined;
  const currentEnvironment =
    purpose.isolatedKind === "staging"
      ? await readProjectEnvironmentIn(sql, selected.projectID, "main-preview")
      : undefined;
  const environment = prior?.intent.environment ?? {
    environment:
      purpose.isolatedKind === "staging" ? ("main-preview" as const) : ("development" as const),
    version: currentEnvironment?.version ?? 0,
    secretKey: currentEnvironment?.secretKey ?? null,
  };
  const connectorURL = new URL(selected.connectorURL);
  const kabiroOrigin = `https://${connectorURL.host}`;
  const runtimeAllowedHost = `.runtime.${connectorURL.hostname}`;
  const contract =
    purpose.isolatedKind === "staging"
      ? await readContract(scope.repository, scope.revision)
      : undefined;
  const declaration = contract
    ? stagingConfiguration.parse({
        actorTemplatePath: scope.actorTemplatePath,
        channels: buildAppChannels(contract),
        processes: contract.apps.map((app) => ({
          name: declaredAppName(app.id, contract.primaryApp),
          label: app.label,
          command: app.command,
        })),
      })
    : null;
  const origins = contract ? runtimeAppOrigins(kabiroOrigin, attemptID, contract) : undefined;
  const forgeURL =
    purpose.isolatedKind === "publication"
      ? new URL(substrateRepositoryCloneURL(scope.repository, selected)).origin
      : undefined;
  if (
    purpose.isolatedKind === "publication" &&
    (!forgeURL || !scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
  )
    throw new Error("Native publication requires its original bound runner and version");
  const publicationProcess =
    forgeURL && scope.runnerUUID && scope.runnerToken && scope.jobHandle && scope.version
      ? runtimeVerificationProcess({
          forgeURL,
          runnerUUID: scope.runnerUUID,
          runnerToken: scope.runnerToken,
          runnerLabel: "kabiro-publication",
          handle: scope.jobHandle,
          publication: {
            id: purpose.isolatedID,
            version: scope.version,
            credentialURL: new URL(
              `/internal/releases/${purpose.isolatedID}/credentials`,
              kabiroOrigin,
            ).href,
            credentialToken: runtimePublicationToken(secret, purpose.isolatedID),
            registryURL: forgeURL,
          },
        })
      : undefined;
  if (!declaration && !publicationProcess)
    throw new Error("Native isolated work requires its original executable owner");
  const nativeProject = await nativeProjectConfiguration(
    prior?.intent.projectTemplate,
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
    channels: declaration?.channels ?? [
      {
        name: "verification",
        kind: "verification",
        target: "http://127.0.0.1:4500",
        healthPath: "/health",
      },
    ],
    processes: declaration
      ? declaration.processes.map((process) => ({
          ...process,
          ...(origins
            ? {
                env: {
                  KABIRO_APP_ORIGINS: JSON.stringify(origins),
                  __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: runtimeAllowedHost,
                },
              }
            : {}),
        }))
      : publicationProcess
        ? [publicationProcess]
        : [],
    sourceWorkspaceID: attemptID,
  });
  const intent: IsolatedProvision["intent"] = {
    configuration: selected,
    createdBy: userID,
    promotionID: purpose.promotionID,
    revision: scope.revision,
    repository: scope.repository,
    actorTemplatePath: scope.actorTemplatePath,
    projectTemplate: nativeProject.frozen,
    runnerUUID: scope.runnerUUID,
    jobHandle: scope.jobHandle,
    version: scope.version,
    environment,
    declaration,
    templateSHA256: substrateTemplateSHA256(template),
  };
  return { template, intent };
}
