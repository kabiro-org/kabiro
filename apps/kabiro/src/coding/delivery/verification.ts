import { sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  verificationChangeScope,
  verificationDiagnosisInput,
  verificationRepairInstructions,
} from "#domain/agent-execution";
import type { ForgeRepository } from "#forge/contracts";
import { broadcastWorkerGateForChangeIn } from "../../agents/conversations/api";
import { reportFailure } from "../../platform/server/failure-log";
import { runBounded } from "../../shared/run-bounded";
import {
  reconcileEphemeralJob,
  registerEphemeralForgeRunner,
  teardownEphemeralRunnerResources,
} from "./ephemeral-job";
import {
  type AgentController,
  bounded,
  type Database,
  type DrizzleDB,
  type ForgeClient,
  type RuntimeController,
} from "./state";

export const verificationWorkflowPath = ".forgejo/workflows/kabiro-verification.yml";
const WORKFLOW_ID = "kabiro-verification.yml";
const TERMINAL_STATUSES = new Set(["success", "failure", "cancelled", "skipped"]);

type VerificationCandidate = Record<"id" | "baseSHA" | "defaultBranch" | "userID", string> & {
  commitSHA: string | null;
};
type VerificationRow = Record<"id" | "state", string> &
  Record<
    | "actionRunID"
    | "runtimeAttemptID"
    | "runtimeState"
    | "runtimeUpdatedAt"
    | "runtimeFailure"
    | "runnerID"
    | "runnerUUID"
    | "runnerToken"
    | "repairPromptedAt",
    string | null
  > & { diagnosis: unknown };

export async function stopVerificationResources(
  deps: {
    db: DrizzleDB;
    runtime: Pick<RuntimeController, "stop">;
    forge: Pick<ForgeClient, "deleteRunner">;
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
  const attemptID = target.runtimeAttemptID;
  const rtState = attemptID
    ? (target.runtimeState ??
      (
        await deps.db.execute<{ state: string }>(
          query`SELECT state FROM kabiro.runtime_attempt WHERE id=${attemptID}`,
        )
      )[0]?.state)
    : undefined;
  const runnerID = target.runnerID;
  return teardownEphemeralRunnerResources({
    stopRuntime:
      attemptID && rtState && rtState !== "stopped"
        ? () => deps.runtime.stop(attemptID)
        : undefined,
    revokeRunner: runnerID
      ? async () => {
          await deps.forge.deleteRunner(repository, Number(runnerID));
          const [cleared] = await deps.db.execute<{ changeId: string }>(query`
            UPDATE kabiro.verification SET meta=meta || jsonb_build_object('runnerId', NULL::bigint), updated_at=now()
            WHERE id=${target.id} AND (meta->>'runnerId')::bigint=${runnerID}::bigint RETURNING change_id AS "changeId"`);
          if (cleared) await notifyChangeById(deps.db, cleared.changeId);
        }
      : undefined,
    swallowErrors: options?.swallowErrors ?? false,
    stopLabel: "Verification runtime stop",
  });
}

export function createDeliveryVerification(
  database: Database,
  runtime: Pick<RuntimeController, "startVerification" | "stop">,
  forge: Pick<
    ForgeClient,
    | "getFile"
    | "listActionRuns"
    | "diagnoseVerification"
    | "observeVerification"
    | "listFiles"
    | "registerEphemeralRunner"
    | "deleteRunner"
  >,
  agent: Pick<AgentController, "prompt">,
  failedCorrections: (changeID: string) => Promise<number>,
) {
  const db = drizzleTransaction(database.client);
  const stopOne = (
    repository: ForgeRepository,
    v: { id: string; runtimeAttemptID: string | null; runnerID: string | null },
  ) => stopVerificationResources({ db, runtime, forge }, repository, v, { swallowErrors: true });

  const cleanupConfirmed = async (id: string): Promise<boolean> =>
    Boolean(
      (
        await database.client`
          SELECT id FROM kabiro.verification v
          WHERE v.id=${id} AND (v.meta->>'runnerId') IS NULL
            AND (v.runtime_attempt_id IS NULL OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt a WHERE a.id=v.runtime_attempt_id AND a.state='stopped'))`
      )[0],
    );

  const readVerification = (changeID: string, commitSHA: string) =>
    database.client<VerificationRow[]>`
      SELECT v.id, v.state, v.action_run_id::text AS "actionRunID", v.runtime_attempt_id AS "runtimeAttemptID",
        a.state AS "runtimeState", a.updated_at::text AS "runtimeUpdatedAt", a.failure AS "runtimeFailure",
        v.meta->>'runnerId' AS "runnerID", v.meta->>'runnerUuid' AS "runnerUUID", v.meta->>'runnerToken' AS "runnerToken",
        v.meta->>'repairPromptedAt' AS "repairPromptedAt", NULLIF(v.meta->'diagnosis','null'::jsonb) AS diagnosis
      FROM kabiro.verification v LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
      WHERE v.change_id=${changeID} AND v.commit_sha=${commitSHA}`;

  const isActive = async (id: string, requireCommitted = false) =>
    (
      await database.client<{ active: boolean }[]>`
        SELECT EXISTS(SELECT 1 FROM kabiro.verification v
          JOIN kabiro.change c ON c.id=v.change_id JOIN kabiro.ticket t ON t.id=c.ticket_id
          WHERE v.id=${id} AND v.state NOT IN ('succeeded','cancelled') AND v.commit_sha=c.head_sha
            AND c.state='active' AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL
            AND c.session_state IS DISTINCT FROM 'stopped' AND NOT c.session_stop_pending
            AND (${!requireCommitted} OR c.session_state='committed')) AS active`
    )[0]?.active === true;

  const broadcastGate = (
    changeId: string,
    gate: "blocked" | "ready-for-review",
    gateKey: string,
    summary: string,
  ) =>
    database.client
      .begin((tx) => broadcastWorkerGateForChangeIn(tx, { changeId, gate, gateKey, summary }))
      .catch((cause) => reportFailure(`delivery.broadcast-${gate}`, cause));

  async function ensureRecord(
    change: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    prNum: number,
  ) {
    const [existing] = await readVerification(change.id, commitSHA);
    if (existing) return existing;
    const [candWf, protWf] = await Promise.all([
      forge.getFile(repository, verificationWorkflowPath, commitSHA),
      forge.getFile(repository, verificationWorkflowPath, change.defaultBranch),
    ]);
    if (candWf !== protWf)
      throw new Error("Change modifies the protected Kabiro Verification workflow");
    const [inserted] = await database.client<{ id: string }[]>`
      INSERT INTO kabiro.verification (id, change_id, commit_sha, pull_request_number, created_by)
      SELECT ${crypto.randomUUID()}::uuid, c.id, ${commitSHA}, ${prNum}, ${change.userID}::uuid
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
    v: VerificationRow,
    runURL: string,
    diagnosis: ReturnType<typeof verificationDiagnosisInput.parse>,
  ) {
    if (!(await isActive(v.id, true))) return;
    if ((await failedCorrections(change.id)) >= 3) {
      await broadcastGate(
        change.id,
        "blocked",
        `blocked:${change.id}:${v.id}`,
        "Verification failed 3 times. Review the failures and resume Build manually.",
      );
      throw new Error(
        "Automatic repair paused after three failed Verifications. Review the failures and resume Build manually.",
      );
    }
    await agent.prompt(
      change.id,
      verificationRepairInstructions({
        verificationId: v.id,
        commit: commitSHA,
        runURL,
        diagnosis,
      }),
      change.userID,
      v.id,
      true,
    );
    const [repaired] = await database.client<{ id: string }[]>`
      UPDATE kabiro.verification SET meta=meta || jsonb_build_object('repairPromptedAt', now()::text), updated_at=now()
      WHERE id=${v.id} AND (meta->>'repairPromptedAt') IS NULL RETURNING id`;
    if (repaired) await notifyChangeById(db, change.id);
  }

  async function observeReceipt(
    repo: ForgeRepository,
    runID: number,
    change: VerificationCandidate,
    sha: string,
  ) {
    const obs = await forge.observeVerification(repo, runID, sha);
    if (obs.status !== "success" && obs.status !== "unknown") return null;
    try {
      const [before, after] = await Promise.all([
        forge.listFiles(repo, change.baseSHA),
        forge.listFiles(repo, sha),
      ]);
      obs.changes = verificationChangeScope(change.baseSHA, before, after);
    } catch {
      obs.changes = null;
    }
    return obs;
  }

  async function persistResult(
    id: string,
    succeeded: boolean,
    summary: string,
    diagnosis: ReturnType<typeof verificationDiagnosisInput.parse> | null,
    receipt: Awaited<ReturnType<typeof observeReceipt>>,
  ) {
    const [diagJson, recJson] = [
      diagnosis ? JSON.stringify(diagnosis) : null,
      JSON.stringify({ receipt }),
    ];
    const [recorded] = await database.client<{ changeId: string; diagnosis: unknown }[]>`
      UPDATE kabiro.verification
      SET state=${succeeded ? "succeeded" : "failed"}, summary=${summary}, completed_at=now(), updated_at=now(),
          meta=meta || jsonb_build_object('diagnosis', CASE WHEN ${succeeded} THEN
            CASE WHEN octet_length((COALESCE(NULLIF(meta->'diagnosis','null'::jsonb),'{}'::jsonb) || ${recJson}::jsonb)::text)<=24000
              THEN COALESCE(NULLIF(meta->'diagnosis','null'::jsonb),'{}'::jsonb) || ${recJson}::jsonb ELSE NULLIF(meta->'diagnosis','null'::jsonb) END
            ELSE ${diagJson}::jsonb END)
      WHERE id=${id} AND state NOT IN ('succeeded','cancelled') AND (NULLIF(meta->'diagnosis','null'::jsonb) IS NULL OR ${succeeded})
      RETURNING change_id AS "changeId", NULLIF(meta->'diagnosis','null'::jsonb) AS diagnosis`;
    if (recorded) await notifyChangeById(db, recorded.changeId);
    return recorded;
  }

  async function settleCompletedRun(
    change: VerificationCandidate,
    sha: string,
    repo: ForgeRepository,
    v: VerificationRow,
    run: Awaited<ReturnType<ForgeClient["listActionRuns"]>>[number],
  ) {
    const ok = run.status === "success";
    const diag = ok
      ? null
      : verificationDiagnosisInput.parse(
          v.diagnosis ?? (await forge.diagnoseVerification(repo, run.id, sha)),
        );
    if (diag?.kind === "pending" || !(await isActive(v.id))) return;
    const receipt = ok ? await observeReceipt(repo, run.id, change, sha) : null;
    if (ok && !receipt) return;
    const summary = bounded(
      diag
        ? diag.summary
        : `Forgejo Actions passed ${sha.slice(0, 12)}.${receipt?.complete ? "" : " Detailed check observations are incomplete."}`,
    );
    const recorded = await persistResult(v.id, ok, summary, diag, receipt);
    if (ok && recorded)
      await broadcastGate(
        change.id,
        "ready-for-review",
        `ready-for-review:${change.id}:${v.id}`,
        "Checks passed — ready for review.",
      );
    await stopOne(repo, v);
    if (ok || v.repairPromptedAt || !(await cleanupConfirmed(v.id))) return;
    const persisted = verificationDiagnosisInput.safeParse(recorded?.diagnosis ?? v.diagnosis).data;
    if (persisted?.kind === "check-failed") await triggerRepair(change, sha, v, run.url, persisted);
  }

  async function ensureActiveRuntime(
    change: VerificationCandidate,
    repo: ForgeRepository,
    v: VerificationRow,
    status: string,
  ) {
    const heldFailure =
      v.state === "failed" &&
      verificationDiagnosisInput.safeParse(v.diagnosis).data?.kind !== "check-failed";
    const staleReady =
      status === "waiting" &&
      v.runtimeState === "ready" &&
      Boolean(v.runtimeUpdatedAt) &&
      Date.now() - new Date(v.runtimeUpdatedAt ?? 0).getTime() > 45_000;
    if (heldFailure || staleReady) return stopOne(repo, v);
    const nextState = status === "running" ? "running" : "runner-starting";
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(v.runtimeAttemptID),
      runtimeState: v.runtimeState,
      onRuntimeEnded: async () => {
        const diag = verificationDiagnosisInput.parse({
          kind: "execution-failed",
          summary: bounded(
            `Verification environment is unavailable. ${v.runtimeFailure ?? "The recorded runtime ended before the queued checks were accepted."}`,
            1_000,
          ),
          ...(status === "waiting" && v.runtimeAttemptID
            ? { runtimeAttemptId: v.runtimeAttemptID }
            : {}),
          jobs: [],
        });
        const [failed] = await database.client<{ changeId: string }[]>`
          UPDATE kabiro.verification SET state='failed', summary=${diag.summary}, completed_at=now(), updated_at=now(),
              meta=meta || jsonb_build_object('diagnosis', ${JSON.stringify(diag)}::jsonb)
          WHERE id=${v.id} AND runtime_attempt_id=${v.runtimeAttemptID} AND state IN ('pending','runner-starting','running')
          RETURNING change_id AS "changeId"`;
        if (failed) await notifyChangeById(db, failed.changeId);
        await stopOne(repo, v);
      },
      hasRunner: Boolean(v.runnerID && v.runnerUUID && v.runnerToken),
      registerRunner: async () => {
        const reg = await registerEphemeralForgeRunner({
          forge,
          repository: repo,
          name: `kabiro-${v.id.replaceAll("-", "").slice(0, 16)}`,
          previousRunnerID: v.runnerID ? Number(v.runnerID) : null,
          persist: async (r) =>
            (
              await database.client`UPDATE kabiro.verification SET meta=meta || jsonb_build_object('runnerId', ${r.id}::bigint, 'runnerUuid', ${r.uuid}::text, 'runnerToken', ${r.token}::text), updated_at=now() WHERE id=${v.id} AND state IN ('pending','runner-starting','running')`
            ).count === 1,
        });
        if (reg) await notifyChangeById(db, change.id);
        return Boolean(reg);
      },
      startRuntime: async () => void (await runtime.startVerification(v.id, change.userID)),
      onStarted: async () => {
        const [started] = await database.client<{ id: string }[]>`
          UPDATE kabiro.verification SET state=${nextState}, updated_at=now()
          WHERE id=${v.id} AND state IN ('pending','runner-starting','running') AND state<>${nextState} RETURNING id`;
        if (started) await notifyChangeById(db, change.id);
      },
    });
  }

  return {
    cleanupConfirmed,
    async ensure(
      change: VerificationCandidate,
      repo: ForgeRepository,
      pr: { number: number; headSha: string; merged: boolean },
    ) {
      if (!change.commitSHA || pr.headSha !== change.commitSHA || pr.merged) return;
      const v = await ensureRecord(change, change.commitSHA, repo, pr.number);
      if (!v || v.state === "cancelled") return;
      if (v.state === "succeeded") return stopOne(repo, v);
      const run = (await forge.listActionRuns(repo, change.commitSHA)).find(
        (r) =>
          r.workflowID === WORKFLOW_ID &&
          r.event === "pull_request" &&
          (!v.actionRunID || String(r.id) === v.actionRunID),
      );
      if (!run || !(await isActive(v.id))) return;
      if (!v.actionRunID) {
        const [bound] = await database.client<{ changeId: string }[]>`
          UPDATE kabiro.verification SET action_run_id=${run.id}, action_run_url=${run.url}, updated_at=now()
          WHERE id=${v.id} AND action_run_id IS NULL RETURNING change_id AS "changeId"`;
        if (bound) await notifyChangeById(db, bound.changeId);
        v.actionRunID = String(run.id);
      }
      if (TERMINAL_STATUSES.has(run.status))
        await settleCompletedRun(change, change.commitSHA, repo, v, run);
      else await ensureActiveRuntime(change, repo, v, run.status);
    },
    async cancel(changeID: string, repo: ForgeRepository, keepCommitSHA: string | null = null) {
      const rows = await database.client<
        { id: string; runtimeAttemptID: string | null; runnerID: string | null }[]
      >`
        UPDATE kabiro.verification v SET state='cancelled', completed_at=COALESCE(completed_at, now()), updated_at=now()
        WHERE v.change_id=${changeID}
          AND (${keepCommitSHA}::text IS NULL OR (v.commit_sha<>${keepCommitSHA} AND ${keepCommitSHA}=(SELECT head_sha FROM kabiro.change WHERE id=v.change_id)))
          AND (v.state IN ('pending','runner-starting','running') OR (v.state='cancelled' AND ((v.meta->>'runnerId') IS NOT NULL
            OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt a WHERE a.id=v.runtime_attempt_id AND a.state NOT IN ('stopped','failed')))))
        RETURNING v.id, v.runtime_attempt_id AS "runtimeAttemptID", v.meta->>'runnerId' AS "runnerID"`;
      if (rows.length > 0) await notifyChangeById(db, changeID);
      await runBounded(rows, 6, (v) => stopOne(repo, v));
    },
    async revokeRetainedRunners(changeID: string, repo: ForgeRepository) {
      const retained = await database.client<
        { id: string; runtimeAttemptID: string | null; runnerID: string | null }[]
      >`
        SELECT id, runtime_attempt_id AS "runtimeAttemptID", meta->>'runnerId' AS "runnerID"
        FROM kabiro.verification WHERE change_id=${changeID} AND (meta->>'runnerId') IS NOT NULL`;
      await runBounded(retained, 6, (v) => stopOne(repo, v));
      const [rem] = await database.client<{ id: string }[]>`
        SELECT id FROM kabiro.verification WHERE change_id=${changeID} AND (meta->>'runnerId') IS NOT NULL LIMIT 1`;
      if (rem) throw new Error("Verification runner revocation is not confirmed");
    },
  };
}
