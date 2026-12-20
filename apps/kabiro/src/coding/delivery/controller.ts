import { sql as query } from "drizzle-orm";
import { candidateReviewResultInput } from "#domain/review";
import { forgeRepositoryFromURL } from "#forge/repository";
import { publishWorkspaceCandidate } from "../../agents/agent/api";
import { projectDevelopmentAuthorityIn, requireChangeIn } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import { prNum } from "../change/api";
import type { ChangeCodeDiff, DeliveryView } from "./contracts";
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

type RetryStepInput =
  | { kind: "promotion"; promotionID: string }
  | { kind: "bootstrap"; verificationID: string; runtimeAttemptID: string }
  | { kind: "resume-checks" }
  | { kind: "review"; previousReviewID: string };

export function createDeliveryController(
  database: Database,
  runtime: RuntimeController,
  agent: AgentController,
  retireBranch: (changeID: string) => Promise<void>,
  forgeBinding: { client: ForgeClient; owner: string },
  integration?: DeliveryIntegration,
) {
  const db = database.db;
  const { client: forge, owner: allowedOwner } = forgeBinding;
  const reconcilePromotion = createDeliveryPromotion(database, runtime, forge, retireBranch);
  const running = new Map<string, Promise<boolean>>();
  const dirty = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const diffCache = new Map<string, ChangeCodeDiff>();
  const mergeQueue = createKeyedQueue();
  let [closed, reconcilingAll] = [false, false];
  let closing: Promise<void> | undefined;
  const failedCorrections = (changeID: string) => countFailedCorrections(db, changeID);
  const checks = createDeliveryVerification(database, runtime, forge, agent, failedCorrections);
  const watch = createWorkWatch<string>(
    (changeID) => {
      void reconcileTracked(changeID).catch(() => {});
    },
    { baseRetryMs: 10_000 },
  );

  function hasRetainedVerificationCompute(state: DeliveryState): boolean {
    const v = state.verification;
    if (!v) return false;
    return Boolean(
      v.runnerID || (v.runtimeState && !["stopped", "failed"].includes(v.runtimeState)),
    );
  }

  function needsActiveCheckFollowUp(state: DeliveryState): boolean {
    if (!state.commitSHA) return false;
    if (state.hasActiveTurn) return true;
    const v = state.verification;
    if (!v || v.commitSHA !== state.commitSHA) return true;
    if (v.runnerID || ["pending", "runner-starting", "running"].includes(v.state)) return true;
    return (
      v.state === "succeeded" &&
      (!state.latestReview || ["pending", "running"].includes(state.latestReview.state))
    );
  }

  function needsDeliveryFollowUp(state: DeliveryState | null): boolean {
    if (!state) return false;
    if (hasRetainedVerificationCompute(state) || state.state === "delivering") return true;
    if (state.state === "delivered") {
      const p = state.promotion;
      return Boolean(p && p.state !== "failed" && (!p.completedAt || p.lastError !== null));
    }
    if (
      state.state === "cancelled" ||
      state.state === "failed" ||
      state.trashed ||
      nextDeliveryAction(state).kind === "noop"
    )
      return false;
    return needsActiveCheckFollowUp(state);
  }

  function reconcileTracked(changeID: string): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    watch.clear(changeID);
    const active = running.get(changeID);
    if (active) {
      dirty.add(changeID);
      return active;
    }
    const task = (async (): Promise<boolean> => {
      let progressed = false;
      let followUp: "watch" | "retry" | "none" = "none";
      try {
        do {
          dirty.delete(changeID);
          const outcome = await reconcilePass(changeID);
          if (outcome.progressed) progressed = true;
          followUp = outcome.followUp;
        } while (dirty.delete(changeID) && !closed);
        return progressed;
      } finally {
        running.delete(changeID);
        if (!closed) {
          if (followUp === "watch") {
            watch.reset(changeID);
            watch.schedule(changeID, 5_000);
          } else if (followUp === "retry") {
            watch.retry(changeID);
          } else {
            watch.reset(changeID);
          }
        }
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

  async function syncBaseBranch(
    state: DeliveryState,
    repo: ReturnType<typeof forgeRepositoryFromURL>,
  ) {
    if (!integration || state.state !== "active") return state;
    const base =
      (state.defaultBranch && typeof forge.getBranch === "function"
        ? await forge.getBranch(repo, state.defaultBranch)
        : null) ??
      (typeof forge.getDefaultBranchCached === "function"
        ? await forge.getDefaultBranchCached(repo)
        : await forge.getDefaultBranch(repo));
    if (base.headSha === state.baseSHA) return state;
    if (!(await integration.reconcile(state.id, base.headSha))) return null;
    const updated = await loadDeliveryState(db, state.id);
    return updated?.baseSHA === base.headSha ? updated : null;
  }

  async function runReconcile(initial: DeliveryState): Promise<boolean> {
    let state = initial;
    const action = nextDeliveryAction(state);
    const repo = forgeRepositoryFromURL(state.repositoryURL);
    if (action.kind === "cancel" || action.kind === "noop") {
      if (action.kind === "cancel") await checks.cancel(state.id, repo);
      return action.kind === "cancel";
    }
    await publishWorkspaceCandidate(database, state.id);
    await checks.cancel(state.id, repo, state.commitSHA);
    if (action.kind === "reconcile-delivered") {
      await reconcilePromotion(state, repo);
      return true;
    }
    if (action.kind === "reconcile-merge") {
      return mergeQueue.run(state.projectID, async () => {
        if (closed) return false;
        const fresh = await loadDeliveryState(db, state.id);
        if (!fresh) return false;
        const pull = await ensurePullRequest(db, forge, allowedOwner, fresh);
        await reconcileMerge(database, forge, fresh, pull.repository);
        await reconcilePromotion(fresh, pull.repository);
        return true;
      });
    }
    const synced = await syncBaseBranch(state, repo);
    if (!synced) return true;
    state = synced;
    if (nextDeliveryAction(state).kind !== "verify-and-review") return false;
    const pull = await ensurePullRequest(db, forge, allowedOwner, state);
    await checks.ensure(state, pull.repository, pull.pullRequest);
    if (pull.pullRequest.headSha === state.commitSHA && !pull.pullRequest.merged)
      await ensureCandidateReview(state);
    return true;
  }

  async function reconcilePass(
    changeID: string,
  ): Promise<{ progressed: boolean; followUp: "watch" | "retry" | "none" }> {
    try {
      const initial = await loadDeliveryState(db, changeID);
      if (!initial) return { progressed: false, followUp: "none" };
      const progressed = await runReconcile(initial);
      const after = progressed ? await loadDeliveryState(db, changeID) : initial;
      return { progressed, followUp: needsDeliveryFollowUp(after) ? "watch" : "none" };
    } catch (cause) {
      const message = failureMessage(cause, "Delivery failed");
      await notifyIf(
        db,
        await database.client<{ id: string }[]>`
          UPDATE kabiro.change SET failure=${message}, version=version+1
          WHERE id=${changeID} AND state NOT IN ('cancelled','delivered') AND failure IS DISTINCT FROM ${message} RETURNING id`,
        changeID,
      );
      const after = await loadDeliveryState(db, changeID).catch(() => null);
      return {
        progressed: false,
        followUp: needsDeliveryFollowUp(after) ? "retry" : "none",
      };
    }
  }

  const requireView = (view: DeliveryView | null): DeliveryView => {
    if (!view) throw new CommandError("not-found", "Change not found");
    return view;
  };

  function storeCachedDiff(key: string, value: ChangeCodeDiff) {
    if (diffCache.size >= 64) {
      const oldest = diffCache.keys().next().value;
      if (oldest !== undefined) diffCache.delete(oldest);
    }
    diffCache.set(key, value);
  }

  async function resolvePullRequestMeta(
    repo: ReturnType<typeof forgeRepositoryFromURL>,
    change: DeliveryState,
  ) {
    const prNumber = prNum(change.pullRequestNumber);
    const prUrl = change.pullRequestUrl || undefined;
    if (prNumber) return { prNumber, prUrl };
    const pr = await forge.getPullRequest(repo, change.defaultBranch, change.branchName);
    return pr ? { prNumber: pr.number, prUrl: pr.url } : { prNumber: undefined, prUrl };
  }

  const api = {
    async sweep(): Promise<boolean> {
      if (closed) return false;
      if (reconcilingAll) return true;
      reconcilingAll = true;
      try {
        const changes = await listReconcilableChanges(db);
        if (!changes.length) return false;
        let progressed = false;
        await runBounded(changes, 6, async (c) => {
          if (await reconcileTracked(c.id)) progressed = true;
        });
        return progressed;
      } finally {
        reconcilingAll = false;
      }
    },
    async reconcileAttempt(attemptID: string): Promise<void> {
      if (closed) return;
      const rows = await db.execute<{ id: string }>(query`
        SELECT DISTINCT id FROM (
          SELECT change_id AS id FROM kabiro.verification WHERE runtime_attempt_id=${attemptID}
          UNION ALL
          SELECT id FROM kabiro.change
          WHERE state IN ('delivering','delivered')
            AND staging_promotion IS NOT NULL
            AND (staging_promotion->>'completedAt') IS NULL
            AND (staging_promotion->>'replacementRuntimeAttemptId')=${attemptID}
        ) matched`);
      await runBounded(rows, 4, (r) => reconcileTracked(r.id).then(() => {}));
    },
    async reconcileProject(projectID: string): Promise<void> {
      if (closed) return;
      const rows = await db.execute<{ id: string }>(query`
        SELECT id FROM kabiro.change
        WHERE project_id=${projectID} AND head_sha IS NOT NULL AND state NOT IN ('cancelled','failed','delivered')`);
      await runBounded(rows, 6, (r) => reconcileTracked(r.id).then(() => {}));
    },
    close() {
      closed = true;
      watch.close();
      closing ??= Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
    async approve(changeID: string, userID: string) {
      const change = await loadDeliveryState(db, changeID);
      if (!change) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, change.projectID);
      const commitSHA = change.commitSHA;
      if (!commitSHA)
        throw new CommandError("conflict", "Change has no delivered commit candidate");
      await mergeQueue.run(change.projectID, async () => {
        const repo = forgeRepositoryFromURL(change.repositoryURL);
        const [pr, base] = await Promise.all([
          forge.getPullRequest(repo, change.defaultBranch, change.branchName),
          forge.getDefaultBranch(repo),
        ]);
        if (!pr || pr.headSha !== commitSHA || base.headSha !== change.baseSHA) {
          if (integration) void reconcile(changeID);
          throw new CommandError("conflict", "Current commit is not eligible for delivery");
        }
        try {
          await database.db.transaction(async (tx) => {
            const [busy] = await tx.execute<{ id: string }>(query`
              SELECT id FROM kabiro.change
              WHERE project_id=${change.projectID} AND state='delivering' AND id<>${changeID} LIMIT 1`);
            if (busy)
              throw new CommandError(
                "conflict",
                "Another Change is currently delivering. Wait for its merge to finish before approving.",
              );
            const fresh = await loadDeliveryState(tx, changeID);
            const ver = assertReadyForDelivery(fresh, { commitSHA, baseSHA: change.baseSHA });
            const cur = fresh?.deliveryApproval ?? null;
            const reuse =
              cur?.verificationId === ver.id &&
              cur.candidateReviewId === ver.reviewID &&
              cur.approvedBy === userID
                ? cur
                : null;
            const approvalID = reuse?.id ?? crypto.randomUUID();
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
            const createMerge = !fresh?.mergeState || fresh.mergeState === "failed";
            const nextMergeID = createMerge ? crypto.randomUUID() : null;
            const transitioned = await notifyIf(
              tx,
              await tx.execute<{ id: string }>(query`
                UPDATE kabiro.change
                SET state='delivering', failure=NULL, version=version+1,
                    delivery_approval=COALESCE(${approvalJson}::text::jsonb, delivery_approval),
                    merge_id=CASE WHEN ${createMerge} THEN ${nextMergeID}::uuid ELSE merge_id END,
                    merge_approval_id=CASE WHEN ${createMerge} THEN ${approvalID}::uuid ELSE merge_approval_id END,
                    merge_commit_sha=CASE WHEN ${createMerge} THEN ${ver.commitSHA}::text ELSE merge_commit_sha END,
                    merge_base_sha=CASE WHEN ${createMerge} THEN ${change.baseSHA}::text ELSE merge_base_sha END,
                    merge_pull_request_number=CASE WHEN ${createMerge} THEN ${pr.number}::bigint ELSE merge_pull_request_number END,
                    merge_sha=CASE WHEN ${createMerge} THEN NULL ELSE merge_sha END,
                    merge_state=CASE WHEN ${createMerge} THEN 'pending' ELSE merge_state END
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
          if (cause instanceof IneligibleCommitError) {
            if (integration) void reconcile(changeID);
            throw new CommandError("conflict", "Current commit is not eligible for delivery");
          }
          throw cause;
        }
      });
      void reconcile(changeID);
      return getDeliveryView(database, changeID);
    },
    async cancel(changeID: string) {
      const change = await loadDeliveryState(db, changeID);
      if (change) await checks.cancel(changeID, forgeRepositoryFromURL(change.repositoryURL));
    },
    async retryStep(changeID: string, userID: string, commandID: string, step: RetryStepInput) {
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
      else if (admitted && step.kind === "review") watch.schedule(changeID, 5_000);
      return getDeliveryView(database, changeID);
    },
    async stopForTrash(changeID: string) {
      watch.clear(changeID);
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
      await requireChangeIn(db, userID, changeID);
      return requireView(await getDeliveryView(database, changeID));
    },
    async diff(userID: string, changeID: string): Promise<ChangeCodeDiff> {
      const change = await loadDeliveryState(db, changeID);
      if (!change) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, change.projectID);
      const repo = forgeRepositoryFromURL(change.repositoryURL);
      const { prNumber, prUrl } = await resolvePullRequestMeta(repo, change);
      const cacheKey =
        prNumber && change.commitSHA
          ? `${changeID}:${prNumber}:${change.baseSHA}:${change.commitSHA}`
          : undefined;
      const cached = cacheKey ? diffCache.get(cacheKey) : undefined;
      if (cached) return cached;
      const livePr = prNumber
        ? await forge.getPullRequest(repo, change.defaultBranch, change.branchName)
        : null;
      const listed = prNumber ? await forge.listPullRequestFiles(repo, prNumber) : null;
      const files = listed?.files ?? [];
      const result: ChangeCodeDiff = {
        ...(prNumber ? { pullRequestNumber: prNumber } : {}),
        ...(prUrl ? { pullRequestUrl: prUrl } : {}),
        baseBranch: change.defaultBranch,
        headBranch: change.branchName,
        ...(change.commitSHA ? { headSha: change.commitSHA } : {}),
        totalAdditions: files.reduce((s, f) => s + f.additions, 0),
        totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
        truncated: Boolean(listed?.truncated),
        files,
      };
      if (
        cacheKey &&
        listed &&
        livePr &&
        livePr.headSha === change.commitSHA &&
        livePr.baseSha === change.baseSHA
      )
        storeCachedDiff(cacheKey, result);
      return result;
    },
    approveView: async (userID: string, changeID: string): Promise<DeliveryView> =>
      requireView(await api.approve(changeID, userID)),
    retryStepView: async (
      userID: string,
      changeID: string,
      commandID: string,
      step: RetryStepInput,
    ): Promise<DeliveryView> => requireView(await api.retryStep(changeID, userID, commandID, step)),
    reconcile,
  };
  return api;
}
