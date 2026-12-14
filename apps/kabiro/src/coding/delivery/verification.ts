import { and, eq, inArray, isNull, ne, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { verification as verificationTable } from "#db/schema";
import {
  verificationChangeScope,
  verificationDiagnosisInput,
  verificationRepairInstructions,
} from "#domain/agent-execution";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { broadcastWorkerGateForChangeIn } from "../../agents/conversations/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { lockChangeIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";
import { bounded, type DrizzleDB } from "./controller-projection";

// Retry only a queued workflow whose environment failed before accepting work.
export async function retryVerificationBootstrap(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  _commandID: string,
  verificationID: string,
  runtimeAttemptID: string,
) {
  return database.client.begin(async (sql) => {
    const locked = await lockChangeIn(sql, changeID);
    await projectDevelopmentAuthorityIn(sql, userID, locked.projectID);
    const [candidate] = await sql<{ diagnosis: unknown }[]>`
      SELECT NULLIF(v.meta->'diagnosis', 'null'::jsonb) AS diagnosis
      FROM kabiro.verification v
      JOIN kabiro.change change ON change.id=v.change_id AND change.head_sha=v.commit_sha
      JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id AND a.verification_id=v.id AND a.state='stopped'
      WHERE v.id=${verificationID} AND change.id=${changeID} AND change.state='active'
        AND (change.session_state IS NULL OR (change.session_state='committed' AND NOT change.session_stop_pending))
        AND ${submittedCandidate(sql)}
        AND v.state='failed' AND v.runtime_attempt_id=${runtimeAttemptID}
        AND (v.meta->>'runnerId') IS NULL AND v.action_run_id IS NOT NULL
        AND (v.meta->>'repairPromptedAt') IS NULL AND v.completed_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM kabiro.review_feedback WHERE change_id=change.id AND kind='thread' AND state<>'resolved')
      FOR UPDATE OF v`;
    const diagnosis = verificationDiagnosisInput.safeParse(candidate?.diagnosis);
    if (
      !locked.available ||
      !candidate ||
      !diagnosis.success ||
      diagnosis.data.kind !== "execution-failed" ||
      diagnosis.data.runtimeAttemptId !== runtimeAttemptID ||
      diagnosis.data.jobs.length !== 0
    )
      throw new CommandError(
        "conflict",
        "Retry checks only after the failed queued environment is cleaned up and the current implementation is submitted",
      );
    await sql`
      UPDATE kabiro.verification
      SET state='pending', runtime_attempt_id=NULL, summary=NULL, completed_at=NULL, updated_at=now(),
          meta=meta || jsonb_build_object('runnerUuid', NULL::text, 'runnerToken', NULL::text, 'diagnosis', NULL::jsonb, 'retryablePredecessorAttemptId', ${runtimeAttemptID}::text)
      WHERE id=${verificationID}`;
    await notifyChangeById(sql, changeID);
    return true;
  });
}

export const verificationWorkflowPath = ".forgejo/workflows/kabiro-verification.yml";
const WORKFLOW_ID = "kabiro-verification.yml";
const TERMINAL_RUN_STATUSES = new Set(["success", "failure", "cancelled", "skipped"]);
const TERMINAL_RUNTIME_STATES = new Set(["failed", "stopped"]);

type VerificationCandidate = {
  id: string;
  commitSHA: string | null;
  baseSHA: string;
  defaultBranch: string;
  userID: string;
};
type VerificationDiagnosis = ReturnType<typeof verificationDiagnosisInput.parse>;
type ForgeActionRun = Awaited<
  ReturnType<ReturnType<typeof createForgejoClient>["listActionRuns"]>
>[number];
type VerificationRow = {
  id: string;
  state: string;
  actionRunID: string | null;
  runtimeAttemptID: string | null;
  runtimeState: string | null;
  runtimeUpdatedAt: string | null;
  runtimeFailure: string | null;
  runnerID: string | null;
  runnerUUID: string | null;
  runnerToken: string | null;
  repairPromptedAt: string | null;
  diagnosis: unknown;
};

export type EphemeralRunnerRegistration = { id: number; uuid: string; token: string };

const runnerMetaPatch = (reg: EphemeralRunnerRegistration) =>
  query`${verificationTable.meta} || jsonb_build_object('runnerId', ${reg.id}::bigint, 'runnerUuid', ${reg.uuid}::text, 'runnerToken', ${reg.token}::text)`;

export async function registerEphemeralForgeRunner(options: {
  forge: Pick<ReturnType<typeof createForgejoClient>, "registerEphemeralRunner" | "deleteRunner">;
  repository: ForgeRepository;
  name: string;
  previousRunnerID?: number | null | undefined;
  persist: (registration: EphemeralRunnerRegistration) => Promise<boolean>;
  onRevokeFailure?: (registration: EphemeralRunnerRegistration) => Promise<void>;
}): Promise<EphemeralRunnerRegistration | null> {
  if (options.previousRunnerID)
    await options.forge.deleteRunner(options.repository, options.previousRunnerID);
  const registration = await options.forge.registerEphemeralRunner(
    options.repository,
    options.name,
  );
  if (await options.persist(registration)) return registration;
  try {
    await options.forge.deleteRunner(options.repository, registration.id);
  } catch (cause) {
    if (options.onRevokeFailure) await options.onRevokeFailure(registration);
    throw cause;
  }
  return null;
}

export async function teardownEphemeralRunnerResources(options: {
  stopRuntime?: (() => Promise<unknown>) | undefined;
  revokeRunner?: (() => Promise<unknown>) | undefined;
  swallowErrors?: boolean | undefined;
  stopLabel?: string | undefined;
}): Promise<void> {
  const swallow = options.swallowErrors ?? false;
  const tasks: Promise<unknown>[] = [];
  if (options.stopRuntime) {
    const task = options.stopRuntime();
    tasks.push(swallow ? task.catch(reportFailure(options.stopLabel ?? "Runtime stop")) : task);
  }
  if (options.revokeRunner) {
    const task = options.revokeRunner();
    tasks.push(swallow ? task.catch(() => {}) : task);
  }
  if (!tasks.length) return;
  const settled = await Promise.allSettled(tasks);
  if (!swallow) {
    const failed = settled.find((i) => i.status === "rejected");
    if (failed) throw failed.reason;
  }
}

export async function stopVerificationResources(
  deps: {
    db: Pick<DrizzleDB, "select" | "update" | "execute">;
    runtime: { stop(id: string): Promise<RuntimeAttemptView | null> };
    forge: Pick<ReturnType<typeof createForgejoClient>, "deleteRunner">;
  },
  repository: ForgeRepository,
  target: {
    id: string;
    runtimeAttemptID: string | null;
    runtimeState?: string | null | undefined;
    runnerID: string | null;
  },
  options?: { swallowErrors?: boolean },
): Promise<void> {
  const swallow = options?.swallowErrors ?? false;
  let stopRuntime: (() => Promise<unknown>) | undefined;
  if (target.runtimeAttemptID) {
    const attemptState =
      target.runtimeState !== undefined
        ? target.runtimeState
        : (
            await deps.db.execute<{ state: string }>(
              query`SELECT state FROM kabiro.runtime_attempt WHERE id=${target.runtimeAttemptID}`,
            )
          )[0]?.state;
    const skipStates = swallow ? ["stopping", "stopped"] : ["stopped"];
    if (attemptState && !skipStates.includes(attemptState)) {
      const attemptID = target.runtimeAttemptID;
      stopRuntime = () => deps.runtime.stop(attemptID);
    }
  }
  const revokeRunner = target.runnerID
    ? async () => {
        const runnerID = target.runnerID;
        if (!runnerID) return;
        await deps.forge.deleteRunner(repository, Number(runnerID));
        const [cleared] = await deps.db
          .update(verificationTable)
          .set({
            meta: query`${verificationTable.meta} || jsonb_build_object('runnerId', NULL::bigint)`,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(verificationTable.id, target.id),
              query`(${verificationTable.meta}->>'runnerId')::bigint = ${runnerID}::bigint`,
            ),
          )
          .returning({ changeId: verificationTable.changeId });
        if (cleared) await notifyChangeById(deps.db, cleared.changeId);
      }
    : undefined;
  return teardownEphemeralRunnerResources({
    stopRuntime,
    revokeRunner,
    swallowErrors: swallow,
    stopLabel: "Verification runtime stop",
  });
}

export function createDeliveryVerification(
  database: ReturnType<typeof createDatabase>,
  runtime: {
    startVerification(id: string, userID: string): Promise<RuntimeAttemptView | null>;
    stop(id: string): Promise<RuntimeAttemptView | null>;
  },
  forge: Pick<
    ReturnType<typeof createForgejoClient>,
    | "getFile"
    | "listActionRuns"
    | "diagnoseVerification"
    | "observeVerification"
    | "listFiles"
    | "registerEphemeralRunner"
    | "deleteRunner"
  >,
  agent: {
    prompt(
      changeID: string,
      text: string,
      userID: string,
      commandID: string,
      repair?: boolean,
    ): Promise<unknown>;
  },
  failedCorrections: (changeID: string) => Promise<number>,
) {
  const db = drizzleTransaction(database.client);
  const stopVerification = (
    repository: ForgeRepository,
    v: { id: string; runtimeAttemptID: string | null; runnerID: string | null },
  ) => stopVerificationResources({ db, runtime, forge }, repository, v, { swallowErrors: true });

  async function verificationCleanupConfirmed(verificationID: string): Promise<boolean> {
    const [confirmed] = await database.client`
      SELECT id FROM kabiro.verification v
      WHERE v.id=${verificationID} AND (v.meta->>'runnerId') IS NULL
        AND (v.runtime_attempt_id IS NULL OR EXISTS(
          SELECT 1 FROM kabiro.runtime_attempt a WHERE a.id=v.runtime_attempt_id AND a.state='stopped'))`;
    return Boolean(confirmed);
  }

  const readVerification = (changeID: string, commitSHA: string) =>
    database.client<VerificationRow[]>`
      SELECT v.id, v.state, v.action_run_id::text AS "actionRunID", v.runtime_attempt_id AS "runtimeAttemptID",
        a.state AS "runtimeState", a.updated_at::text AS "runtimeUpdatedAt", a.failure AS "runtimeFailure",
        v.meta->>'runnerId' AS "runnerID", v.meta->>'runnerUuid' AS "runnerUUID", v.meta->>'runnerToken' AS "runnerToken",
        v.meta->>'repairPromptedAt' AS "repairPromptedAt", NULLIF(v.meta->'diagnosis','null'::jsonb) AS diagnosis
      FROM kabiro.verification v LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
      WHERE v.change_id=${changeID} AND v.commit_sha=${commitSHA}`;

  async function isVerificationStillActive(verificationID: string): Promise<boolean> {
    const [current] = await database.client<{ active: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM kabiro.verification v
        JOIN kabiro.change c ON c.id=v.change_id JOIN kabiro.ticket t ON t.id=c.ticket_id
        WHERE v.id=${verificationID} AND v.state NOT IN ('succeeded','cancelled') AND v.commit_sha=c.head_sha
          AND c.state='active' AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL
          AND c.session_state IS DISTINCT FROM 'stopped' AND NOT c.session_stop_pending) AS active`;
    return current?.active === true;
  }

  async function ensureVerificationRecord(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    pullRequestNumber: number,
  ): Promise<VerificationRow | undefined> {
    const existing = await readVerification(change.id, commitSHA);
    if (existing[0]) return existing[0];
    const [candidateWorkflow, protectedWorkflow] = await Promise.all([
      forge.getFile(repository, verificationWorkflowPath, commitSHA),
      forge.getFile(repository, verificationWorkflowPath, change.defaultBranch),
    ]);
    if (candidateWorkflow !== protectedWorkflow)
      throw new Error("Change modifies the protected Kabiro Verification workflow");
    await database.client.begin(async (sql) => {
      const [active] = await sql<{ id: string }[]>`
        SELECT c.id FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
        WHERE c.id=${change.id} AND c.state='active' AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL
          AND c.session_state IS DISTINCT FROM 'stopped' AND NOT c.session_stop_pending
        FOR UPDATE OF c, t`;
      if (!active) return;
      const inserted = await drizzleTransaction(sql)
        .insert(verificationTable)
        .values({
          id: crypto.randomUUID(),
          changeId: change.id,
          commitSha: commitSHA,
          pullRequestNumber,
          createdBy: change.userID,
        })
        .onConflictDoNothing({ target: [verificationTable.changeId, verificationTable.commitSha] })
        .returning({ id: verificationTable.id });
      if (inserted.length > 0) await notifyChangeById(sql, change.id);
    });
    return (await readVerification(change.id, commitSHA))[0];
  }

  async function observeSuccessReceipt(
    repository: ForgeRepository,
    actionRunID: number,
    change: VerificationCandidate,
    commitSHA: string,
  ) {
    const receipt = await forge.observeVerification(repository, actionRunID, commitSHA);
    if (receipt.status !== "success" && receipt.status !== "unknown") return null;
    try {
      const [before, after] = await Promise.all([
        forge.listFiles(repository, change.baseSHA),
        forge.listFiles(repository, commitSHA),
      ]);
      receipt.changes = verificationChangeScope(change.baseSHA, before, after);
    } catch {
      receipt.changes = null;
    }
    return receipt;
  }

  async function triggerAutomaticRepair(
    change: VerificationCandidate,
    commitSHA: string,
    verification: VerificationRow,
    actionRunURL: string,
    diagnosis: VerificationDiagnosis,
  ): Promise<void> {
    if (!(await isVerificationStillActive(verification.id))) return;
    const [session] = await database.client<{ state: string | null }[]>`
      SELECT session_state AS state FROM kabiro.change WHERE id=${change.id}`;
    if (session?.state !== "committed") return;
    if ((await failedCorrections(change.id)) >= 3) {
      await database.client
        .begin((tx) =>
          broadcastWorkerGateForChangeIn(tx, {
            changeId: change.id,
            gate: "blocked",
            gateKey: `blocked:${change.id}:${verification.id}`,
            summary: "Verification failed 3 times. Review the failures and resume Build manually.",
          }),
        )
        .catch((cause) => reportFailure("delivery.broadcast-blocked", cause));
      throw new Error(
        "Automatic repair paused after three failed Verifications. Review the failures and resume Build manually.",
      );
    }
    await agent.prompt(
      change.id,
      verificationRepairInstructions({
        verificationId: verification.id,
        commit: commitSHA,
        runURL: actionRunURL,
        diagnosis,
      }),
      change.userID,
      verification.id,
      true,
    );
    const repaired = await database.client<{ id: string }[]>`
      UPDATE kabiro.verification SET meta=meta || jsonb_build_object('repairPromptedAt', now()::text), updated_at=now()
      WHERE id=${verification.id} AND (meta->>'repairPromptedAt') IS NULL RETURNING id`;
    if (repaired.length > 0) await notifyChangeById(db, change.id);
  }

  async function finalizeCompletedVerification(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRunURL: string,
    succeeded: boolean,
    recorded: { diagnosis: unknown } | undefined,
  ): Promise<void> {
    if (succeeded && recorded) {
      await database.client
        .begin((tx) =>
          broadcastWorkerGateForChangeIn(tx, {
            changeId: change.id,
            gate: "ready-for-review",
            gateKey: `ready-for-review:${change.id}:${verification.id}`,
            summary: "Checks passed — ready for review.",
          }),
        )
        .catch((cause) => reportFailure("delivery.broadcast-review", cause));
    }
    const persistedRaw = succeeded
      ? null
      : (recorded?.diagnosis ??
        verification.diagnosis ??
        (
          await database.client<
            { diagnosis: unknown }[]
          >`SELECT NULLIF(meta->'diagnosis','null'::jsonb) AS diagnosis FROM kabiro.verification WHERE id=${verification.id}`
        )[0]?.diagnosis);
    const persistedDiagnosis = persistedRaw ? verificationDiagnosisInput.parse(persistedRaw) : null;
    await stopVerification(repository, verification);
    if (!(await verificationCleanupConfirmed(verification.id))) return;
    if (
      !succeeded &&
      persistedDiagnosis?.kind === "check-failed" &&
      !verification.repairPromptedAt
    ) {
      await triggerAutomaticRepair(
        change,
        commitSHA,
        verification,
        actionRunURL,
        persistedDiagnosis,
      );
    }
  }

  async function settleCompletedActionRun(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRun: ForgeActionRun,
  ): Promise<void> {
    const succeeded = actionRun.status === "success";
    const diagnosis = succeeded
      ? null
      : verificationDiagnosisInput.parse(
          verification.diagnosis ??
            (await forge.diagnoseVerification(repository, actionRun.id, commitSHA)),
        );
    if (diagnosis?.kind === "pending" || !(await isVerificationStillActive(verification.id)))
      return;
    if (!succeeded && !diagnosis) throw new Error("Failed Verification requires its diagnosis");

    const receipt = succeeded
      ? await observeSuccessReceipt(repository, actionRun.id, change, commitSHA)
      : null;
    if ((succeeded && !receipt) || !(await isVerificationStillActive(verification.id))) return;

    const passSuffix = receipt?.complete ? "" : " Detailed check observations are incomplete.";
    const summary = bounded(
      diagnosis
        ? diagnosis.summary
        : `Forgejo Actions passed ${commitSHA.slice(0, 12)}.${passSuffix}`,
    );
    const nextState = succeeded ? "succeeded" : "failed";
    const diagnosisJson = diagnosis ? JSON.stringify(diagnosis) : null;
    const receiptJson = JSON.stringify({ receipt });
    const [recorded] = await database.client<{ changeId: string; diagnosis: unknown }[]>`
      UPDATE kabiro.verification
      SET state=${nextState}, summary=${summary}, completed_at=now(), updated_at=now(),
          meta=meta || jsonb_build_object('diagnosis', CASE WHEN ${succeeded} THEN
            CASE WHEN octet_length((COALESCE(NULLIF(meta->'diagnosis','null'::jsonb),'{}'::jsonb) || ${receiptJson}::jsonb)::text)<=24000
              THEN COALESCE(NULLIF(meta->'diagnosis','null'::jsonb),'{}'::jsonb) || ${receiptJson}::jsonb ELSE NULLIF(meta->'diagnosis','null'::jsonb) END
            ELSE ${diagnosisJson}::jsonb END)
      WHERE id=${verification.id} AND state NOT IN ('succeeded','cancelled')
        AND (NULLIF(meta->'diagnosis','null'::jsonb) IS NULL OR ${succeeded})
      RETURNING change_id AS "changeId", NULLIF(meta->'diagnosis','null'::jsonb) AS diagnosis`;
    if (recorded) await notifyChangeById(db, recorded.changeId);
    await finalizeCompletedVerification(
      change,
      commitSHA,
      repository,
      verification,
      actionRun.url,
      succeeded,
      recorded,
    );
  }

  async function ensureEphemeralRunner(
    change: VerificationCandidate,
    repository: ForgeRepository,
    verification: VerificationRow,
  ): Promise<boolean> {
    if (verification.runnerID && verification.runnerUUID && verification.runnerToken) return true;
    if (!(await isVerificationStillActive(verification.id))) return false;
    const registration = await registerEphemeralForgeRunner({
      forge,
      repository,
      name: `kabiro-${verification.id.replaceAll("-", "").slice(0, 16)}`,
      previousRunnerID: verification.runnerID ? Number(verification.runnerID) : null,
      persist: async (reg) => {
        const saved = await db
          .update(verificationTable)
          .set({ meta: runnerMetaPatch(reg), updatedAt: query`now()` })
          .where(
            and(
              eq(verificationTable.id, verification.id),
              query`(${verificationTable.meta}->>'runnerId')::bigint IS NOT DISTINCT FROM ${verification.runnerID}::bigint`,
              inArray(verificationTable.state, ["pending", "runner-starting", "running"]),
              query`EXISTS(SELECT 1 FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
                WHERE c.id=${change.id} AND c.state='active' AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL
                AND c.session_state IS DISTINCT FROM 'stopped' AND NOT c.session_stop_pending)`,
            ),
          );
        return saved.count === 1;
      },
      onRevokeFailure: async (reg) => {
        await db
          .update(verificationTable)
          .set({ meta: runnerMetaPatch(reg), updatedAt: query`now()` })
          .where(
            and(
              eq(verificationTable.id, verification.id),
              eq(verificationTable.state, "cancelled"),
              query`((${verificationTable.meta}->>'runnerId') IS NULL OR (${verificationTable.meta}->>'runnerId')::bigint = ${verification.runnerID}::bigint)`,
            ),
          );
      },
    });
    if (!registration) return false;
    await notifyChangeById(db, change.id);
    verification.runnerID = String(registration.id);
    verification.runnerUUID = registration.uuid;
    verification.runnerToken = registration.token;
    return true;
  }

  async function ensureActiveVerificationRuntime(
    change: VerificationCandidate,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRunStatus: string,
  ): Promise<void> {
    const heldFailure =
      verification.state === "failed" &&
      verificationDiagnosisInput.safeParse(verification.diagnosis).data?.kind !== "check-failed";
    const staleReadyRuntime =
      actionRunStatus === "waiting" &&
      verification.runtimeState === "ready" &&
      Boolean(verification.runtimeUpdatedAt) &&
      Date.now() - new Date(verification.runtimeUpdatedAt ?? 0).getTime() > 45_000;
    if (heldFailure || staleReadyRuntime) {
      await stopVerification(repository, verification);
      return;
    }
    if (
      verification.runtimeAttemptID &&
      TERMINAL_RUNTIME_STATES.has(verification.runtimeState ?? "")
    ) {
      const diagnosis = verificationDiagnosisInput.parse({
        kind: "execution-failed",
        summary: bounded(
          `Verification environment is unavailable. ${verification.runtimeFailure ?? "The recorded runtime ended before the queued checks were accepted."}`,
          1_000,
        ),
        ...(actionRunStatus === "waiting"
          ? { runtimeAttemptId: verification.runtimeAttemptID }
          : {}),
        jobs: [],
      });
      const [failed] = await database.client<{ changeId: string }[]>`
        UPDATE kabiro.verification
        SET state='failed', summary=${diagnosis.summary}, completed_at=now(), updated_at=now(),
            meta=meta || jsonb_build_object('diagnosis', ${JSON.stringify(diagnosis)}::jsonb)
        WHERE id=${verification.id} AND runtime_attempt_id=${verification.runtimeAttemptID}
          AND state IN ('pending','runner-starting','running')
        RETURNING change_id AS "changeId"`;
      if (failed) await notifyChangeById(db, failed.changeId);
      await stopVerification(repository, verification);
      return;
    }
    if (!(await ensureEphemeralRunner(change, repository, verification))) return;
    if (!(await isVerificationStillActive(verification.id))) return;
    await runtime.startVerification(verification.id, change.userID);
    const nextState = actionRunStatus === "running" ? "running" : "runner-starting";
    const started = await db
      .update(verificationTable)
      .set({ state: nextState, updatedAt: query`now()` })
      .where(
        and(
          eq(verificationTable.id, verification.id),
          inArray(verificationTable.state, ["pending", "runner-starting", "running"]),
          ne(verificationTable.state, nextState),
        ),
      )
      .returning({ id: verificationTable.id });
    if (started.length > 0) await notifyChangeById(db, change.id);
  }

  async function ensureVerification(
    change: VerificationCandidate,
    repository: ForgeRepository,
    pullRequest: { number: number; headSha: string; merged: boolean },
  ): Promise<void> {
    if (!change.commitSHA || pullRequest.headSha !== change.commitSHA || pullRequest.merged) return;
    const commitSHA = change.commitSHA;
    const verification = await ensureVerificationRecord(
      change,
      commitSHA,
      repository,
      pullRequest.number,
    );
    if (!verification || verification.state === "cancelled") return;
    if (verification.state === "succeeded") {
      await stopVerification(repository, verification);
      return;
    }
    const actionRun = (await forge.listActionRuns(repository, commitSHA)).find(
      (run) =>
        run.workflowID === WORKFLOW_ID &&
        run.event === "pull_request" &&
        (!verification.actionRunID || String(run.id) === verification.actionRunID),
    );
    if (!actionRun || !(await isVerificationStillActive(verification.id))) return;
    if (!verification.actionRunID) {
      const [bound] = await db
        .update(verificationTable)
        .set({ actionRunId: actionRun.id, actionRunUrl: actionRun.url, updatedAt: query`now()` })
        .where(
          and(eq(verificationTable.id, verification.id), isNull(verificationTable.actionRunId)),
        )
        .returning({ changeId: verificationTable.changeId });
      if (bound) await notifyChangeById(db, bound.changeId);
      verification.actionRunID = String(actionRun.id);
    }
    if (TERMINAL_RUN_STATUSES.has(actionRun.status))
      await settleCompletedActionRun(change, commitSHA, repository, verification, actionRun);
    else await ensureActiveVerificationRuntime(change, repository, verification, actionRun.status);
  }

  async function cancelVerifications(
    changeID: string,
    repository: ForgeRepository,
    keepCommitSHA: string | null = null,
  ) {
    const verifications = await database.client<
      { id: string; runtimeAttemptID: string | null; runnerID: string | null }[]
    >`
      UPDATE kabiro.verification v
      SET state='cancelled', completed_at=COALESCE(completed_at, now()), updated_at=now()
      WHERE v.change_id=${changeID}
        AND (${keepCommitSHA}::text IS NULL OR (v.commit_sha<>${keepCommitSHA} AND ${keepCommitSHA}=(SELECT head_sha FROM kabiro.change WHERE id=v.change_id)))
        AND (v.state IN ('pending','runner-starting','running') OR (v.state='cancelled' AND ((v.meta->>'runnerId') IS NOT NULL
          OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt a WHERE a.id=v.runtime_attempt_id AND a.state NOT IN ('stopped','failed')))))
      RETURNING v.id, v.runtime_attempt_id AS "runtimeAttemptID", v.meta->>'runnerId' AS "runnerID"`;
    if (verifications.length > 0) await notifyChangeById(db, changeID);
    for (const v of verifications) await stopVerification(repository, v);
  }

  async function revokeRetainedRunners(changeID: string, repository: ForgeRepository) {
    const retained = await database.client<
      { id: string; runtimeAttemptID: string | null; runnerID: string | null }[]
    >`
      SELECT id, runtime_attempt_id AS "runtimeAttemptID", meta->>'runnerId' AS "runnerID"
      FROM kabiro.verification WHERE change_id=${changeID} AND (meta->>'runnerId') IS NOT NULL`;
    for (const v of retained) await stopVerification(repository, v);
    const [remaining] = await database.client<{ id: string }[]>`
      SELECT id FROM kabiro.verification WHERE change_id=${changeID} AND (meta->>'runnerId') IS NOT NULL LIMIT 1`;
    if (remaining) throw new Error("Verification runner revocation is not confirmed");
  }

  return {
    ensure: ensureVerification,
    cancel: cancelVerifications,
    cleanupConfirmed: verificationCleanupConfirmed,
    revokeRetainedRunners,
  };
}
