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
import { broadcastWorkerGateForChangeIn } from "../../agents/conversations/api";
import { reportFailure } from "../../platform/server/failure-log";
import { runBounded } from "../../shared/run-bounded";
import type { RuntimeAttemptView } from "../runtime/types";
import {
  type EphemeralRunnerRegistration,
  reconcileEphemeralJob,
  registerEphemeralForgeRunner,
  teardownEphemeralRunnerResources,
} from "./ephemeral-job";
import { retryDeliveryStep } from "./retry";
import { bounded, type DrizzleDB } from "./state";

// Stage 2: callers can migrate directly to retryDeliveryStep.
export const retryVerificationBootstrap = (
  database: ReturnType<typeof createDatabase>,
  changeID: string,
  userID: string,
  commandID: string,
  verificationID: string,
  runtimeAttemptID: string,
) =>
  retryDeliveryStep(database, changeID, userID, commandID, {
    kind: "bootstrap",
    verificationID,
    runtimeAttemptID,
  });

export const verificationWorkflowPath = ".forgejo/workflows/kabiro-verification.yml";
const WORKFLOW_ID = "kabiro-verification.yml";
const TERMINAL_RUN_STATUSES = new Set(["success", "failure", "cancelled", "skipped"]);

type VerificationCandidate = {
  id: string;
  commitSHA: string | null;
  baseSHA: string;
  defaultBranch: string;
  userID: string;
};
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

const runnerMetaPatch = (reg: EphemeralRunnerRegistration) =>
  query`${verificationTable.meta} || jsonb_build_object('runnerId', ${reg.id}::bigint, 'runnerUuid', ${reg.uuid}::text, 'runnerToken', ${reg.token}::text)`;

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
  let stopRuntime: (() => Promise<unknown>) | undefined;
  if (target.runtimeAttemptID) {
    const state =
      target.runtimeState !== undefined
        ? target.runtimeState
        : (
            await deps.db.execute<{ state: string }>(
              query`SELECT state FROM kabiro.runtime_attempt WHERE id=${target.runtimeAttemptID}`,
            )
          )[0]?.state;
    if (state && state !== "stopped") {
      const attemptID = target.runtimeAttemptID;
      stopRuntime = () => deps.runtime.stop(attemptID);
    }
  }
  const runnerID = target.runnerID;
  const revokeRunner = runnerID
    ? async () => {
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
    swallowErrors: options?.swallowErrors ?? false,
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

  async function cleanupConfirmed(verificationID: string): Promise<boolean> {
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

  async function isActive(verificationID: string): Promise<boolean> {
    const [row] = await database.client<{ active: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM kabiro.verification v
        JOIN kabiro.change c ON c.id=v.change_id JOIN kabiro.ticket t ON t.id=c.ticket_id
        WHERE v.id=${verificationID} AND v.state NOT IN ('succeeded','cancelled') AND v.commit_sha=c.head_sha
          AND c.state='active' AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL
          AND c.session_state IS DISTINCT FROM 'stopped' AND NOT c.session_stop_pending) AS active`;
    return row?.active === true;
  }

  async function ensureRecord(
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
    const [inserted] = await database.client<{ id: string }[]>`
      INSERT INTO kabiro.verification (id, change_id, commit_sha, pull_request_number, created_by)
      SELECT ${crypto.randomUUID()}::uuid, c.id, ${commitSHA}, ${pullRequestNumber}, ${change.userID}::uuid
      FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
      WHERE c.id=${change.id} AND c.state='active' AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL
        AND c.session_state IS DISTINCT FROM 'stopped' AND NOT c.session_stop_pending
      ON CONFLICT (change_id, commit_sha) DO NOTHING RETURNING id`;
    if (inserted) await notifyChangeById(db, change.id);
    return (await readVerification(change.id, commitSHA))[0];
  }

  async function triggerRepair(
    change: VerificationCandidate,
    commitSHA: string,
    verification: VerificationRow,
    actionRunURL: string,
    diagnosis: ReturnType<typeof verificationDiagnosisInput.parse>,
  ) {
    if (!(await isActive(verification.id))) return;
    const [session] = await database.client<
      { state: string | null }[]
    >`SELECT session_state AS state FROM kabiro.change WHERE id=${change.id}`;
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
    const [repaired] = await database.client<{ id: string }[]>`
      UPDATE kabiro.verification SET meta=meta || jsonb_build_object('repairPromptedAt', now()::text), updated_at=now()
      WHERE id=${verification.id} AND (meta->>'repairPromptedAt') IS NULL RETURNING id`;
    if (repaired) await notifyChangeById(db, change.id);
  }

  async function observeReceipt(
    repository: ForgeRepository,
    actionRunID: number,
    change: VerificationCandidate,
    commitSHA: string,
  ) {
    const obs = await forge.observeVerification(repository, actionRunID, commitSHA);
    if (obs.status !== "success" && obs.status !== "unknown") return null;
    try {
      const [before, after] = await Promise.all([
        forge.listFiles(repository, change.baseSHA),
        forge.listFiles(repository, commitSHA),
      ]);
      obs.changes = verificationChangeScope(change.baseSHA, before, after);
    } catch {
      obs.changes = null;
    }
    return obs;
  }

  async function recordCompletedVerification(
    verificationID: string,
    succeeded: boolean,
    summary: string,
    diagnosis: ReturnType<typeof verificationDiagnosisInput.parse> | null,
    receipt: Awaited<ReturnType<typeof observeReceipt>>,
  ) {
    const diagnosisJson = diagnosis ? JSON.stringify(diagnosis) : null;
    const receiptJson = JSON.stringify({ receipt });
    const [recorded] = await database.client<{ changeId: string; diagnosis: unknown }[]>`
      UPDATE kabiro.verification
      SET state=${succeeded ? "succeeded" : "failed"}, summary=${summary}, completed_at=now(), updated_at=now(),
          meta=meta || jsonb_build_object('diagnosis', CASE WHEN ${succeeded} THEN
            CASE WHEN octet_length((COALESCE(NULLIF(meta->'diagnosis','null'::jsonb),'{}'::jsonb) || ${receiptJson}::jsonb)::text)<=24000
              THEN COALESCE(NULLIF(meta->'diagnosis','null'::jsonb),'{}'::jsonb) || ${receiptJson}::jsonb ELSE NULLIF(meta->'diagnosis','null'::jsonb) END
            ELSE ${diagnosisJson}::jsonb END)
      WHERE id=${verificationID} AND state NOT IN ('succeeded','cancelled')
        AND (NULLIF(meta->'diagnosis','null'::jsonb) IS NULL OR ${succeeded})
      RETURNING change_id AS "changeId", NULLIF(meta->'diagnosis','null'::jsonb) AS diagnosis`;
    if (recorded) await notifyChangeById(db, recorded.changeId);
    return recorded;
  }

  async function broadcastReadyForReview(changeID: string, verificationID: string) {
    await database.client
      .begin((tx) =>
        broadcastWorkerGateForChangeIn(tx, {
          changeId: changeID,
          gate: "ready-for-review",
          gateKey: `ready-for-review:${changeID}:${verificationID}`,
          summary: "Checks passed — ready for review.",
        }),
      )
      .catch((cause) => reportFailure("delivery.broadcast-review", cause));
  }

  async function maybeTriggerRepairAfterCleanup(
    change: VerificationCandidate,
    commitSHA: string,
    verification: VerificationRow,
    actionRunURL: string,
    recordedDiagnosis: unknown,
  ) {
    const persistedRaw = recordedDiagnosis ?? verification.diagnosis;
    const persisted = persistedRaw ? verificationDiagnosisInput.parse(persistedRaw) : null;
    if (persisted?.kind === "check-failed" && !verification.repairPromptedAt)
      await triggerRepair(change, commitSHA, verification, actionRunURL, persisted);
  }

  async function settleCompletedRun(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRun: ForgeActionRun,
  ) {
    const succeeded = actionRun.status === "success";
    const diagnosis = succeeded
      ? null
      : verificationDiagnosisInput.parse(
          verification.diagnosis ??
            (await forge.diagnoseVerification(repository, actionRun.id, commitSHA)),
        );
    if (diagnosis?.kind === "pending" || !(await isActive(verification.id))) return;
    const receipt = succeeded
      ? await observeReceipt(repository, actionRun.id, change, commitSHA)
      : null;
    if (succeeded && !receipt) return;
    const summary = bounded(
      diagnosis
        ? diagnosis.summary
        : `Forgejo Actions passed ${commitSHA.slice(0, 12)}.${receipt?.complete ? "" : " Detailed check observations are incomplete."}`,
    );
    const recorded = await recordCompletedVerification(
      verification.id,
      succeeded,
      summary,
      diagnosis,
      receipt,
    );
    if (succeeded && recorded) await broadcastReadyForReview(change.id, verification.id);
    await stopVerification(repository, verification);
    if (succeeded || !(await cleanupConfirmed(verification.id))) return;
    await maybeTriggerRepairAfterCleanup(
      change,
      commitSHA,
      verification,
      actionRun.url,
      recorded?.diagnosis,
    );
  }

  async function ensureActiveRuntime(
    change: VerificationCandidate,
    repository: ForgeRepository,
    verification: VerificationRow,
    actionRunStatus: string,
  ) {
    const heldFailure =
      verification.state === "failed" &&
      verificationDiagnosisInput.safeParse(verification.diagnosis).data?.kind !== "check-failed";
    const staleReady =
      actionRunStatus === "waiting" &&
      verification.runtimeState === "ready" &&
      Boolean(verification.runtimeUpdatedAt) &&
      Date.now() - new Date(verification.runtimeUpdatedAt ?? 0).getTime() > 45_000;
    if (heldFailure || staleReady) return stopVerification(repository, verification);

    const nextState = actionRunStatus === "running" ? "running" : "runner-starting";
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(verification.runtimeAttemptID),
      runtimeState: verification.runtimeState,
      onRuntimeEnded: async () => {
        const diagnosis = verificationDiagnosisInput.parse({
          kind: "execution-failed",
          summary: bounded(
            `Verification environment is unavailable. ${verification.runtimeFailure ?? "The recorded runtime ended before the queued checks were accepted."}`,
            1_000,
          ),
          ...(actionRunStatus === "waiting" && verification.runtimeAttemptID
            ? { runtimeAttemptId: verification.runtimeAttemptID }
            : {}),
          jobs: [],
        });
        const [failed] = await database.client<{ changeId: string }[]>`
          UPDATE kabiro.verification
          SET state='failed', summary=${diagnosis.summary}, completed_at=now(), updated_at=now(),
              meta=meta || jsonb_build_object('diagnosis', ${JSON.stringify(diagnosis)}::jsonb)
          WHERE id=${verification.id} AND runtime_attempt_id=${verification.runtimeAttemptID}
            AND state IN ('pending','runner-starting','running') RETURNING change_id AS "changeId"`;
        if (failed) await notifyChangeById(db, failed.changeId);
        await stopVerification(repository, verification);
      },
      hasRunner: Boolean(
        verification.runnerID && verification.runnerUUID && verification.runnerToken,
      ),
      registerRunner: async () => {
        const reg = await registerEphemeralForgeRunner({
          forge,
          repository,
          name: `kabiro-${verification.id.replaceAll("-", "").slice(0, 16)}`,
          previousRunnerID: verification.runnerID ? Number(verification.runnerID) : null,
          persist: async (r) => {
            const saved = await db
              .update(verificationTable)
              .set({ meta: runnerMetaPatch(r), updatedAt: query`now()` })
              .where(
                and(
                  eq(verificationTable.id, verification.id),
                  inArray(verificationTable.state, ["pending", "runner-starting", "running"]),
                ),
              );
            return saved.count === 1;
          },
        });
        if (!reg) return false;
        await notifyChangeById(db, change.id);
        return true;
      },
      startRuntime: async () => {
        await runtime.startVerification(verification.id, change.userID);
      },
      onStarted: async () => {
        const [started] = await db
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
        if (started) await notifyChangeById(db, change.id);
      },
    });
  }

  async function ensure(
    change: VerificationCandidate,
    repository: ForgeRepository,
    pullRequest: { number: number; headSha: string; merged: boolean },
  ) {
    if (!change.commitSHA || pullRequest.headSha !== change.commitSHA || pullRequest.merged) return;
    const commitSHA = change.commitSHA;
    const verification = await ensureRecord(change, commitSHA, repository, pullRequest.number);
    if (!verification || verification.state === "cancelled") return;
    if (verification.state === "succeeded") return stopVerification(repository, verification);
    const actionRun = (await forge.listActionRuns(repository, commitSHA)).find(
      (run) =>
        run.workflowID === WORKFLOW_ID &&
        run.event === "pull_request" &&
        (!verification.actionRunID || String(run.id) === verification.actionRunID),
    );
    if (!actionRun || !(await isActive(verification.id))) return;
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
      await settleCompletedRun(change, commitSHA, repository, verification, actionRun);
    else await ensureActiveRuntime(change, repository, verification, actionRun.status);
  }

  async function cancel(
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
    await runBounded(verifications, 6, (v) => stopVerification(repository, v));
  }

  async function revokeRetainedRunners(changeID: string, repository: ForgeRepository) {
    const retained = await database.client<
      { id: string; runtimeAttemptID: string | null; runnerID: string | null }[]
    >`
      SELECT id, runtime_attempt_id AS "runtimeAttemptID", meta->>'runnerId' AS "runnerID"
      FROM kabiro.verification WHERE change_id=${changeID} AND (meta->>'runnerId') IS NOT NULL`;
    await runBounded(retained, 6, (v) => stopVerification(repository, v));
    const [remaining] = await database.client<{ id: string }[]>`
      SELECT id FROM kabiro.verification WHERE change_id=${changeID} AND (meta->>'runnerId') IS NOT NULL LIMIT 1`;
    if (remaining) throw new Error("Verification runner revocation is not confirmed");
  }

  return { ensure, cancel, cleanupConfirmed, revokeRetainedRunners };
}
