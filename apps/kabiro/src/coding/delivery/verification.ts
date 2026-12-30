import { and, eq, inArray, isNotNull, isNull, ne, or, sql as query, type SQL } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { ticket as T, verification as V, workspace } from "#db/schema";
import type { BlastRadius } from "#domain/review";
import { verificationRepairInstructions } from "#domain/agent-execution";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { activeRuns } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import {
  type AgentController,
  activeDeliveryWhere,
  type Database,
  type DeliveryState,
  type ForgeClient,
  isVerificationCleanedUp,
  notifyIf,
  observeCandidateChecks,
  patchVerification,
  promptAutomaticRepair,
  queuedDeliveryWhere,
  type RuntimeController,
  verificationColumns,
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

type VerificationCandidate = DeliveryState;
type VerificationRow = {
  id: string;
  commitSHA: string;
  actionRunID: number | null;
  cancelledAt: Date | null;
  executionError: string | null;
  actorName: string | null;
  actorState: string | null;
  runnerID: string | null;
  runnerUUID: string | null;
  runnerToken: string | null;
  reviewId: string | null;
  reviewState: "pending" | "running" | "passed" | "changes-requested" | "incomplete" | null;
  reviewResult: unknown;
  changedFiles: string[] | null;
  blastRadius: BlastRadius | null;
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
    stopRuntime: target.actorName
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
            { runnerId: null, runnerUuid: null, runnerToken: null, runnerJobHandle: null },
          );
          options?.onRevoked?.();
        }
      : undefined,
    swallowErrors: options?.swallowErrors ?? false,
    stopLabel: "Verification runtime stop",
  });

export function createDeliveryVerification(
  database: Database,
  runtime: Pick<RuntimeController, "startVerification" | "stop"> & {
    get?(id: string): Promise<{ state: string } | null | undefined>;
  },
  forge: Pick<
    ForgeClient,
    | "getFile"
    | "listActionRuns"
    | "readVerificationEvidence"
    | "registerEphemeralRunner"
    | "deleteRunner"
  >,
  agent: Pick<AgentController, "prompt">,
) {
  const db = database.db;
  // Only live teardown work. Runner/Actor handles remain the durable cleanup authority.
  const cleaning = new Map<string, Promise<void>>();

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

  const cleanup = (repo: ForgeRepository, v: VerStopRow) => {
    const current = cleaning.get(v.id);
    if (current) return current;
    const work = stopOne(repo, v)
      .then(async () => {
        if (isVerificationCleanedUp(v))
          await patchVerification(db, and(eq(V.id, v.id), isNull(V.completedAt)), {
            completedAt: query`now()`,
          });
      })
      .catch(reportFailure("Verification cleanup"))
      .finally(() => cleaning.delete(v.id));
    cleaning.set(v.id, work);
    return work;
  };

  const selectStopRows = (where: SQL | undefined) =>
    db
      .select({
        id: V.id,
        actorName: workspace.actorName,
        actorState: query<string | null>`NULL`,
        runnerID: query<string | null>`${V.runnerId}::text`,
      })
      .from(V)
      .leftJoin(workspace, eq(workspace.id, V.id))
      .where(where);

  const verifiableWhere = () => or(activeDeliveryWhere(), queuedDeliveryWhere());

  const isActive = async (id: string, ticketID: string, requireIdle = false) => {
    if (requireIdle && activeRuns.hasActiveChange(ticketID)) return false;
    const [row] = await db
      .select({ id: V.id })
      .from(V)
      .innerJoin(T, eq(T.id, V.ticketId))
      .where(
        and(
          eq(V.id, id),
          isNull(V.cancelledAt),
          eq(V.commitSha, T.headSha),
          verifiableWhere(),
          requireIdle ? isNull(T.codingAdmission) : undefined,
        ),
      )
      .limit(1);
    return Boolean(row);
  };

  async function ensureRecord(c: VerificationCandidate, commitSHA: string, repo: ForgeRepository) {
    const existing = c.verification;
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
      .where(and(eq(T.id, c.id), verifiableWhere()));
    if (!active) return undefined;
    const inserted = await db
      .insert(V)
      .values({
        id: crypto.randomUUID(),
        ticketId: c.id,
        commitSha: commitSHA,
        createdBy: c.userID,
      })
      .onConflictDoNothing()
      .returning(verificationColumns);
    if (inserted.length) await notifyIf(db, inserted, c.id);
    const row = inserted[0];
    return row ? { ...row, actorName: null, actorState: null } : undefined;
  }

  async function reconcileActiveRun(
    c: VerificationCandidate,
    repo: ForgeRepository,
    v: VerificationRow,
  ) {
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(v.actorName || v.actorState),
      runtimeState: v.actorState,
      onRuntimeEnded: async () => {
        v.executionError =
          "Verification environment is unavailable. The recorded runtime ended before the queued checks were accepted.";
        await patchVerification(db, and(eq(V.id, v.id), isNull(V.cancelledAt)), {
          executionError: v.executionError,
          completedAt: query`now()`,
        });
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
            .where(
              and(eq(V.id, v.id), isNull(V.cancelledAt), isNull(V.completedAt), isNull(V.runnerId)),
            )
            .returning({ id: V.id });
          if (updated.length !== 1) return false;
          Object.assign(v, { runnerID: String(r.id), runnerUUID: r.uuid, runnerToken: r.token });
          return true;
        },
        onRegistered: async () => void (await notifyIf(db, [{ id: c.id }], c.id)),
      },
      startRuntime: async () => void (await runtime.startVerification(v.id, c.userID)),
    });
  }

  async function settleCandidate(
    c: VerificationCandidate,
    repo: ForgeRepository,
    v: VerificationRow,
    checks: Awaited<ReturnType<typeof observeCandidateChecks>>,
    promptRepair = true,
  ) {
    void cleanup(repo, v);
    const diag = checks.failure;
    const promptedRepair =
      promptRepair && diag?.kind === "check-failed" && (await isActive(v.id, c.id, true))
        ? await promptAutomaticRepair(db, agent, {
            ticketID: c.id,
            verificationID: v.id,
            userID: c.userID,
            commandID: v.id,
            promptText: verificationRepairInstructions({
              verificationId: v.id,
              commit: v.commitSHA,
              runURL: checks.run?.url ?? "",
              diagnosis: diag,
            }),
            column: "repairPromptedAt",
            limitError:
              "Automatic repair paused after three failed Verifications. Review the failures and resume Build manually.",
          })
        : false;
    return {
      row: { ...v, ...checks },
      promptedRepair,
    };
  }

  return {
    close: () => Promise.allSettled([...cleaning.values()]).then(() => {}),
    async release(ticketID: string, repo: ForgeRepository) {
      for (const row of await selectStopRows(
        and(eq(V.ticketId, ticketID), or(isNotNull(V.runnerId), isNotNull(workspace.actorUid))),
      ))
        void cleanup(repo, row);
    },
    async ensure(
      c: VerificationCandidate,
      repo: ForgeRepository,
      pr: { number: number; baseSha?: string | undefined; headSha: string; merged: boolean },
      options?: { promptRepair?: boolean | undefined },
    ) {
      const promptRepair = options?.promptRepair ?? true;
      if (!c.commitSHA || pr.headSha !== c.commitSHA || pr.merged) return null;
      const v = await ensureRecord(c, c.commitSHA, repo);
      if (!v) return null;
      if (v.cancelledAt) return null;
      let checks = c.verification ?? (await observeCandidateChecks(forge, c.repositoryURL, v));
      const run = checks.run;
      if (!run && !v.executionError) return { row: { ...v, ...checks }, promptedRepair: false };
      if (!(await isActive(v.id, c.id))) return { row: { ...v, ...checks }, promptedRepair: false };
      if (run && !v.actionRunID) {
        await patchVerification(db, and(eq(V.id, v.id), isNull(V.actionRunId)), {
          actionRunId: run.id,
        });
        v.actionRunID = run.id;
      }
      if (checks.state === "succeeded" || checks.state === "failed" || v.executionError) {
        return settleCandidate(c, repo, v, checks, promptRepair);
      }
      await reconcileActiveRun(c, repo, v);
      if (v.executionError) {
        checks = await observeCandidateChecks(forge, c.repositoryURL, v);
        return settleCandidate(c, repo, v, checks, promptRepair);
      }
      return { row: { ...v, ...checks }, promptedRepair: false };
    },
    async cancel(ticketID: string, repo: ForgeRepository, keepCommitSHA: string | null = null) {
      const targets = await selectStopRows(
        and(
          eq(V.ticketId, ticketID),
          keepCommitSHA ? ne(V.commitSha, keepCommitSHA) : undefined,
          or(isNull(V.cancelledAt), isNotNull(V.runnerId), isNotNull(workspace.actorUid)),
        ),
      );
      if (!targets.length) return;
      await db
        .update(V)
        .set({
          cancelledAt: query`COALESCE(${V.cancelledAt}, now())`,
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
      if (keepCommitSHA) for (const v of targets) void cleanup(repo, v);
      else await runBounded(targets, 6, (v) => cleanup(repo, v));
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
