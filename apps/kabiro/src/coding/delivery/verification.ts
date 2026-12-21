import { and, eq, inArray, isNotNull, isNull, ne, notInArray, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { ticket as ticketTable, verification, type WorkspaceState, workspace } from "#db/schema";
import {
  verificationChangeScopeFromFiles,
  verificationDiagnosisInput,
  verificationRepairInstructions,
} from "#domain/agent-execution";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { activeRuns } from "../../agents/active-runs";
import { broadcastWorkerGateIn } from "../../agents/conversations/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import {
  activeDeliveryWhere,
  type AgentController,
  bounded,
  createBoundedSet,
  type Database,
  type ForgeClient,
  isVerificationCleanedUp,
  notifyIf,
  type RuntimeController,
} from "./state";

type EphemeralRunnerRegistration = { id: number; uuid: string; token: string };
export type ReconcileFollowUp = "watch" | "retry" | "none";
type VerStopRow = {
  id: string;
  actorName: string | null;
  actorState?: string | null | undefined;
  runnerID: string | null;
};

export function createActionsReconciler(options: {
  baseRetryMs: number;
  watchDelayMs: number;
  reconcile(id: string): Promise<{ progressed?: boolean; followUp: ReconcileFollowUp }>;
  onWatchError?: (cause: unknown) => void;
}) {
  const tasks = new Map<string, { promise: Promise<boolean>; dirty: boolean }>();
  let closed = false;
  let closing: Promise<void> | undefined;
  const watch = createWorkWatch<string>(
    (id) => void run(id).catch(options.onWatchError ?? (() => {})),
    { baseRetryMs: options.baseRetryMs },
  );

  function run(id: string): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    watch.clear(id);
    const active = tasks.get(id);
    if (active) {
      active.dirty = true;
      return active.promise;
    }
    const entry = { promise: null as unknown as Promise<boolean>, dirty: false };
    entry.promise = (async () => {
      let [progressed, followUp]: [boolean, ReconcileFollowUp] = [false, "none"];
      try {
        do {
          entry.dirty = false;
          const out = await options.reconcile(id);
          if (out.progressed) progressed = true;
          followUp = out.followUp;
        } while (entry.dirty && !closed);
        return progressed;
      } finally {
        tasks.delete(id);
        if (!closed) {
          if (followUp === "watch") {
            watch.reset(id);
            watch.schedule(id, options.watchDelayMs);
          } else if (followUp === "retry") watch.retry(id);
          else watch.reset(id);
        }
      }
    })();
    tasks.set(id, entry);
    return entry.promise;
  }

  return {
    run,
    watch,
    isClosed: () => closed,
    async drain(id: string) {
      watch.clear(id);
      for (let active = tasks.get(id); active; active = tasks.get(id)) {
        active.dirty = false;
        await active.promise.catch(() => {});
      }
    },
    close() {
      closed = true;
      watch.close();
      closing ??= Promise.allSettled([...tasks.values()].map((t) => t.promise)).then(() => {});
      return closing;
    },
  };
}

export async function teardownEphemeralRunnerResources(o: {
  stopRuntime?: (() => Promise<unknown>) | undefined;
  revokeRunner?: (() => Promise<unknown>) | undefined;
  swallowErrors?: boolean | undefined;
  stopLabel?: string | undefined;
}): Promise<void> {
  const swallow = o.swallowErrors ?? false;
  const tasks: Promise<unknown>[] = [
    ...(o.stopRuntime
      ? [
          swallow
            ? o.stopRuntime().catch(reportFailure(o.stopLabel ?? "Runtime stop"))
            : o.stopRuntime(),
        ]
      : []),
    ...(o.revokeRunner ? [swallow ? o.revokeRunner().catch(() => {}) : o.revokeRunner()] : []),
  ];
  if (!tasks.length) return;
  const failed = (await Promise.allSettled(tasks)).find((i) => i.status === "rejected");
  if (!swallow && failed) throw failed.reason;
}

export async function reconcileEphemeralJob(o: {
  runtimeState: string | null | undefined;
  hasRuntimeAttempt: boolean;
  onRuntimeEnded: () => Promise<void>;
  hasRunner: boolean;
  runner: {
    forge: Pick<ReturnType<typeof createForgejoClient>, "registerEphemeralRunner" | "deleteRunner">;
    repository: ForgeRepository;
    name: string;
    previousRunnerID?: number | null | undefined;
    persist: (registration: EphemeralRunnerRegistration) => Promise<boolean>;
    onRegistered?: (registration: EphemeralRunnerRegistration) => Promise<void> | void;
  };
  startRuntime: () => Promise<void>;
  onStarted?: (() => Promise<void>) | undefined;
}): Promise<"ended" | "runner-aborted" | "started"> {
  if (o.hasRuntimeAttempt && (o.runtimeState === "failed" || o.runtimeState === "stopped")) {
    await o.onRuntimeEnded();
    return "ended";
  }
  if (!o.hasRunner) {
    const r = o.runner;
    if (r.previousRunnerID) await r.forge.deleteRunner(r.repository, r.previousRunnerID);
    const reg = await r.forge.registerEphemeralRunner(r.repository, r.name);
    if (!(await r.persist(reg))) {
      await r.forge.deleteRunner(r.repository, reg.id);
      return "runner-aborted";
    }
    await r.onRegistered?.(reg);
  }
  await o.startRuntime();
  await o.onStarted?.();
  return "started";
}

export const verificationWorkflowPath = ".forgejo/workflows/kabiro-verification.yml";
const WORKFLOW_ID = "kabiro-verification.yml";
const TERMINAL_STATUSES = new Set(["success", "failure", "cancelled", "skipped"]);

type VerificationCandidate = {
  id: string;
  projectID: string;
  baseSHA: string | null;
  defaultBranch: string;
  userID: string;
  commitSHA: string | null;
};

type VerificationRow = {
  id: string;
  state: "pending" | "runner-starting" | "running" | "succeeded" | "failed" | "cancelled";
  actionRunID: string | null;
  actorName: string | null;
  actorState: WorkspaceState | null;
  updatedAt: string | null;
  runnerID: string | null;
  runnerUUID: string | null;
  runnerToken: string | null;
  diagnosis: unknown;
  reviewId: string | null;
  reviewState: "pending" | "running" | "passed" | "changes-requested" | "incomplete" | null;
  reviewResult: unknown;
};

export async function stopVerificationResources(
  deps: {
    db: DbExecutor;
    runtime: Pick<RuntimeController, "stop">;
    forge: Pick<ForgeClient, "deleteRunner">;
  },
  repository: ForgeRepository,
  target: VerStopRow,
  options?: { swallowErrors?: boolean; onStopped?: () => void; onRevoked?: () => void },
): Promise<void> {
  return teardownEphemeralRunnerResources({
    stopRuntime:
      target.actorName && target.actorState && target.actorState !== "stopped"
        ? async () => {
            await deps.runtime.stop(target.id);
            options?.onStopped?.();
          }
        : undefined,
    revokeRunner: target.runnerID
      ? async () => {
          await deps.forge.deleteRunner(repository, Number(target.runnerID));
          await notifyIf(
            deps.db,
            await deps.db
              .update(verification)
              .set({ runnerId: null, updatedAt: query`now()` })
              .where(
                and(
                  eq(verification.id, target.id),
                  eq(verification.runnerId, Number(target.runnerID)),
                ),
              )
              .returning({ ticketId: verification.ticketId }),
          );
          options?.onRevoked?.();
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
  > &
    Partial<Pick<ForgeClient, "listPullRequestFiles">>,
  agent: Pick<AgentController, "prompt">,
  failedCorrections: (ticketID: string) => Promise<number>,
) {
  const db = database.db;
  const promptedRepairs = createBoundedSet();

  const stopOne = (repository: ForgeRepository, v: VerStopRow) =>
    stopVerificationResources({ db, runtime, forge }, repository, v, {
      swallowErrors: true,
      onStopped: () => {
        v.actorState = "stopped";
      },
      onRevoked: () => {
        v.runnerID = null;
      },
    });

  const readVerification = (ticketID: string, commitSHA: string): Promise<VerificationRow[]> =>
    db
      .select({
        id: verification.id,
        state: verification.state,
        actionRunID: query<string | null>`${verification.actionRunId}::text`,
        actorName: workspace.actorName,
        actorState: workspace.state,
        updatedAt: query<string | null>`${verification.updatedAt}::text`,
        runnerID: query<string | null>`${verification.runnerId}::text`,
        runnerUUID: query<string | null>`${verification.runnerUuid}::text`,
        runnerToken: verification.runnerToken,
        diagnosis: verification.diagnosis,
        reviewId: verification.reviewId,
        reviewState: verification.reviewState,
        reviewResult: verification.reviewResult,
      })
      .from(verification)
      .leftJoin(workspace, eq(workspace.id, verification.id))
      .where(and(eq(verification.ticketId, ticketID), eq(verification.commitSha, commitSHA)));

  const isActive = async (id: string, ticketID: string, requireIdle = false) => {
    if (requireIdle && activeRuns.hasActiveChange(ticketID)) return false;
    const [row] = await db
      .select({ id: verification.id })
      .from(verification)
      .innerJoin(ticketTable, eq(ticketTable.id, verification.ticketId))
      .where(
        and(
          eq(verification.id, id),
          notInArray(verification.state, ["succeeded", "cancelled"]),
          eq(verification.commitSha, ticketTable.headSha),
          activeDeliveryWhere(),
        ),
      )
      .limit(1);
    return Boolean(row);
  };

  const broadcastGate = (
    projectId: string,
    ticketId: string,
    gate: "blocked" | "ready-for-review",
    gateKey: string,
    summary: string,
  ) =>
    db
      .transaction((tx) =>
        broadcastWorkerGateIn(tx, { projectId, ticketId, gate, gateKey, summary }),
      )
      .catch(reportFailure(`delivery.broadcast-${gate}`));

  async function ensureRecord(
    candidate: VerificationCandidate,
    commitSHA: string,
    repository: ForgeRepository,
    prNum: number,
  ) {
    const [existing] = await readVerification(candidate.id, commitSHA);
    if (existing) return existing;
    const [candWf, protWf] = await Promise.all([
      forge.getFile(repository, verificationWorkflowPath, commitSHA),
      forge.getFile(repository, verificationWorkflowPath, candidate.defaultBranch),
    ]);
    if (candWf !== protWf)
      throw new Error("Change modifies the protected Kabiro Verification workflow");
    const [activeTicket] = await db
      .select({ id: ticketTable.id })
      .from(ticketTable)
      .where(and(eq(ticketTable.id, candidate.id), activeDeliveryWhere()))
      .limit(1);
    const inserted = activeTicket
      ? await db
          .insert(verification)
          .values({
            id: crypto.randomUUID(),
            ticketId: activeTicket.id,
            commitSha: commitSHA,
            prNumber: prNum,
            createdBy: candidate.userID,
          })
          .onConflictDoNothing({ target: [verification.ticketId, verification.commitSha] })
          .returning({ id: verification.id })
      : [];
    if (inserted.length) {
      await db
        .update(ticketTable)
        .set({ deliveryState: "verifying", updatedAt: query`now()` })
        .where(and(eq(ticketTable.id, candidate.id), eq(ticketTable.deliveryState, "building")));
      await notifyIf(db, inserted, candidate.id);
    }
    return (await readVerification(candidate.id, commitSHA))[0];
  }

  async function observeReceipt(
    repo: ForgeRepository,
    runID: number,
    baseSHA: string,
    sha: string,
    pr?: { number: number; baseSha?: string | undefined; headSha: string },
  ) {
    const obs = await forge.observeVerification(repo, runID, sha);
    if (obs.status !== "success" && obs.status !== "unknown") return null;
    try {
      const prFiles =
        pr &&
        pr.headSha === sha &&
        pr.baseSha === baseSHA &&
        typeof forge.listPullRequestFiles === "function"
          ? await forge.listPullRequestFiles(repo, pr.number).catch(() => null)
          : null;
      obs.changes =
        prFiles && !prFiles.truncated
          ? verificationChangeScopeFromFiles(
              baseSHA,
              prFiles.files.flatMap((f) => [
                { path: f.filename, status: f.status },
                ...(f.status === "renamed" && f.previousFilename
                  ? [{ path: f.previousFilename, status: "deleted" as const }]
                  : []),
              ]),
            )
          : null;
    } catch {
      obs.changes = null;
    }
    return obs;
  }

  async function recordVerificationOutcome(
    v: VerificationRow,
    ok: boolean,
    summary: string,
    diag: unknown,
    receipt: unknown,
  ) {
    const [diagJson, recJson] = [diag ? JSON.stringify(diag) : null, JSON.stringify({ receipt })];
    return notifyIf(
      db,
      await db
        .update(verification)
        .set({
          state: ok ? "succeeded" : "failed",
          summary,
          completedAt: query`now()`,
          updatedAt: query`now()`,
          diagnosis: ok
            ? query`CASE WHEN octet_length((COALESCE(${verification.diagnosis},'{}'::jsonb) || ${recJson}::text::jsonb)::text)<=24000
                THEN COALESCE(${verification.diagnosis},'{}'::jsonb) || ${recJson}::text::jsonb ELSE ${verification.diagnosis} END`
            : query`${diagJson}::text::jsonb`,
        })
        .where(
          and(
            eq(verification.id, v.id),
            notInArray(verification.state, ["succeeded", "cancelled"]),
            ok ? undefined : isNull(verification.diagnosis),
          ),
        )
        .returning({ ticketId: verification.ticketId, diagnosis: verification.diagnosis }),
    );
  }

  async function maybePromptRepair(
    candidate: VerificationCandidate,
    sha: string,
    runUrl: string,
    v: VerificationRow,
    diagnosisRaw: unknown,
  ): Promise<boolean> {
    if (promptedRepairs.has(v.id) || !isVerificationCleanedUp(v)) return false;
    const persisted = verificationDiagnosisInput.safeParse(diagnosisRaw).data;
    if (persisted?.kind !== "check-failed" || !(await isActive(v.id, candidate.id, true)))
      return false;
    if ((await failedCorrections(candidate.id)) >= 3) {
      await broadcastGate(
        candidate.projectID,
        candidate.id,
        "blocked",
        `blocked:${candidate.id}:${v.id}`,
        "Verification failed 3 times. Review the failures and resume Build manually.",
      );
      throw new Error(
        "Automatic repair paused after three failed Verifications. Review the failures and resume Build manually.",
      );
    }
    promptedRepairs.add(v.id);
    await agent.prompt(
      candidate.id,
      verificationRepairInstructions({
        verificationId: v.id,
        commit: sha,
        runURL: runUrl,
        diagnosis: persisted,
      }),
      candidate.userID,
      v.id,
      true,
    );
    await db
      .update(ticketTable)
      .set({ deliveryState: "building", updatedAt: query`now()` })
      .where(and(eq(ticketTable.id, candidate.id), eq(ticketTable.deliveryState, "verifying")));
    await notifyIf(db, [{ id: candidate.id }], candidate.id);
    return true;
  }

  async function settleSuccessRun(
    candidate: VerificationCandidate,
    sha: string,
    repo: ForgeRepository,
    v: VerificationRow,
    runID: number,
    pr?: { number: number; baseSha?: string | undefined; headSha: string },
  ) {
    if (!(await isActive(v.id, candidate.id))) return;
    const receipt = candidate.baseSHA
      ? await observeReceipt(repo, runID, candidate.baseSHA, sha, pr)
      : null;
    if (!receipt) return;
    const summary = bounded(
      `CI checks passed on ${sha.slice(0, 12)}.${receipt.complete ? "" : " Detailed check logs are incomplete."}`,
    );
    const recorded = await recordVerificationOutcome(v, true, summary, null, receipt);
    if (recorded) {
      v.state = "succeeded";
      v.diagnosis = recorded.diagnosis;
      await db
        .update(ticketTable)
        .set({ deliveryState: "reviewing", updatedAt: query`now()` })
        .where(
          and(
            eq(ticketTable.id, candidate.id),
            inArray(ticketTable.deliveryState, ["building", "verifying"]),
          ),
        );
      await broadcastGate(
        candidate.projectID,
        candidate.id,
        "ready-for-review",
        `ready-for-review:${candidate.id}:${v.id}`,
        "Checks passed — ready for review.",
      );
    }
    await stopOne(repo, v);
    return {
      deliveryState: recorded ? ("reviewing" as const) : undefined,
      promptedRepair: false,
    };
  }

  async function settleCompletedRun(
    candidate: VerificationCandidate,
    sha: string,
    repo: ForgeRepository,
    v: VerificationRow,
    run: Awaited<ReturnType<ForgeClient["listActionRuns"]>>[number],
    pr?: { number: number; baseSha?: string | undefined; headSha: string },
  ) {
    if (run.status === "success") return settleSuccessRun(candidate, sha, repo, v, run.id, pr);
    const diag = verificationDiagnosisInput.parse(
      v.diagnosis ?? (await forge.diagnoseVerification(repo, run.id)),
    );
    if (diag.kind === "pending" || !(await isActive(v.id, candidate.id))) return;
    const recorded = await recordVerificationOutcome(v, false, bounded(diag.summary), diag, null);
    if (recorded) {
      v.state = "failed";
      v.diagnosis = recorded.diagnosis;
    }
    await stopOne(repo, v);
    const promptedRepair = await maybePromptRepair(
      candidate,
      sha,
      run.url,
      v,
      recorded?.diagnosis ?? v.diagnosis,
    );
    return {
      deliveryState: promptedRepair ? ("building" as const) : undefined,
      promptedRepair,
    };
  }

  async function ensureActiveRuntime(
    candidate: VerificationCandidate,
    repo: ForgeRepository,
    v: VerificationRow,
    status: string,
  ) {
    const heldFailure =
      v.state === "failed" &&
      verificationDiagnosisInput.safeParse(v.diagnosis).data?.kind !== "check-failed";
    const staleReady =
      status === "waiting" &&
      v.actorState === "ready" &&
      Boolean(v.updatedAt) &&
      Date.now() - new Date(v.updatedAt ?? 0).getTime() > 45_000;
    if (heldFailure || staleReady) return stopOne(repo, v);
    const nextState = status === "running" ? ("running" as const) : ("runner-starting" as const);
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(v.actorName || v.actorState),
      runtimeState: v.actorState,
      onRuntimeEnded: async () => {
        const diag = verificationDiagnosisInput.parse({
          kind: "execution-failed",
          summary: bounded(
            "Verification environment is unavailable. The recorded runtime ended before the queued checks were accepted.",
            1_000,
          ),
          jobs: [],
        });
        await notifyIf(
          db,
          await db
            .update(verification)
            .set({
              state: "failed",
              summary: diag.summary,
              completedAt: query`now()`,
              updatedAt: query`now()`,
              diagnosis: diag,
            })
            .where(
              and(
                eq(verification.id, v.id),
                inArray(verification.state, ["pending", "runner-starting", "running"]),
              ),
            )
            .returning({ ticketId: verification.ticketId }),
        );
        v.state = "failed";
        v.diagnosis = diag;
        await stopOne(repo, v);
      },
      hasRunner: Boolean(v.runnerID && v.runnerUUID && v.runnerToken),
      runner: {
        forge,
        repository: repo,
        name: `kabiro-${v.id.replaceAll("-", "").slice(0, 16)}`,
        previousRunnerID: v.runnerID ? Number(v.runnerID) : null,
        persist: async (r) => {
          const updated = await db
            .update(verification)
            .set({
              runnerId: r.id,
              runnerUuid: r.uuid,
              runnerToken: r.token,
              updatedAt: query`now()`,
            })
            .where(
              and(
                eq(verification.id, v.id),
                inArray(verification.state, ["pending", "runner-starting", "running"]),
              ),
            )
            .returning({ id: verification.id });
          if (updated.length !== 1) return false;
          Object.assign(v, { runnerID: String(r.id), runnerUUID: r.uuid, runnerToken: r.token });
          return true;
        },
        onRegistered: async () => void (await notifyIf(db, [{ id: candidate.id }], candidate.id)),
      },
      startRuntime: async () => void (await runtime.startVerification(v.id, candidate.userID)),
      onStarted: async () => {
        await notifyIf(
          db,
          await db
            .update(verification)
            .set({ state: nextState, updatedAt: query`now()` })
            .where(
              and(
                eq(verification.id, v.id),
                inArray(verification.state, ["pending", "runner-starting", "running"]),
                ne(verification.state, nextState),
              ),
            )
            .returning({ id: verification.id }),
          candidate.id,
        );
        v.state = nextState;
      },
    });
  }

  return {
    async ensure(
      candidate: VerificationCandidate,
      repo: ForgeRepository,
      pr: { number: number; baseSha?: string | undefined; headSha: string; merged: boolean },
    ) {
      if (!candidate.commitSHA || pr.headSha !== candidate.commitSHA || pr.merged) return null;
      const v = await ensureRecord(candidate, candidate.commitSHA, repo, pr.number);
      if (!v || v.state === "cancelled") return null;
      if (v.state === "succeeded") {
        await stopOne(repo, v);
        return { row: v, promptedRepair: false };
      }
      const run = (await forge.listActionRuns(repo, candidate.commitSHA)).find(
        (r) =>
          r.workflowID === WORKFLOW_ID &&
          r.event === "pull_request" &&
          (!v.actionRunID || String(r.id) === v.actionRunID),
      );
      if (!run || !(await isActive(v.id, candidate.id))) return { row: v, promptedRepair: false };
      if (!v.actionRunID) {
        await notifyIf(
          db,
          await db
            .update(verification)
            .set({ actionRunId: run.id, actionRunUrl: run.url, updatedAt: query`now()` })
            .where(and(eq(verification.id, v.id), isNull(verification.actionRunId)))
            .returning({ ticketId: verification.ticketId }),
        );
        v.actionRunID = String(run.id);
      }
      if (TERMINAL_STATUSES.has(run.status)) {
        const settled = await settleCompletedRun(candidate, candidate.commitSHA, repo, v, run, pr);
        return { row: v, ...settled };
      }
      await ensureActiveRuntime(candidate, repo, v, run.status);
      return { row: v, promptedRepair: false };
    },
    async cancel(ticketID: string, repo: ForgeRepository, keepCommitSHA: string | null = null) {
      const rows = await db.execute<VerStopRow>(query`
        WITH cancelled AS (
          UPDATE kabiro.verification v
          SET state='cancelled', completed_at=COALESCE(completed_at, now()), updated_at=now()
          WHERE v.ticket_id=${ticketID}
            AND (${keepCommitSHA}::text IS NULL OR (v.commit_sha<>${keepCommitSHA} AND ${keepCommitSHA}=(SELECT head_sha FROM kabiro.ticket WHERE id=v.ticket_id)))
            AND (
              v.state IN ('pending','runner-starting','running')
              OR (v.state='cancelled' AND (
                v.runner_id IS NOT NULL
                OR EXISTS(SELECT 1 FROM kabiro.workspace w WHERE w.id=v.id AND w.state IN ('starting','ready'))
              ))
            )
          RETURNING v.id, v.runner_id
        )
        SELECT c.id, w.actor_name AS "actorName", w.state AS "actorState", c.runner_id::text AS "runnerID"
        FROM cancelled c LEFT JOIN kabiro.workspace w ON w.id=c.id`);
      await notifyIf(db, rows, ticketID);
      await runBounded(rows, 6, (v) => stopOne(repo, v));
    },
    async revokeRetainedRunners(ticketID: string, repo: ForgeRepository) {
      const retained = await db
        .select({
          id: verification.id,
          actorName: workspace.actorName,
          actorState: workspace.state,
          runnerID: query<string | null>`${verification.runnerId}::text`,
        })
        .from(verification)
        .leftJoin(workspace, eq(workspace.id, verification.id))
        .where(and(eq(verification.ticketId, ticketID), isNotNull(verification.runnerId)));
      await runBounded(retained, 6, (v) => stopOne(repo, v));
      const [rem] = await db
        .select({ id: verification.id })
        .from(verification)
        .where(and(eq(verification.ticketId, ticketID), isNotNull(verification.runnerId)))
        .limit(1);
      if (rem) throw new Error("Verification runner revocation is not confirmed");
    },
  };
}
