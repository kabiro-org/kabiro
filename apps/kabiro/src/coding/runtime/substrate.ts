import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import type { RuntimeActorObservation } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  hashConnectorToken,
  resolveActorEgressRules,
  runtimeConnectorTokens,
  runtimeIdentity,
} from "#domain/runtime";
import {
  type NativeActor,
  nativeActor,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import { type CodingRuntimeShutdown, requireStoppedAgentInputsIn } from "../../agents/agent/api";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import {
  assertUntrashedChangeTicketIn,
  withRuntimeSingleflight,
} from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn } from "../../platform/usage/compute";
import { CommandError } from "../../shared/command-error";
import { removeRuntimeRepository } from "./git-http";
import type { RuntimeHub } from "./hub";
import {
  type IdlePreemptHandler,
  isResourceExhaustedError,
  resumeWithIdlePreemption,
} from "./idle";
import { trackNativeOperation } from "./native-lock";
import {
  absentBoundNativeResource,
  bindStagingPromotionAttemptIn,
  cachedPersistentControl,
  createOrGetNativeResource,
  deleteNativeResource,
  ensureActorEgressPolicy,
  ensureProjectBaseTag,
  extractPauseCheckpoint,
  extractPauseSnapshot,
  isolatedPrincipalIn,
  isSourceTagFallbackRPC,
  projectAtespaceName,
  retainedSourceIn,
  runtimePrincipalIn,
  type SubstrateActorObservation,
  type SubstrateDatabase,
  substrateActorView,
  substrateIsolatedAuthorityIn,
  substrateVerificationAuthorityIn,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
  toRuntimeActorObservation,
} from "./substrate-configuration";
import { substrateResourceReservation } from "./substrate-resources";
import {
  type PreauthorizedSubstrateGrant,
  type StartAttemptHooks,
  type SubstrateExecutionConfig,
  type SubstrateIsolatedConfiguration,
  substrateActorSelector,
} from "./substrate-template";

export {
  authorizeRuntimeSourceIn,
  type SubstrateIsolatedOwner,
  substrateIsolatedAuthorityIn,
  substrateStagingOwner,
  substrateVerificationAuthorityIn,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
} from "./substrate-configuration";
export {
  type PreauthorizedSubstrateGrant,
  type StartAttemptHooks,
  type SubstrateConfiguration,
  type SubstrateExecutionConfig,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
  substrateActorSelector,
  substrateTemplateSHA256,
} from "./substrate-template";
export { withRuntimeSingleflight };

type Database = ReturnType<typeof createDatabase>;
type Tx = DatabaseTransaction;
type SubstrateSQL = SubstrateDatabase["client"] | Tx;
type AttemptRow = {
  actorUID: string | null;
  state: string;
  readyAt: Date | null;
  stopped: boolean;
  deleted: boolean;
  checkpoint: unknown;
  observation: RuntimeActorObservation | null;
  workspaceKind: "personal" | "ticket" | null;
};

const STAGING_CAPACITY_FAILURE =
  "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.";

const extractReturnedActor = (response: unknown): NativeActor | null => {
  const raw =
    response && typeof response === "object" && "actor" in response
      ? (response as { actor?: unknown }).actor
      : response;
  const parsed = nativeActor.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

export function createSubstrateExecution(
  database: Database,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateExecutionConfig,
  shutdownCoding: CodingRuntimeShutdown,
  rpc?: SubstrateCall,
  preemptIdle?: IdlePreemptHandler,
) {
  const config = { ...input };
  const workspaceID = "workspaceID" in config ? config.workspaceID : undefined;
  const verificationID = "verificationID" in config ? config.verificationID : undefined;
  const isolated = "isolatedID" in config ? config : undefined;
  const ownerID = workspaceID ?? verificationID ?? isolated?.isolatedID;
  if (!ownerID) throw new Error("Native execution owner is missing");
  const attemptID = runtimeIdentity(ownerID, config.generation).attemptID;
  const atespace = config.atespace ?? projectAtespaceName(config.projectID);
  const templateName = config.templateName ?? "runtime";
  const actorName = `runtime-${attemptID.replaceAll("-", "")}`;
  const ref = { atespace, name: actorName };
  const call = rpc ?? cachedPersistentControl(config.connection);
  const tokens = runtimeConnectorTokens(secret, attemptID, config.generation);
  const endpoint = new URL(config.connectorURL);
  const { sourceTag: _sourceTag, ...configWithoutTag } = config;
  const retainedIntent = {
    ...configWithoutTag,
    actorSelector: config.workerSelector ?? substrateActorSelector(secret, attemptID),
  };
  const egressRules = resolveActorEgressRules({
    connectorHost: endpoint.hostname,
    connectorPort: Number(endpoint.port || 443),
    egressHosts: config.egressHosts,
    openRegistryEgress: config.openRegistryEgress,
    // Only release publication actors strip default package-registry egress.
    isolated: isolated?.isolatedKind === "publication",
  });

  const locked = <T>(action: (sql: Database["client"]) => Promise<T>) =>
    trackNativeOperation(
      withRuntimeSingleflight(`runtime:${ownerID}`, () => action(database.client)),
    );
  const getActor = () => absentBoundNativeResource(call, "GetActor", { actor: ref });
  const ensureEgress = (readyAt?: Date | null) =>
    readyAt != null ? Promise.resolve() : ensureActorEgressPolicy(call, ref, egressRules);
  const allow = (uid: string) =>
    hub.allow(
      attemptID,
      config.generation,
      hashConnectorToken(tokens.parent),
      hashConnectorToken(tokens.child),
      uid,
    );
  const notifyUpdated = async (sql: SubstrateSQL, rows: { id: string }[]) => {
    if (rows.length) await notifyRuntimeAttemptById(sql, attemptID);
  };

  const findAttemptRow = async (sql: SubstrateSQL = database.client): Promise<AttemptRow | null> =>
    (
      await sql<AttemptRow[]>`
        SELECT a.actor_uid AS "actorUID", a.state, a.ready_at AS "readyAt",
          a.state = 'stopped' AS stopped, a.deleted_at IS NOT NULL AS deleted,
          NULLIF(a.meta->'checkpoint','null'::jsonb) AS checkpoint, a.observation, w.kind AS "workspaceKind"
        FROM kabiro.runtime_attempt a LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
        WHERE a.id=${attemptID} AND a.atespace IS NOT NULL`
    )[0] ?? null;
  const loadAttemptRow = async (sql: SubstrateSQL = database.client): Promise<AttemptRow> => {
    const row = await findAttemptRow(sql);
    if (!row) throw new Error("Native attempt binding not found");
    return row;
  };

  async function remember(sql: SubstrateSQL, value: unknown): Promise<NativeActor> {
    const actor = nativeActor.parse(value);
    const [res] = await sql<{ id: string }[]>`
      UPDATE kabiro.runtime_attempt
      SET actor_uid = COALESCE(actor_uid, ${actor.metadata.uid}::uuid),
          observation = ${JSON.stringify(toRuntimeActorObservation(actor))}::text::jsonb
      WHERE id=${attemptID} AND deleted_at IS NULL AND (actor_uid IS NULL OR actor_uid=${actor.metadata.uid}::uuid)
      RETURNING id`;
    if (!res) throw new Error("Native current Actor UID binding changed");
    return actor;
  }

  async function observeValue(sql: SubstrateSQL, value: unknown, clearWait = true) {
    const actor = await remember(sql, value);
    if (
      clearWait &&
      (verificationID || workspaceID) &&
      ["ACTOR_STATE_RESUMING", "ACTOR_STATE_RUNNING"].includes(actor.status.state)
    ) {
      await notifyUpdated(
        sql,
        await sql<{ id: string }[]>`
          UPDATE kabiro.runtime_attempt SET meta = meta - 'computeWaitReason', updated_at = now()
          WHERE id=${attemptID} AND meta->>'computeWaitReason' = 'compute-capacity' AND state IN ('starting','ready')
          RETURNING id`,
      );
    }
    return actor;
  }

  async function observe(sql: SubstrateSQL): Promise<NativeActor> {
    const value = await getActor();
    if (!value) throw new Error("Original native Actor not observed");
    return observeValue(sql, value);
  }

  async function recordCrash(sql: Database["client"], actor: NativeActor) {
    if (actor.status.state !== "ACTOR_STATE_CRASHED") return;
    const failure =
      actor.status.crash?.message === "killed for exceeding its memory limit"
        ? "Native execution exceeded its memory limit. Its latest filesystem state is not a confirmed recovery point; retained resources were not reverted or replaced."
        : "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
    await notifyUpdated(
      sql,
      await sql<{ id: string }[]>`
        UPDATE kabiro.runtime_attempt SET state='failed', failure=${failure}, updated_at=now()
        WHERE id=${attemptID} AND state IN ('starting','ready','paused','failed')
          AND (state <> 'failed' OR failure IS DISTINCT FROM ${failure})
        RETURNING id`,
    );
  }

  const authorizeGrant = (
    sql: Database["client"],
    userID: string,
    newExecution = false,
    sourceOnly: boolean | "start" = false,
  ) =>
    sql.begin(async (tx) => {
      if (sourceOnly === true) {
        if (!workspaceID || verificationID || isolated)
          throw new CommandError("forbidden", "Current Workspace Source grant required");
        const ws = await workspaceAuthorityIn(tx, workspaceID, userID);
        const retained = await retainedSourceIn(tx, workspaceID, attemptID);
        if (!retained || retained.projectID !== config.projectID)
          throw new CommandError("conflict", "Current retained Actor Source grant required");
        return ws;
      }
      if (verificationID)
        return substrateVerificationAuthorityIn(
          tx,
          config.projectID,
          verificationID,
          userID,
          attemptID,
        );
      if (isolated)
        return substrateIsolatedAuthorityIn(tx, config.projectID, isolated, userID, attemptID);
      if (!workspaceID) throw new Error("Native Workspace identity is missing");
      const ws = await substrateWorkspaceGrantIn(
        database,
        tx,
        workspaceID,
        userID,
        newExecution,
        sourceOnly === "start",
      );
      if (ws.projectID !== config.projectID)
        throw new CommandError("forbidden", "Native Workspace Project differs from its grant");
      return ws;
    });

  async function linkIsolatedOwnerIn(
    tx: Tx,
    pid: string,
    owner: SubstrateIsolatedConfiguration,
    revision: string,
  ) {
    if (owner.isolatedKind === "learning") {
      const [linked] = await tx<{ id: string }[]>`
        SELECT id FROM kabiro.learning_review WHERE id=${owner.isolatedID} AND project_id=${pid} AND state='running'`;
      if (!linked) throw new Error("Learning review owner changed before binding");
      return;
    }
    if (owner.isolatedKind === "publication") {
      const [linked] = await tx<{ id: string }[]>`
        UPDATE kabiro.project_release
        SET attempt = attempt || jsonb_build_object('runtimeAttemptId', ${attemptID}::text, 'updatedAt', now()::text)
        WHERE attempt IS NOT NULL AND (id=${owner.isolatedID} OR attempt->>'id'=${owner.isolatedID})
          AND (attempt->>'runtimeAttemptId') IS NULL AND attempt->>'state'='running' RETURNING id`;
      if (!linked) throw new Error("Publication execution owner changed before binding");
      await notifyInvalidation(tx, [
        { projectId: pid, scope: "system" },
        { projectId: pid, scope: "releases" },
      ]);
      return;
    }
    if (owner.promotionID) {
      const cid = await bindStagingPromotionAttemptIn(tx, pid, owner.promotionID, attemptID);
      await notifyChangeById(tx, cid, { releases: true });
      return;
    }
    const [linked] = await tx<{ id: string }[]>`
      UPDATE kabiro.project
      SET staging_preview = jsonb_set(jsonb_set(staging_preview, '{state}', '"attached"'::jsonb), '{runtimeAttemptId}', to_jsonb(${attemptID}::text)),
          updated_at = now()
      WHERE id=${pid} AND staging_preview IS NOT NULL AND staging_preview->>'revision'=${revision}
        AND ((staging_preview->>'runtimeAttemptId') IS NULL
          OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt p WHERE p.id=(staging_preview->>'runtimeAttemptId')::uuid AND p.state='stopped'))
      RETURNING id`;
    if (!linked) throw new Error("Staging Preview changed before binding");
    await notifyInvalidation(tx, { projectId: pid, scope: "lifecycle" });
  }

  const buildEnvironmentIntent = () => {
    const env = config.environment;
    if (!env) return undefined;
    const environment = "isolatedID" in config ? config.environment.environment : "development";
    if (
      (isolated?.isolatedKind === "publication" || isolated?.isolatedKind === "learning") &&
      (environment !== "development" || env.version !== 0 || env.secretKey !== null)
    )
      throw new Error(`${isolated.isolatedKind} cannot inherit Project secrets`);
    return { environment, version: env.version, secretKey: env.secretKey };
  };

  async function insertIntentIn(
    tx: Tx,
    fields: {
      pid: string;
      revision: string;
      userID: string;
      changeId: string | null;
      sourceOnly: boolean;
      provisionIntent?: unknown;
    },
  ) {
    await admitComputeIn(tx, fields.pid, substrateResourceReservation(config));
    if (fields.changeId)
      await assertUntrashedChangeTicketIn(drizzleTransaction(tx), fields.changeId);
    const environmentIntent = buildEnvironmentIntent();
    const metaJson = JSON.stringify({
      parentConnectorTokenHash: hashConnectorToken(tokens.parent),
      actorName,
      bindingIntent: retainedIntent as Record<string, unknown>,
      ...(environmentIntent ? { environmentIntent } : {}),
      ...(workspaceID && fields.sourceOnly ? { sourceOnlyStart: true } : {}),
    });
    const appsJson = JSON.stringify(config.declaredApps ?? []);
    const provisionJson =
      fields.provisionIntent !== undefined ? JSON.stringify(fields.provisionIntent) : null;
    const [promoted] = await tx<{ id: string }[]>`
      UPDATE kabiro.runtime_attempt
      SET state='starting', atespace=${atespace}, declared_apps=${appsJson}::text::jsonb,
          revision=${fields.revision}, created_by=${fields.userID}, meta=${metaJson}::text::jsonb,
          provision_intent=COALESCE(provision_intent, ${provisionJson}::text::jsonb), updated_at=now()
      WHERE id=${attemptID} AND project_id=${fields.pid} AND generation=${config.generation} AND atespace IS NULL
      RETURNING id`;
    if (!promoted) {
      const isoKind = verificationID ? "verification" : (isolated?.isolatedKind ?? null);
      await tx`
        INSERT INTO kabiro.runtime_attempt(
          id, project_id, workspace_id, verification_id, isolated_owner_id, isolated_kind,
          change_id, declared_apps, generation, revision, state, created_by, atespace, meta, provision_intent)
        VALUES(
          ${attemptID}, ${fields.pid}, ${workspaceID ?? null}, ${verificationID ?? null}, ${isolated?.isolatedID ?? null},
          ${isoKind}, ${fields.changeId}, ${appsJson}::text::jsonb, ${config.generation}, ${fields.revision},
          'starting', ${fields.userID}, ${atespace}, ${metaJson}::text::jsonb, ${provisionJson}::text::jsonb)`;
    }
    await notifyRuntimeAttemptById(tx, attemptID);
  }

  async function linkOwnerAndInsertIntentIn(
    tx: Tx,
    userID: string,
    grant: PreauthorizedSubstrateGrant,
    sourceOnly: boolean,
    hooks?: StartAttemptHooks,
  ) {
    await hooks?.beforeInsertInTx?.(tx);
    const pid = config.projectID;
    const revision =
      grant.revision ??
      (verificationID
        ? (await substrateVerificationAuthorityIn(tx, pid, verificationID, userID, attemptID))
            .revision
        : isolated
          ? (await substrateIsolatedAuthorityIn(tx, pid, isolated, userID, attemptID)).revision
          : await substrateWorkspaceRevisionIn(tx, workspaceID ?? ""));
    await insertIntentIn(tx, {
      pid,
      revision,
      userID,
      changeId: workspaceID ? (grant.changeID ?? null) : null,
      sourceOnly,
      provisionIntent: hooks?.provisionIntent,
    });
    if (verificationID) {
      const [bound] = await tx<{ changeId: string }[]>`
        UPDATE kabiro.verification SET runtime_attempt_id=${attemptID}, state='runner-starting', updated_at=now()
        WHERE id=${verificationID} AND runtime_attempt_id IS NULL AND state IN ('pending','runner-starting','running')
        RETURNING change_id AS "changeId"`;
      if (!bound) throw new CommandError("conflict", "Verification is no longer active");
      await notifyChangeById(tx, bound.changeId);
    } else if (isolated) {
      await linkIsolatedOwnerIn(tx, pid, isolated, revision);
    } else if (grant.changeID) {
      const [updatedChange] = await tx<{ id: string }[]>`
        UPDATE kabiro.change SET runtime_attempt_id=${attemptID}, state='starting', failure=NULL, version=version+1
        WHERE id=${grant.changeID} AND cancel_requested_at IS NULL AND state NOT IN ('cancelling','cancelled','delivered')
        RETURNING id`;
      if (!updatedChange) throw new CommandError("conflict", "Change is no longer startable");
      await notifyChangeById(tx, grant.changeID);
    }
    await hooks?.afterInsertInTx?.(tx);
  }

  async function createActorOnce(sql: Database["client"], saved: AttemptRow) {
    const create = (includeTag: boolean) =>
      createOrGetNativeResource(call, "Actor", ref, {
        actor: {
          metadata: ref,
          actorTemplate: { atespace, name: templateName },
          workerSelector: { matchLabels: retainedIntent.actorSelector },
          ...(includeTag && config.sourceTag ? { sourceTag: config.sourceTag } : {}),
        },
      });
    let created: unknown;
    try {
      created = await create(true);
    } catch (error) {
      if (!config.sourceTag || !isSourceTagFallbackRPC(error)) throw error;
      delete config.sourceTag;
      await sql`UPDATE kabiro.runtime_attempt SET provision_intent = provision_intent - 'sourceTag' WHERE id=${attemptID} AND provision_intent IS NOT NULL`;
      created = await create(false);
    }
    const actor = await remember(sql, created);
    return { saved: { ...saved, actorUID: actor.metadata.uid }, actor };
  }

  async function suspendIn(sql: Database["client"]) {
    const saved = await loadAttemptRow(sql);
    if (saved.stopped || saved.deleted) throw new Error("Native Actor is stopped");
    const before = await observe(sql);
    if (
      !["ACTOR_STATE_RUNNING", "ACTOR_STATE_SUSPENDED", "ACTOR_STATE_SUSPENDING"].includes(
        before.status.state,
      )
    )
      throw new CommandError(
        "unavailable",
        "Native pause outcome is unsettled; no operation was repeated",
      );
    const alreadySuspended = before.status.state === "ACTOR_STATE_SUSPENDED";
    if (before.status.state === "ACTOR_STATE_RUNNING" && workspaceID) {
      const [active] = await sql<{ id: string }[]>`
        SELECT a.id FROM kabiro.runtime_attempt a WHERE a.id=${attemptID}
          AND (EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=a.change_id AND t.state IN ('pending','dispatching','running'))
            OR EXISTS(SELECT 1 FROM kabiro.change s WHERE s.session_runtime_attempt_id=a.id AND s.session_state IN ('starting','working')))`;
      if (active)
        throw new CommandError(
          "conflict",
          "Stop Coding before pausing this Workspace. File access may resume compute, never AI work.",
        );
    }
    hub.suspend(attemptID);
    const returned = alreadySuspended
      ? before
      : nativeActor.parse(
          (
            (await call("SuspendActor", {
              actor: ref,
              options: { mode: "DURABILITY_MODE_ASYNCHRONOUS" },
            })) as { actor?: unknown }
          )?.actor,
        );
    if (returned.status.state !== "ACTOR_STATE_SUSPENDED")
      throw new Error("Original native Actor is not suspended");
    hub.revoke(attemptID);
    const checkpointJson = JSON.stringify(extractPauseCheckpoint(returned));
    await notifyUpdated(
      sql,
      await sql<{ id: string }[]>`
        UPDATE kabiro.runtime_attempt
        SET state='paused',
            meta = meta || jsonb_build_object('checkpoint', ${checkpointJson}::text::jsonb),
            observation = ${alreadySuspended ? sql`observation` : sql`${JSON.stringify(toRuntimeActorObservation(returned))}::text::jsonb`},
            failure = CASE WHEN ready_at IS NULL THEN failure ELSE NULL END,
            updated_at = now()
        WHERE id=${attemptID} AND state <> 'stopped' RETURNING id`,
    );
    const envVersion = config.environment?.version;
    if (
      workspaceID &&
      (saved.workspaceKind === "ticket" || saved.workspaceKind === "personal") &&
      !isolated &&
      !verificationID &&
      !config.sourceTag &&
      saved.readyAt !== null &&
      saved.state === "ready" &&
      atespace.startsWith("proj-") &&
      templateName.startsWith("tpl-") &&
      envVersion != null
    ) {
      void trackNativeOperation(
        ensureProjectBaseTag(call, { atespace, templateName, envVersion, actorName }).catch(
          reportFailure("Project base tag creation failed"),
        ),
      );
    }
  }

  async function stopIn(sql: Database["client"]) {
    const saved = await loadAttemptRow(sql);
    if (!saved.deleted) {
      if (workspaceID) await requireStoppedAgentInputsIn(sql, attemptID);
      await shutdownCoding(attemptID);
      hub.suspend(attemptID);
      hub.revoke(attemptID);
      await deleteNativeResource(
        call,
        "actor",
        ref,
        saved.actorUID ?? undefined,
        saved.observation?.version,
        { onObserved: (v) => remember(sql, v).then(() => {}), throwOnError: true },
      );
      await removeRuntimeRepository(attemptID).catch(
        reportFailure("Runtime repository cleanup failed"),
      );
    }
    if (!saved.deleted || !saved.stopped) {
      await notifyUpdated(
        sql,
        await sql<{ id: string }[]>`
          UPDATE kabiro.runtime_attempt
          SET state='stopped', deleted_at = COALESCE(deleted_at, now()), updated_at=now()
          WHERE id=${attemptID} RETURNING id`,
      );
    }
  }

  async function handleResumeError(sql: Database["client"], cause: unknown, canWait: boolean) {
    if (isResourceExhaustedError(cause)) {
      if (canWait) {
        await sql<{ id: string }[]>`
          UPDATE kabiro.runtime_attempt SET meta = meta || '{"computeWaitReason":"compute-capacity"}'::jsonb, updated_at=now()
          WHERE id=${attemptID} AND state='starting' RETURNING id`
          .then((rows) => notifyUpdated(sql, rows))
          .catch(() => {});
        if (workspaceID)
          throw new CommandError(
            "unavailable",
            "Waiting for available compute capacity — will start automatically when a slot frees up.",
          );
      }
      if (isolated?.isolatedKind === "staging") {
        await sql<{ id: string }[]>`
          UPDATE kabiro.runtime_attempt SET state='failed', failure=${STAGING_CAPACITY_FAILURE}, updated_at=now()
          WHERE id=${attemptID} AND state='starting' AND ready_at IS NULL RETURNING id`
          .then((rows) => notifyUpdated(sql, rows))
          .catch(() => {});
      }
    }
    try {
      const parsed = nativeActor.safeParse(await getActor());
      if (parsed.success && parsed.data.status.state === "ACTOR_STATE_CRASHED")
        await recordCrash(sql, await observeValue(sql, parsed.data));
    } catch {
      /* Preserve original ResumeActor error if re-observation fails. */
    }
    throw cause;
  }

  const consumeResume = (sql: Database["client"], res: unknown, clearWait = true) => {
    const returned = extractReturnedActor(res);
    return returned ? observeValue(sql, returned, clearWait) : observe(sql);
  };

  async function dispatchResume(sql: Database["client"], userID: string | null) {
    const canWait = Boolean((verificationID || workspaceID) && userID);
    const canPreempt = Boolean(canWait || verificationID || isolated?.isolatedKind === "staging");
    let resumedResponse: unknown;
    try {
      resumedResponse = await resumeWithIdlePreemption(
        () => call("ResumeActor", { actor: ref }),
        attemptID,
        canPreempt,
        preemptIdle,
      );
    } catch (cause) {
      await handleResumeError(sql, cause, canWait);
    }
    const observed = await consumeResume(sql, resumedResponse, false);
    await recordCrash(sql, observed);
    return observed;
  }

  async function resumeActor(
    sql: Database["client"],
    initialSaved: AttemptRow,
    initialBefore: NativeActor,
    userID: string | null,
    egressEnsured = false,
  ) {
    let before = initialBefore;
    if (before.status.state === "ACTOR_STATE_SUSPENDED" && before.status.lastAssignedGeneration) {
      const savedUUID = (initialSaved.checkpoint as { uuid?: string } | null)?.uuid ?? null;
      const actual = extractPauseSnapshot(before);
      if (actual && actual.uuid !== savedUUID) {
        await suspendIn(sql);
        before = await observe(sql);
      }
    }
    if (before.status.state === "ACTOR_STATE_RUNNING") {
      allow(before.metadata.uid);
      return before;
    }
    if (before.status.state === "ACTOR_STATE_RESUMING") {
      if (!userID) {
        allow(before.metadata.uid);
        return before;
      }
      if (!egressEnsured) await ensureEgress(initialSaved.readyAt);
      allow(before.metadata.uid);
      return consumeResume(sql, await call("ResumeActor", { actor: ref }));
    }
    if (before.status.state === "ACTOR_STATE_CRASHED") await recordCrash(sql, before);
    if (before.status.state !== "ACTOR_STATE_SUSPENDED")
      throw new CommandError(
        "unavailable",
        "Native Actor is not suspended; cannot resume right now",
      );
    if (!egressEnsured) await ensureEgress(initialSaved.readyAt);
    await notifyUpdated(
      sql,
      await sql<{ id: string }[]>`
        UPDATE kabiro.runtime_attempt
        SET state='starting', failure=NULL, meta = meta - 'computeWaitReason', updated_at=now()
        WHERE id=${attemptID} AND state <> 'stopped' RETURNING id`,
    );
    allow(before.metadata.uid);
    return dispatchResume(sql, userID);
  }

  async function ensureSuccessorEligible(sql: Database["client"]) {
    const [prior] = await sql<
      { id: string; generation: number; state: string; actorUID: string | null }[]
    >`SELECT id, generation::int AS generation, state, actor_uid AS "actorUID" FROM kabiro.runtime_attempt
      WHERE atespace IS NOT NULL AND (${workspaceID ? sql`workspace_id=${workspaceID} OR id=${attemptID}` : sql`id=${attemptID}`})
      ORDER BY generation DESC LIMIT 1`;
    if (!prior) {
      if (workspaceID && config.generation !== 1)
        throw new Error("Native Workspace begins with generation one");
      return;
    }
    if (
      !workspaceID ||
      !prior.actorUID ||
      prior.id === attemptID ||
      prior.generation + 1 !== config.generation ||
      prior.state !== "stopped"
    )
      throw new Error("Native Workspace successor requires confirmed cleanup of its predecessor");
  }

  async function recoverIn(sql: Database["client"]) {
    const saved = await findAttemptRow(sql);
    if (!saved) return;
    if (saved.deleted) {
      if (!saved.stopped) await stopIn(sql);
      return;
    }
    if (saved.stopped || !saved.actorUID) return;
    const actor = await observe(sql);
    switch (actor.status.state) {
      case "ACTOR_STATE_CRASHED":
        return recordCrash(sql, actor);
      case "ACTOR_STATE_RESUMING": {
        const principal = await sql.begin((tx) =>
          verificationID
            ? isolatedPrincipalIn(tx, attemptID, ["verification"])
            : isolated
              ? isolatedPrincipalIn(tx, attemptID, ["staging", "publication", "learning"])
              : runtimePrincipalIn(tx, attemptID, Boolean(workspaceID)),
        );
        return void (await resumeActor(sql, saved, actor, principal));
      }
      case "ACTOR_STATE_SUSPENDED":
        if (saved.state === "ready") await suspendIn(sql);
        return;
      case "ACTOR_STATE_RUNNING": {
        const retained =
          workspaceID && (await sql.begin((tx) => retainedSourceIn(tx, workspaceID, attemptID)));
        if (retained || ["starting", "ready"].includes(saved.state)) allow(actor.metadata.uid);
        return;
      }
    }
  }

  type StartArgs = [
    userID: string,
    sourceOnly?: boolean,
    preauthorizedGrant?: PreauthorizedSubstrateGrant,
    hooks?: StartAttemptHooks,
  ];
  async function startIn(
    sql: Database["client"],
    userID: string,
    sourceOnly = false,
    preauthorizedGrant?: PreauthorizedSubstrateGrant,
    hooks?: StartAttemptHooks,
  ) {
    const grant: PreauthorizedSubstrateGrant =
      preauthorizedGrant ?? (await authorizeGrant(sql, userID, true, sourceOnly ? "start" : false));
    if (grant.projectID !== config.projectID)
      throw new CommandError("forbidden", "Substrate grant project mismatch");
    if (
      workspaceID &&
      !grant.changeID &&
      (!grant.ownerID ||
        personalWorkspaceIdentity(config.projectID, grant.ownerID).workspaceID !== workspaceID)
    )
      throw new CommandError("forbidden", "Native owned Workspace identity differs");
    let saved = await findAttemptRow(sql);
    if (!saved) {
      await ensureSuccessorEligible(sql);
      await sql.begin((tx) => linkOwnerAndInsertIntentIn(tx, userID, grant, sourceOnly, hooks));
      saved = await loadAttemptRow(sql);
    }
    if (saved.stopped || saved.deleted)
      throw new Error("Native name is retired; it cannot be recreated");
    if (!saved.actorUID) await hooks?.beforeCreate?.();
    let actor: NativeActor;
    if (!saved.actorUID) ({ saved, actor } = await createActorOnce(sql, saved));
    else actor = await observe(sql);
    await ensureEgress(saved.readyAt);
    actor = await resumeActor(sql, saved, actor, userID, true);
    if (actor.status.state === "ACTOR_STATE_RUNNING") allow(actor.metadata.uid);
    return attemptID;
  }

  return {
    recover: () => locked(recoverIn),
    start: (...args: StartArgs) => locked((sql) => startIn(sql, ...args)),
    startUnlocked: (sql: Database["client"], ...args: StartArgs) =>
      trackNativeOperation(startIn(sql, ...args)),
    get: (): Promise<SubstrateActorObservation> =>
      locked(async (sql) => {
        const saved = await loadAttemptRow(sql);
        if (saved.deleted) return { engine: "substrate", state: "deleted" };
        const actor = saved.actorUID
          ? await observe(sql)
          : await getActor().then((v) => (v ? remember(sql, v) : null));
        if (!actor) return { engine: "substrate", state: "pending" };
        await recordCrash(sql, actor);
        return substrateActorView(actor);
      }),
    resume: (userID: string, sourceOnly = false) =>
      locked(async (sql) => {
        await authorizeGrant(sql, userID, true, sourceOnly);
        const saved = await loadAttemptRow(sql);
        if (saved.stopped || saved.deleted) throw new Error("Native Actor is stopped");
        const actor = await resumeActor(sql, saved, await observe(sql), userID);
        await recordCrash(sql, actor);
        return substrateActorView(actor);
      }),
    suspend: () => locked(suspendIn),
    stop: () => locked(stopIn),
    stopUnlocked: (sql: Database["client"]) => stopIn(sql),
    authorizeConnector(request: Request) {
      if (
        request.headers.get("x-kabiro-runtime-attempt") !== attemptID ||
        request.headers.get("x-kabiro-runtime-generation") !== String(config.generation)
      )
        return false;
      const authorize = async () => {
        const [row] = await database.client<{ actorUID: string | null; state: string }[]>`
          SELECT actor_uid AS "actorUID", state FROM kabiro.runtime_attempt
          WHERE id=${attemptID} AND generation=${config.generation} AND deleted_at IS NULL AND state <> 'stopped'
            AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=kabiro.runtime_attempt.workspace_id AND n.generation>kabiro.runtime_attempt.generation)`;
        if (!row?.actorUID || request.headers.get("x-kabiro-runtime-actor-uid") !== row.actorUID)
          return false;
        const retainedParent = Boolean(
          workspaceID && request.headers.get("x-kabiro-connector-role") === "parent",
        );
        return (
          ["starting", "ready"].includes(row.state) || (retainedParent && row.state === "failed")
        );
      };
      return trackNativeOperation(authorize()).catch(() => false);
    },
  };
}
