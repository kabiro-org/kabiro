import { sql as query } from "drizzle-orm";
import { notifyInvalidation } from "#db/invalidation";
import { candidateReviewResultInput } from "#domain/review";
import { forgeRepositoryFromURL } from "#forge/repository";
import { publishWorkspaceCandidate } from "../../agents/agent/api";
import { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import type { ChangeCodeDiff, DeliveryView } from "./contracts";
import { createDeliveryCoordination } from "./integration";
import { createDeliveryPromotion, ensurePullRequest, reconcileMerge } from "./promotion";
import { type RetryDeliveryStep, retryDeliveryStep } from "./retry";
import {
  type AgentController,
  assertReadyForDelivery,
  countFailedCorrections,
  type Database,
  type DeliveryIntegration,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  getDeliveryView,
  hasActiveAgentTurn,
  IneligibleCommitError,
  listReconcilableChanges,
  loadDeliveryState,
  nextDeliveryAction,
  notifyIf,
  type RuntimeController,
} from "./state";
import { createDeliveryVerification } from "./verification";

function parseStoredPullRequest(meta: Record<string, unknown> | null | undefined): {
  number?: number | undefined;
  url?: string | undefined;
} {
  const stored = meta?.["pullRequest"] as
    | { number?: number | string | null; url?: string | null }
    | null
    | undefined;
  const raw = stored?.number;
  const number =
    typeof raw === "number" && Number.isInteger(raw) && raw > 0
      ? raw
      : typeof raw === "string" && /^[1-9]\d*$/.test(raw)
        ? Number(raw)
        : undefined;
  const url = typeof stored?.url === "string" && stored.url ? stored.url : undefined;
  return { ...(number ? { number } : {}), ...(url ? { url } : {}) };
}

export function createDeliveryController(
  database: Database,
  runtime: RuntimeController,
  agent: AgentController,
  retireBranch: (changeID: string) => Promise<void>,
  forgeBinding: { client: ForgeClient; owner: string },
  integration?: DeliveryIntegration,
  options?: {
    access?: Pick<
      ReturnType<typeof createAccessController>,
      "requireDevelopment" | "requireChange"
    >;
  },
) {
  const db = database.db;
  const access = options?.access ?? createAccessController(database);
  const { client: forge, owner: allowedOwner } = forgeBinding;
  const reconcilePromotion = createDeliveryPromotion(database, runtime, forge, retireBranch);
  const running = new Map<string, Promise<boolean>>();
  const dirty = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const projectQueue = createKeyedQueue();
  let [closed, reconcilingAll] = [false, false];
  let closing: Promise<void> | undefined;
  const coordination = createDeliveryCoordination(database);
  const failedCorrections = (changeID: string) => countFailedCorrections(db, changeID);
  const checks = createDeliveryVerification(database, runtime, forge, agent, failedCorrections);

  function reconcileTracked(changeID: string): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    const active = running.get(changeID);
    if (active) {
      dirty.add(changeID);
      return active;
    }
    const task = (async (): Promise<boolean> => {
      let progressed = false;
      try {
        do {
          dirty.delete(changeID);
          if (await reconcilePass(changeID)) progressed = true;
        } while (dirty.delete(changeID) && !closed);
        return progressed;
      } finally {
        running.delete(changeID);
      }
    })();
    running.set(changeID, task);
    pending.add(task);
    void task.finally(() => void pending.delete(task)).catch(() => {});
    return task;
  }

  const reconcile = (changeID: string): Promise<void> => reconcileTracked(changeID).then(() => {});

  async function ensureCandidateReview(change: DeliveryState) {
    const [ver] = await db.execute<{ id: string }>(
      query`SELECT id FROM kabiro.verification WHERE change_id=${change.id} AND commit_sha=${change.commitSHA} AND state='succeeded'`,
    );
    if (!ver || !(await checks.cleanupConfirmed(ver.id))) return;
    await notifyIf(
      db,
      await db.execute<{ id: string }>(query`
        INSERT INTO kabiro.candidate_review (id, verification_id, change_id, commit_sha, base_sha, created_by, focus_review_id)
        VALUES (${crypto.randomUUID()}::uuid, ${ver.id}::uuid, ${change.id}::uuid, ${change.commitSHA}, ${change.baseSHA}, ${change.userID}::uuid,
          (SELECT r.id FROM kabiro.candidate_review r JOIN kabiro.agent_turn t ON t.id=r.turn_id
           WHERE r.change_id=${change.id} AND r.commit_sha<>${change.commitSHA} AND r.state IN ('passed','changes-requested')
             AND t.state='completed' AND (r.state='passed' OR r.repair_prompted_at IS NOT NULL)
           ORDER BY r.created_at DESC, r.ordinal DESC LIMIT 1))
        ON CONFLICT (verification_id, ordinal) DO NOTHING RETURNING id`),
      change.id,
    );
    const [review] = await db.execute<{
      id: string;
      turnID: string | null;
      state: string;
      result: unknown;
      repairCommandID: string;
      repaired: boolean;
      userID: string;
      sessionState: string | null;
    }>(query`
      SELECT r.id, r.turn_id AS "turnID", r.state, r.result, r.repair_command_id AS "repairCommandID",
        r.repair_prompted_at IS NOT NULL AS repaired, r.created_by AS "userID", c.session_state AS "sessionState"
      FROM kabiro.candidate_review r JOIN kabiro.change c ON c.id=r.change_id
      WHERE r.verification_id=${ver.id} AND r.commit_sha=${change.commitSHA} ORDER BY r.ordinal DESC LIMIT 1`);
    if (
      !review ||
      (review.sessionState && review.sessionState !== "committed") ||
      (await hasActiveAgentTurn(db, change.id))
    )
      return;
    if (!review.turnID) {
      if (!agent.review) throw new Error("Independent candidate review is not configured");
      return void (await agent.review(change.id, review.id, review.userID));
    }
    if (review.state !== "changes-requested" || review.repaired) return;
    if ((await failedCorrections(change.id)) >= 3)
      throw new Error(
        "Automatic correction paused after three failed candidates. Review the findings and resume Build manually.",
      );
    const findings = candidateReviewResultInput
      .parse(review.result)
      .findings.filter((f) => f.severity === "blocking");
    await agent.prompt(
      change.id,
      [
        `Independent review of commit ${change.commitSHA} found these reproducible defects within the approved scope:`,
        ...findings.map(
          (f, i) =>
            `${i + 1}. ${f.title}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}\n${f.explanation}\nReproduction: ${f.reproduction}`,
        ),
        "Add or extend regression coverage for each fixed defect where the existing test toolchain supports it. Do not replace failing checks with skipped or weaker tests.",
        "Fix these defects in the retained checkout, preserve unrelated human edits and run the relevant checks. Do not weaken tests, expand scope for cosmetic preferences, commit or push. Kabiro will submit the corrected candidate for new exact Verification and independent review.",
      ].join("\n\n"),
      change.userID,
      review.repairCommandID,
      true,
    );
    await notifyIf(
      db,
      await db.execute<{ id: string }>(
        query`UPDATE kabiro.candidate_review SET repair_prompted_at=now() WHERE id=${review.id} AND repair_prompted_at IS NULL RETURNING id`,
      ),
      change.id,
    );
  }

  async function syncBaseBranch(change: DeliveryState, activeIntegration: DeliveryIntegration) {
    if (change.state !== "active") return change;
    const repo = forgeRepositoryFromURL(change.repositoryURL);
    const base =
      typeof forge.getDefaultBranchCached === "function"
        ? await forge.getDefaultBranchCached(repo)
        : await forge.getDefaultBranch(repo);
    if (base.headSha === change.baseSHA) return change;
    if (!(await activeIntegration.reconcile(change.id, base.headSha))) {
      await coordination.release(change.id);
      return null;
    }
    const updated = await loadDeliveryState(db, change.id);
    return updated?.baseSHA === base.headSha ? updated : null;
  }

  async function settleReviewSlot(change: DeliveryState) {
    const refreshed = await loadDeliveryState(db, change.id);
    const review =
      refreshed?.verification?.state === "succeeded" &&
      refreshed.latestReview?.baseSHA === change.baseSHA
        ? refreshed.latestReview
        : null;
    if (review?.state === "passed") {
      await notifyIf(
        db,
        await database.client<{ id: string }[]>`
          UPDATE kabiro.change SET meta=meta || jsonb_build_object('deliveryWaitingSha', ${change.commitSHA}::text)
          WHERE id=${change.id} AND state='active' AND (meta->>'deliveryWaitingSha') IS DISTINCT FROM ${change.commitSHA}::text RETURNING id`,
        change.id,
      );
      await coordination.release(change.id);
    } else if (review && !["pending", "running"].includes(review.state)) {
      await coordination.release(change.id);
    }
  }

  async function checkAndReview(
    state: DeliveryState,
    pull: Awaited<ReturnType<typeof ensurePullRequest>>,
  ) {
    await checks.ensure(state, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === state.commitSHA && !pull.pullRequest.merged)
      await ensureCandidateReview(state);
  }

  async function prepareIntegrated(
    state: DeliveryState,
    action: ReturnType<typeof nextDeliveryAction>,
    activeIntegration: DeliveryIntegration,
  ): Promise<DeliveryState | boolean> {
    if (action.kind === "release-waiting") {
      await coordination.release(state.id);
      return false;
    }
    if (action.kind === "review-with-open-threads") {
      await coordination.release(state.id);
      if (action.terminal) return false;
      await checkAndReview(state, await ensurePullRequest(db, forge, allowedOwner, state));
      return true;
    }
    if (!(await coordination.claim(state.projectID, state.id))) return true;
    return (await syncBaseBranch(state, activeIntegration)) ?? true;
  }

  async function reconcileActivePull(
    state: DeliveryState,
    action: ReturnType<typeof nextDeliveryAction>,
  ) {
    const pull = await ensurePullRequest(db, forge, allowedOwner, state);
    if (action.kind === "reconcile-merge") {
      await reconcileMerge(database, forge, state, pull.repository);
      await reconcilePromotion(state, pull.repository);
      if (integration && (await loadDeliveryState(db, state.id))?.mergeState === "failed")
        await coordination.release(state.id);
      return true;
    }
    await checkAndReview(state, pull);
    if (integration) await settleReviewSlot(state);
    return true;
  }

  async function runReconcile(initial: DeliveryState): Promise<boolean> {
    let state = initial;
    let action = nextDeliveryAction(state);
    const repo = forgeRepositoryFromURL(state.repositoryURL);
    if (action.kind === "cancel" || action.kind === "noop") {
      if (integration) await coordination.release(state.id);
      if (action.kind === "cancel") await checks.cancel(state.id, repo);
      return action.kind === "cancel";
    }
    await publishWorkspaceCandidate(database, state.id);
    await checks.cancel(state.id, repo, state.commitSHA);
    if (action.kind === "reconcile-delivered") {
      await reconcilePromotion(state, repo);
      if (integration) await coordination.release(state.id);
      return true;
    }
    if (integration) {
      const next = await prepareIntegrated(state, action, integration);
      if (typeof next === "boolean") return next;
      state = next;
      action = nextDeliveryAction(state);
    }
    return reconcileActivePull(state, action);
  }

  async function reconcilePass(changeID: string): Promise<boolean> {
    try {
      if (!integration) {
        const initial = await loadDeliveryState(db, changeID);
        return initial ? await runReconcile(initial) : false;
      }
      const [row] = await database.client<{ projectID: string }[]>`
        SELECT project_id AS "projectID" FROM kabiro.change WHERE id=${changeID}`;
      if (!row) return false;
      return await projectQueue.run(row.projectID, async () => {
        if (closed) return false;
        const current = await loadDeliveryState(db, changeID);
        return current ? await runReconcile(current) : false;
      });
    } catch (cause) {
      if (integration) await coordination.release(changeID);
      const message = failureMessage(cause, "Delivery failed");
      await notifyIf(
        db,
        await database.client<{ id: string }[]>`
          UPDATE kabiro.change SET failure=${message}, version=version+1
          WHERE id=${changeID} AND state NOT IN ('cancelled','delivered') AND failure IS DISTINCT FROM ${message} RETURNING id`,
        changeID,
      );
      return false;
    }
  }

  const requireView = (view: DeliveryView | null): DeliveryView => {
    if (!view) throw new CommandError("not-found", "Change not found");
    return view;
  };

  const api = {
    async sweep(): Promise<boolean> {
      if (closed) return false;
      if (reconcilingAll) return true;
      reconcilingAll = true;
      try {
        const changes = await listReconcilableChanges(db);
        if (!changes.length) return false;
        const byProject = new Map<string, string[]>();
        for (const c of changes)
          byProject.set(c.projectID, [...(byProject.get(c.projectID) ?? []), c.id]);
        let progressed = false;
        await runBounded([...byProject.values()], 6, async (ids) => {
          for (const id of ids) if (await reconcileTracked(id)) progressed = true;
        });
        return progressed;
      } finally {
        reconcilingAll = false;
      }
    },
    close() {
      closed = true;
      closing ??= Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
    async approve(changeID: string, userID: string) {
      const change = await loadDeliveryState(db, changeID);
      if (!change) throw new CommandError("not-found", "Change not found");
      await access.requireDevelopment(userID, change.projectID);
      const commitSHA = change.commitSHA;
      if (!commitSHA)
        throw new CommandError("conflict", "Change has no delivered commit candidate");
      const clearWaiting = async (sha?: string) =>
        notifyIf(
          db,
          await db.execute<{ id: string }>(query`
            UPDATE kabiro.change SET meta=meta || jsonb_build_object('deliveryWaitingSha', NULL::text)
            WHERE id=${changeID} AND state='active' ${sha ? query`AND (meta->>'deliveryWaitingSha')=${sha}::text` : query``} RETURNING id`),
          changeID,
        );
      if (integration) {
        await clearWaiting(commitSHA);
        if (!(await coordination.claim(change.projectID, changeID)))
          throw new CommandError(
            "conflict",
            "Another Change or its Staging recovery owns Delivery. This candidate stays queued.",
          );
      }
      const rejectIneligible = async (): Promise<never> => {
        if (integration) {
          await clearWaiting();
          void reconcile(changeID);
        }
        throw new CommandError("conflict", "Current commit is not eligible for delivery");
      };
      const repo = forgeRepositoryFromURL(change.repositoryURL);
      const [pr, base] = await Promise.all([
        forge.getPullRequest(repo, change.defaultBranch, change.branchName),
        forge.getDefaultBranch(repo),
      ]);
      if (!pr || pr.headSha !== commitSHA || base.headSha !== change.baseSHA)
        return rejectIneligible();
      const [approvalID, mergeID] = [crypto.randomUUID(), crypto.randomUUID()];
      try {
        await database.db.transaction(async (tx) => {
          if (integration) {
            const [slot] = await tx.execute<{ id: string }>(query`
              UPDATE kabiro.project SET delivery_queue_change_id=COALESCE(delivery_queue_change_id, ${changeID}), updated_at=now()
              WHERE id=${change.projectID} AND (delivery_queue_change_id IS NULL OR delivery_queue_change_id=${changeID}) RETURNING id`);
            if (!slot)
              throw new CommandError(
                "conflict",
                "This candidate no longer owns the Project Delivery slot.",
              );
            await notifyInvalidation(tx, { projectId: change.projectID, scope: "lifecycle" });
          }
          const fresh = await loadDeliveryState(tx, changeID);
          const ver = assertReadyForDelivery(fresh, { commitSHA, baseSHA: change.baseSHA });
          const cur = fresh?.deliveryApproval ?? null;
          const reuse =
            cur?.verificationId === ver.id &&
            cur.candidateReviewId === ver.reviewID &&
            cur.approvedBy === userID
              ? cur
              : null;
          const effApprovalID = reuse?.id ?? approvalID;
          const needMerge =
            !fresh?.mergeState ||
            (fresh.mergeState === "failed" && fresh.mergeApprovalID !== effApprovalID);
          const approvalJson = reuse
            ? null
            : JSON.stringify({
                id: approvalID,
                verificationId: ver.id,
                commitSha: ver.commitSHA,
                approvedBy: userID,
                approvedAt: new Date().toISOString(),
                candidateReviewId: ver.reviewID,
              });
          const mergeJson = needMerge
            ? JSON.stringify({
                id: mergeID,
                approvalId: effApprovalID,
                commitSha: ver.commitSHA,
                baseSha: change.baseSHA,
                pullRequestNumber: pr.number,
                mergeSha: null,
                state: "pending",
              })
            : null;
          const transitioned = await notifyIf(
            tx,
            await tx.execute<{ id: string }>(query`
              UPDATE kabiro.change
              SET state='delivering', failure=NULL, version=version+1,
                  delivery_approval=COALESCE(${approvalJson}::text::jsonb, delivery_approval),
                  meta=CASE WHEN ${mergeJson}::text::jsonb IS NOT NULL THEN meta || jsonb_build_object('merge', ${mergeJson}::text::jsonb) ELSE meta END
              WHERE id=${changeID} AND state='active' RETURNING id`),
            changeID,
          );
          if (!transitioned)
            throw new CommandError(
              "conflict",
              "Wait for the current implementation to finish before delivery.",
            );
        });
      } catch (cause) {
        if (cause instanceof IneligibleCommitError) return rejectIneligible();
        throw cause;
      }
      void reconcile(changeID);
      return getDeliveryView(database, changeID);
    },
    async cancel(changeID: string) {
      const change = await loadDeliveryState(db, changeID);
      if (change) await checks.cancel(changeID, forgeRepositoryFromURL(change.repositoryURL));
    },
    async retryStep(
      changeID: string,
      userID: string,
      commandID: string,
      step:
        | { kind: "promotion"; promotionID: string }
        | { kind: "bootstrap"; verificationID: string; runtimeAttemptID: string }
        | { kind: "resume-checks" }
        | { kind: "review"; previousReviewID: string },
    ) {
      const resolved: RetryDeliveryStep =
        step.kind === "promotion"
          ? {
              ...step,
              defaultHead: async (url) =>
                (await forge.getDefaultBranch(forgeRepositoryFromURL(url))).headSha,
            }
          : step.kind === "review"
            ? { ...step, agent }
            : step;
      const admitted = await retryDeliveryStep(database, changeID, userID, commandID, resolved);
      if (step.kind === "resume-checks" || (admitted && step.kind !== "review"))
        await reconcile(changeID);
      return getDeliveryView(database, changeID);
    },
    async stopForTrash(changeID: string) {
      const change = await loadDeliveryState(db, changeID);
      if (!change) return;
      const repo = forgeRepositoryFromURL(change.repositoryURL);
      await checks.cancel(changeID, repo);
      dirty.delete(changeID);
      while (running.has(changeID)) {
        const active = running.get(changeID);
        dirty.delete(changeID);
        if (!active) break;
        await active.catch(() => {});
      }
      await checks.cancel(changeID, repo);
      await checks.revokeRetainedRunners(changeID, repo);
    },
    get: (changeID: string) => getDeliveryView(database, changeID),
    async view(userID: string, changeID: string): Promise<DeliveryView> {
      await access.requireChange(userID, changeID);
      return requireView(await getDeliveryView(database, changeID));
    },
    async diff(userID: string, changeID: string): Promise<ChangeCodeDiff> {
      const change = await loadDeliveryState(db, changeID);
      if (!change) throw new CommandError("not-found", "Change not found");
      await access.requireDevelopment(userID, change.projectID);
      const repo = forgeRepositoryFromURL(change.repositoryURL);
      let { number: prNumber, url: prUrl } = parseStoredPullRequest(change.meta);
      if (!prNumber) {
        const pr = await forge.getPullRequest(repo, change.defaultBranch, change.branchName);
        if (pr) {
          prNumber = pr.number;
          prUrl = pr.url;
        }
      }
      const listed = prNumber ? await forge.listPullRequestFiles(repo, prNumber) : null;
      const files = listed?.files ?? [];
      const totalAdditions = files.reduce((sum, file) => sum + file.additions, 0);
      const totalDeletions = files.reduce((sum, file) => sum + file.deletions, 0);
      return {
        ...(prNumber ? { pullRequestNumber: prNumber } : {}),
        ...(prUrl ? { pullRequestUrl: prUrl } : {}),
        baseBranch: change.defaultBranch,
        headBranch: change.branchName,
        ...(change.commitSHA ? { headSha: change.commitSHA } : {}),
        totalAdditions,
        totalDeletions,
        truncated: Boolean(listed?.truncated),
        files,
      };
    },
    approveView: async (userID: string, changeID: string): Promise<DeliveryView> =>
      requireView(await api.approve(changeID, userID)),
    retryStepView: async (
      userID: string,
      changeID: string,
      commandID: string,
      step:
        | { kind: "promotion"; promotionID: string }
        | { kind: "bootstrap"; verificationID: string; runtimeAttemptID: string }
        | { kind: "resume-checks" }
        | { kind: "review"; previousReviewID: string },
    ): Promise<DeliveryView> => requireView(await api.retryStep(changeID, userID, commandID, step)),
    reconcile,
  };
  return api;
}
