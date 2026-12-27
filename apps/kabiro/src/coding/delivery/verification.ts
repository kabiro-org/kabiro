import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql as query,
  type SQL,
} from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { ticket as T, verification as V, type WorkspaceState, workspace } from "#db/schema";
import {
  verificationChangeScopeFromFiles,
  verificationDiagnosisInput,
  verificationRepairInstructions,
} from "#domain/agent-execution";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { activeRuns } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import {
  type AgentController,
  activeDeliveryWhere,
  bounded,
  type Database,
  type ForgeClient,
  isVerificationCleanedUp,
  notifyIf,
  patchVerification,
  promptAutomaticRepair,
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
const ACTIVE_VER = ["pending", "runner-starting", "running"] as const;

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
  runnerID: string | null;
  runnerUUID: string | null;
  runnerToken: string | null;
  diagnosis: unknown;
  reviewId: string | null;
  reviewState: "pending" | "running" | "passed" | "changes-requested" | "incomplete" | null;
  reviewResult: unknown;
};

export const stopVerificationResources = (
  deps: {
    db: DbExecutor;
    runtime: Pick<RuntimeController, "stop">;
    forge: Pick<ForgeClient, "deleteRunner">;
  },
  repository: ForgeRepository,
  target: VerStopRow,
  options?: { swallowErrors?: boolean; onStopped?: () => void; onRevoked?: () => void },
) =>
  teardownEphemeralRunnerResources({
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
          await patchVerification(
            deps.db,
            and(eq(V.id, target.id), eq(V.runnerId, Number(target.runnerID))),
            { runnerId: null },
          );
          options?.onRevoked?.();
        }
      : undefined,
    swallowErrors: options?.swallowErrors ?? false,
    stopLabel: "Verification runtime stop",
  });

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
) {
  const db = database.db;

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

  const selectStopRows = (where: SQL | undefined) =>
    db
      .select({
        id: V.id,
        actorName: workspace.actorName,
        actorState: workspace.state,
        runnerID: query<string | null>`${V.runnerId}::text`,
      })
      .from(V)
      .leftJoin(workspace, eq(workspace.id, V.id))
      .where(where);

  const readVerification = (ticketID: string, commitSHA: string): Promise<VerificationRow[]> =>
    db
      .select({
        id: V.id,
        state: V.state,
        actionRunID: query<string | null>`${V.actionRunId}::text`,
        actorName: workspace.actorName,
        actorState: workspace.state,
        runnerID: query<string | null>`${V.runnerId}::text`,
        runnerUUID: query<string | null>`${V.runnerUuid}::text`,
        runnerToken: V.runnerToken,
        diagnosis: V.diagnosis,
        reviewId: V.reviewId,
        reviewState: V.reviewState,
        reviewResult: V.reviewResult,
      })
      .from(V)
      .leftJoin(workspace, eq(workspace.id, V.id))
      .where(and(eq(V.ticketId, ticketID), eq(V.commitSha, commitSHA)));

  const isActive = async (id: string, ticketID: string, requireIdle = false) => {
    if (requireIdle && activeRuns.hasActiveChange(ticketID)) return false;
    const [row] = await db
      .select({ id: V.id })
      .from(V)
      .innerJoin(T, eq(T.id, V.ticketId))
      .where(
        and(
          eq(V.id, id),
          notInArray(V.state, ["succeeded", "cancelled"]),
          eq(V.commitSha, T.headSha),
          activeDeliveryWhere(),
        ),
      )
      .limit(1);
    return Boolean(row);
  };

  async function ensureRecord(
    c: VerificationCandidate,
    commitSHA: string,
    repo: ForgeRepository,
    prNum: number,
  ) {
    const [existing] = await readVerification(c.id, commitSHA);
    if (existing) return existing;
    const [candWf, protWf] = await Promise.all([
      forge.getFile(repo, verificationWorkflowPath, commitSHA),
      forge.getFile(repo, verificationWorkflowPath, c.defaultBranch),
    ]);
    if (!protWf.trim()) throw new Error("Kabiro Verification workflow is empty");
    if (candWf !== protWf)
      throw new Error("Change modifies the protected Kabiro Verification workflow");
    const [active] = await db
      .select({ id: T.id })
      .from(T)
      .where(and(eq(T.id, c.id), activeDeliveryWhere()));
    if (!active) return undefined;
    const inserted = await db
      .insert(V)
      .values({
        id: crypto.randomUUID(),
        ticketId: c.id,
        commitSha: commitSHA,
        prNumber: prNum,
        createdBy: c.userID,
      })
      .onConflictDoNothing()
      .returning({ id: V.id });
    if (inserted.length) {
      await db
        .update(T)
        .set({ deliveryState: "verifying", updatedAt: query`now()` })
        .where(and(eq(T.id, c.id), eq(T.deliveryState, "building")));
      await notifyIf(db, inserted, c.id);
    }
    return (await readVerification(c.id, commitSHA))[0];
  }

  const recordOutcome = (
    v: VerificationRow,
    ok: boolean,
    summary: string,
    diag: unknown,
    receipt: unknown,
  ) => {
    const [diagJson, recJson] = [diag ? JSON.stringify(diag) : null, JSON.stringify({ receipt })];
    return db
      .update(V)
      .set({
        state: ok ? "succeeded" : "failed",
        summary,
        completedAt: query`now()`,
        updatedAt: query`now()`,
        diagnosis: ok
          ? query`CASE WHEN octet_length((COALESCE(${V.diagnosis},'{}'::jsonb) || ${recJson}::text::jsonb)::text)<=24000 THEN COALESCE(${V.diagnosis},'{}'::jsonb) || ${recJson}::text::jsonb ELSE ${V.diagnosis} END`
          : query`${diagJson}::text::jsonb`,
      })
      .where(
        and(
          eq(V.id, v.id),
          notInArray(V.state, ["succeeded", "cancelled"]),
          ok ? undefined : isNull(V.diagnosis),
        ),
      )
      .returning({ ticketId: V.ticketId, diagnosis: V.diagnosis })
      .then((rows) => notifyIf(db, rows));
  };

  async function settleSuccess(
    c: VerificationCandidate,
    sha: string,
    repo: ForgeRepository,
    v: VerificationRow,
    runID: number,
    pr?: { number: number; baseSha?: string | undefined; headSha: string },
  ) {
    if (!(await isActive(v.id, c.id)) || !c.baseSHA) return;
    const obs = await forge.observeVerification(repo, runID, sha);
    if (obs.status !== "success" && obs.status !== "unknown") return;
    const prFiles =
      pr?.headSha === sha &&
      pr.baseSha === c.baseSHA &&
      typeof forge.listPullRequestFiles === "function"
        ? await forge.listPullRequestFiles(repo, pr.number).catch(() => null)
        : null;
    obs.changes =
      prFiles && !prFiles.truncated
        ? verificationChangeScopeFromFiles(
            c.baseSHA,
            prFiles.files.flatMap((f) => [
              { path: f.filename, status: f.status },
              ...(f.status === "renamed" && f.previousFilename
                ? [{ path: f.previousFilename, status: "deleted" as const }]
                : []),
            ]),
          )
        : null;
    const recorded = await recordOutcome(
      v,
      true,
      bounded(
        `CI checks passed on ${sha.slice(0, 12)}.${obs.complete ? "" : " Detailed check logs are incomplete."}`,
      ),
      null,
      obs,
    );
    if (recorded) {
      v.state = "succeeded";
      v.diagnosis = recorded.diagnosis;
      await db
        .update(T)
        .set({ deliveryState: "reviewing", updatedAt: query`now()` })
        .where(and(eq(T.id, c.id), inArray(T.deliveryState, ["building", "verifying"])));
    }
    await stopOne(repo, v);
    return { deliveryState: recorded ? ("reviewing" as const) : undefined, promptedRepair: false };
  }

  async function settleFailure(
    c: VerificationCandidate,
    sha: string,
    repo: ForgeRepository,
    v: VerificationRow,
    run: Awaited<ReturnType<ForgeClient["listActionRuns"]>>[number],
  ) {
    const diag = verificationDiagnosisInput.parse(
      v.diagnosis ?? (await forge.diagnoseVerification(repo, run.id)),
    );
    if (diag.kind === "pending" || !(await isActive(v.id, c.id))) return;
    const recorded = await recordOutcome(v, false, bounded(diag.summary), diag, null);
    if (recorded) {
      v.state = "failed";
      v.diagnosis = recorded.diagnosis;
    }
    await stopOne(repo, v);
    const persisted = verificationDiagnosisInput.safeParse(recorded?.diagnosis ?? v.diagnosis).data;
    const promptedRepair =
      isVerificationCleanedUp(v) &&
      persisted?.kind === "check-failed" &&
      (await isActive(v.id, c.id, true))
        ? await promptAutomaticRepair(db, agent, {
            ticketID: c.id,
            verificationID: v.id,
            userID: c.userID,
            commandID: v.id,
            promptText: verificationRepairInstructions({
              verificationId: v.id,
              commit: sha,
              runURL: run.url,
              diagnosis: persisted,
            }),
            column: "repairPromptedAt",
            limitError:
              "Automatic repair paused after three failed Verifications. Review the failures and resume Build manually.",
            fromStates: ["verifying"],
          })
        : false;
    return { deliveryState: promptedRepair ? ("building" as const) : undefined, promptedRepair };
  }

  async function reconcileActiveRun(
    c: VerificationCandidate,
    repo: ForgeRepository,
    v: VerificationRow,
    runStatus: string,
  ) {
    const nextState = runStatus === "running" ? ("running" as const) : ("runner-starting" as const);
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(v.actorName || v.actorState),
      runtimeState: v.actorState,
      onRuntimeEnded: async () => {
        const diag = verificationDiagnosisInput.parse({
          kind: "execution-failed",
          summary:
            "Verification environment is unavailable. The recorded runtime ended before the queued checks were accepted.",
          jobs: [],
        });
        await patchVerification(db, and(eq(V.id, v.id), inArray(V.state, [...ACTIVE_VER])), {
          state: "failed",
          summary: diag.summary,
          completedAt: query`now()`,
          diagnosis: diag,
        });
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
            .update(V)
            .set({
              runnerId: r.id,
              runnerUuid: r.uuid,
              runnerToken: r.token,
              updatedAt: query`now()`,
            })
            .where(and(eq(V.id, v.id), inArray(V.state, [...ACTIVE_VER])))
            .returning({ id: V.id });
          if (updated.length !== 1) return false;
          Object.assign(v, { runnerID: String(r.id), runnerUUID: r.uuid, runnerToken: r.token });
          return true;
        },
        onRegistered: async () => void (await notifyIf(db, [{ id: c.id }], c.id)),
      },
      startRuntime: async () => void (await runtime.startVerification(v.id, c.userID)),
      onStarted: async () => {
        await patchVerification(
          db,
          and(eq(V.id, v.id), inArray(V.state, [...ACTIVE_VER]), ne(V.state, nextState)),
          { state: nextState },
          c.id,
        );
        v.state = nextState;
      },
    });
  }

  return {
    async ensure(
      c: VerificationCandidate,
      repo: ForgeRepository,
      pr: { number: number; baseSha?: string | undefined; headSha: string; merged: boolean },
    ) {
      if (!c.commitSHA || pr.headSha !== c.commitSHA || pr.merged) return null;
      const v = await ensureRecord(c, c.commitSHA, repo, pr.number);
      if (!v || v.state === "cancelled") return null;
      if (v.state === "succeeded") {
        await stopOne(repo, v);
        return { row: v, promptedRepair: false };
      }
      const run = (await forge.listActionRuns(repo, c.commitSHA)).find(
        (r) =>
          r.workflowID === WORKFLOW_ID &&
          r.event === "pull_request" &&
          (!v.actionRunID || String(r.id) === v.actionRunID),
      );
      if (!run || !(await isActive(v.id, c.id))) return { row: v, promptedRepair: false };
      if (!v.actionRunID) {
        await patchVerification(db, and(eq(V.id, v.id), isNull(V.actionRunId)), {
          actionRunId: run.id,
          actionRunUrl: run.url,
        });
        v.actionRunID = String(run.id);
      }
      if (TERMINAL_STATUSES.has(run.status))
        return {
          row: v,
          ...(run.status === "success"
            ? await settleSuccess(c, c.commitSHA, repo, v, run.id, pr)
            : await settleFailure(c, c.commitSHA, repo, v, run)),
        };
      if (
        v.state === "failed" &&
        verificationDiagnosisInput.safeParse(v.diagnosis).data?.kind !== "check-failed"
      ) {
        await stopOne(repo, v);
        return { row: v, promptedRepair: false };
      }
      await reconcileActiveRun(c, repo, v, run.status);
      return { row: v, promptedRepair: false };
    },
    async cancel(ticketID: string, repo: ForgeRepository, keepCommitSHA: string | null = null) {
      const targets = await selectStopRows(
        and(
          eq(V.ticketId, ticketID),
          keepCommitSHA ? ne(V.commitSha, keepCommitSHA) : undefined,
          or(
            inArray(V.state, [...ACTIVE_VER]),
            and(
              eq(V.state, "cancelled"),
              or(isNotNull(V.runnerId), inArray(workspace.state, ["starting", "ready"])),
            ),
          ),
        ),
      );
      if (!targets.length) return;
      await db
        .update(V)
        .set({
          state: "cancelled",
          completedAt: query`COALESCE(${V.completedAt}, now())`,
          updatedAt: query`now()`,
        })
        .where(
          inArray(
            V.id,
            targets.map((t) => t.id),
          ),
        );
      await notifyIf(db, targets, ticketID);
      await runBounded(targets, 6, (v) => stopOne(repo, v));
    },
    async revokeRetainedRunners(ticketID: string, repo: ForgeRepository) {
      const retained = await selectStopRows(and(eq(V.ticketId, ticketID), isNotNull(V.runnerId)));
      await runBounded(retained, 6, (v) => stopOne(repo, v));
      const [rem] = await db
        .select({ id: V.id })
        .from(V)
        .where(and(eq(V.ticketId, ticketID), isNotNull(V.runnerId)))
        .limit(1);
      if (rem) throw new Error("Verification runner revocation is not confirmed");
    },
  };
}
