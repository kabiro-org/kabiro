import { sql as query } from "drizzle-orm";
import { candidateReviewResultInput } from "#domain/review";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import { prNum } from "../change/api";
import type { ChangeCodeDiff, DeliveryView } from "./contracts";
import { deliverApprovedTicket, ensurePullRequest } from "./promotion";
import { type RetryDeliveryStep, retryDeliveryStep } from "./retry";
import {
  type AgentController,
  assertReadyForDelivery,
  buildDeliveryView,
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
  retireBranch: (ticketID: string) => Promise<void>,
  forgeBinding: { client: ForgeClient; owner: string },
  integration?: DeliveryIntegration,
) {
  const db = database.db;
  const { client: forge, owner: allowedOwner } = forgeBinding;
  const running = new Map<string, Promise<boolean>>();
  const dirty = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const promptedReviewRepairs = new Set<string>();
  const mergeQueue = createKeyedQueue();
  let [closed, reconcilingAll] = [false, false];
  let closing: Promise<void> | undefined;
  const failedCorrections = (ticketID: string) => countFailedCorrections(db, ticketID);
  const checks = createDeliveryVerification(database, runtime, forge, agent, failedCorrections);
  const watch = createWorkWatch<string>(
    (ticketID) => {
      void reconcileTracked(ticketID).catch(() => {});
    },
    { baseRetryMs: 10_000 },
  );

  function needsDeliveryFollowUp(state: DeliveryState | null): boolean {
    if (!state) return false;
    const v = state.verification;
    if (
      v?.runnerID ||
      (v?.actorState && !["stopped", "failed"].includes(v.actorState)) ||
      state.deliveryState === "delivering"
    )
      return true;
    if (
      state.deliveryState === "delivered" ||
      state.deliveryState === "failed" ||
      state.deliveryState === null ||
      state.ticketState === "cancelled" ||
      state.trashed ||
      nextDeliveryAction(state).kind === "noop"
    )
      return false;
    if (!state.commitSHA) return false;
    if (
      state.hasActiveTurn ||
      !v ||
      v.commitSHA !== state.commitSHA ||
      v.runnerID ||
      ["pending", "runner-starting", "running"].includes(v.state)
    )
      return true;
    return (
      v.state === "succeeded" &&
      (!state.latestReview || ["pending", "running"].includes(state.latestReview.state))
    );
  }

  function reconcileTracked(ticketID: string): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    watch.clear(ticketID);
    const active = running.get(ticketID);
    if (active) {
      dirty.add(ticketID);
      return active;
    }
    const task = (async (): Promise<boolean> => {
      let progressed = false;
      let followUp: "watch" | "retry" | "none" = "none";
      try {
        do {
          dirty.delete(ticketID);
          const outcome = await reconcilePass(ticketID);
          if (outcome.progressed) progressed = true;
          followUp = outcome.followUp;
        } while (dirty.delete(ticketID) && !closed);
        return progressed;
      } finally {
        running.delete(ticketID);
        if (!closed) {
          if (followUp === "watch") {
            watch.reset(ticketID);
            watch.schedule(ticketID, 5_000);
          } else if (followUp === "retry") watch.retry(ticketID);
          else watch.reset(ticketID);
        }
      }
    })();
    running.set(ticketID, task);
    pending.add(task);
    void task.finally(() => void pending.delete(task)).catch(() => {});
    return task;
  }

  const reconcile = (ticketID: string): Promise<void> => reconcileTracked(ticketID).then(() => {});

  async function ensureCandidateReview(state: DeliveryState) {
    const v = state.verification;
    if (v?.state !== "succeeded" || !(await checks.cleanupConfirmed(v.id))) return;
    if (!state.latestReview) {
      await notifyIf(
        db,
        await db.execute<{ id: string }>(query`
          UPDATE kabiro.verification
          SET review_id=${crypto.randomUUID()}::uuid, review_state='pending', updated_at=now()
          WHERE id=${v.id}::uuid AND review_id IS NULL RETURNING id`),
        state.id,
      );
      await db.execute(query`
        UPDATE kabiro.ticket SET delivery_state='reviewing', updated_at=now()
        WHERE id=${state.id} AND delivery_state IN ('building','verifying')`);
    }
    const [review] = await db.execute<{
      id: string;
      state: string;
      result: unknown;
    }>(query`
      SELECT review_id AS id, review_state AS state, review_result AS result
      FROM kabiro.verification
      WHERE id=${v.id} AND commit_sha=${state.commitSHA} AND review_id IS NOT NULL
      LIMIT 1`);
    if (!review || hasActiveAgentTurn(state.id)) return;
    if (review.state === "pending") {
      if (!agent.review) throw new Error("Independent candidate review is not configured");
      await agent.review(state.id, review.id, state.userID);
      return;
    }
    if (review.state === "passed") {
      await notifyIf(
        db,
        await db.execute<{ id: string }>(query`
          UPDATE kabiro.ticket SET delivery_state='ready', updated_at=now()
          WHERE id=${state.id} AND delivery_state IN ('verifying','reviewing') RETURNING id`),
        state.id,
      );
      return;
    }
    if (review.state !== "changes-requested" || promptedReviewRepairs.has(review.id)) return;
    if ((await failedCorrections(state.id)) >= 3)
      throw new Error(
        "Automatic correction paused after three failed candidates. Review the findings and resume Build manually.",
      );
    const findings = candidateReviewResultInput
      .parse(review.result)
      .findings.filter((f) => f.severity === "blocking");
    promptedReviewRepairs.add(review.id);
    await agent.prompt(
      state.id,
      [
        `Independent review of commit ${state.commitSHA} found these reproducible defects within the approved scope:`,
        ...findings.map(
          (f, i) =>
            `${i + 1}. ${f.title}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}\n${f.explanation}\nReproduction: ${f.reproduction}`,
        ),
        "Add or extend regression coverage for each fixed defect where the existing test toolchain supports it. Do not replace failing checks with skipped or weaker tests.",
        "Fix these defects in the retained checkout, preserve unrelated human edits and run the relevant checks. Do not weaken tests, expand scope for cosmetic preferences, commit or push. Kabiro will submit the corrected candidate for new exact Verification and independent review.",
      ].join("\n\n"),
      state.userID,
      review.id,
      true,
    );
    await notifyIf(
      db,
      await db.execute<{ id: string }>(query`
        UPDATE kabiro.ticket SET delivery_state='building', updated_at=now()
        WHERE id=${state.id} AND delivery_state IN ('verifying','reviewing','ready') RETURNING id`),
      state.id,
    );
  }

  async function syncBaseBranch(
    state: DeliveryState,
    repo: ReturnType<typeof forgeRepositoryFromURL>,
  ) {
    if (!integration || !state.baseSHA) return state;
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
    await checks.cancel(state.id, repo, state.commitSHA);
    const synced = await syncBaseBranch(state, repo);
    if (!synced) return true;
    state = synced;
    if (nextDeliveryAction(state).kind !== "verify-and-review") return false;
    const pull = await ensurePullRequest(db, forge, allowedOwner, state);
    await checks.ensure(state, pull.repository, pull.pullRequest);
    const afterChecks = await loadDeliveryState(db, state.id);
    if (
      afterChecks &&
      pull.pullRequest.headSha === afterChecks.commitSHA &&
      !pull.pullRequest.merged
    )
      await ensureCandidateReview(afterChecks);
    return true;
  }

  async function reconcilePass(
    ticketID: string,
  ): Promise<{ progressed: boolean; followUp: "watch" | "retry" | "none" }> {
    try {
      const initial = await loadDeliveryState(db, ticketID);
      if (!initial) return { progressed: false, followUp: "none" };
      const progressed = await runReconcile(initial);
      const after = progressed ? await loadDeliveryState(db, ticketID) : initial;
      return { progressed, followUp: needsDeliveryFollowUp(after) ? "watch" : "none" };
    } catch (cause) {
      const message = failureMessage(cause, "Delivery failed");
      await notifyIf(
        db,
        await db.execute<{ id: string }>(query`
          UPDATE kabiro.ticket
          SET delivery_error=${message}, version=version+1, updated_at=now()
          WHERE id=${ticketID} AND delivery_state IS NOT NULL AND delivery_state <> 'delivered'
            AND delivery_error IS DISTINCT FROM ${message}
          RETURNING id`),
        ticketID,
      );
      const after = await loadDeliveryState(db, ticketID).catch(() => null);
      return { progressed: false, followUp: needsDeliveryFollowUp(after) ? "retry" : "none" };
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
        const tickets = await listReconcilableChanges(db);
        if (!tickets.length) return false;
        let progressed = false;
        await runBounded(tickets, 6, async (t) => {
          if (await reconcileTracked(t.id)) progressed = true;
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
          SELECT ticket_id AS id FROM kabiro.workspace WHERE id=${attemptID}::uuid AND ticket_id IS NOT NULL
          UNION ALL
          SELECT ticket_id AS id FROM kabiro.verification WHERE id=${attemptID}::uuid OR actor_name=${attemptID}
        ) matched`);
      await runBounded(rows, 4, (r) => reconcileTracked(r.id).then(() => {}));
    },
    async reconcileProject(projectID: string): Promise<void> {
      if (closed) return;
      const rows = await db.execute<{ id: string }>(query`
        SELECT id FROM kabiro.ticket
        WHERE project_id=${projectID} AND branch_name IS NOT NULL AND head_sha IS NOT NULL
          AND trashed_at IS NULL AND delivery_state IN ('building','verifying','reviewing','ready')`);
      await runBounded(rows, 6, (r) => reconcileTracked(r.id).then(() => {}));
    },
    close() {
      closed = true;
      watch.close();
      closing ??= Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
    async approve(ticketID: string, userID: string) {
      const state = await loadDeliveryState(db, ticketID);
      if (!state) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, state.projectID);
      const commitSHA = state.commitSHA;
      if (!commitSHA || !state.baseSHA || !state.branchName)
        throw new CommandError("conflict", "Change has no delivered commit candidate");
      await mergeQueue.run(state.projectID, async () => {
        const repo = forgeRepositoryFromURL(state.repositoryURL);
        const [pr, base] = await Promise.all([
          forge.getPullRequest(repo, state.defaultBranch, state.branchName ?? ""),
          forge.getDefaultBranch(repo),
        ]);
        if (!pr || pr.headSha !== commitSHA || base.headSha !== state.baseSHA) {
          if (integration) void reconcile(ticketID);
          throw new CommandError("conflict", "Current commit is not eligible for delivery");
        }
        const fresh = await loadDeliveryState(db, ticketID);
        try {
          assertReadyForDelivery(fresh, { commitSHA, baseSHA: state.baseSHA });
        } catch (cause) {
          if (cause instanceof IneligibleCommitError) {
            if (integration) void reconcile(ticketID);
            throw new CommandError("conflict", "Current commit is not eligible for delivery");
          }
          throw cause;
        }
        if (!fresh) throw new CommandError("not-found", "Change not found");
        await deliverApprovedTicket(
          { database, runtime, forge, allowedOwner, retireBranch },
          fresh,
          userID,
        );
      });
      return getDeliveryView(database, ticketID);
    },
    async cancel(ticketID: string) {
      const state = await loadDeliveryState(db, ticketID);
      if (state) await checks.cancel(ticketID, forgeRepositoryFromURL(state.repositoryURL));
    },
    async retryStep(ticketID: string, userID: string, commandID: string, step: RetryStepInput) {
      const resolved: RetryDeliveryStep =
        step.kind === "promotion"
          ? { ...step, runtime }
          : step.kind === "review"
            ? { ...step, agent }
            : step;
      const admitted = await retryDeliveryStep(database, ticketID, userID, commandID, resolved);
      if (
        step.kind === "resume-checks" ||
        (admitted && step.kind !== "review" && step.kind !== "promotion")
      )
        await reconcile(ticketID);
      else if (admitted && step.kind === "review") watch.schedule(ticketID, 5_000);
      return getDeliveryView(database, ticketID);
    },
    async stopForTrash(ticketID: string) {
      watch.clear(ticketID);
      const state = await loadDeliveryState(db, ticketID);
      if (!state) return;
      const repo = forgeRepositoryFromURL(state.repositoryURL);
      await checks.cancel(ticketID, repo);
      dirty.delete(ticketID);
      while (running.has(ticketID)) {
        const active = running.get(ticketID);
        dirty.delete(ticketID);
        if (!active) break;
        await active.catch(() => {});
      }
      await checks.cancel(ticketID, repo);
      await checks.revokeRetainedRunners(ticketID, repo);
    },
    get: (ticketID: string) => getDeliveryView(database, ticketID),
    async view(userID: string, ticketID: string): Promise<DeliveryView> {
      const state = await loadDeliveryState(db, ticketID);
      if (!state) throw new CommandError("not-found", "Change not found");
      await projectAccessIn(db, userID, state.projectID);
      return buildDeliveryView(state);
    },
    async diff(userID: string, ticketID: string): Promise<ChangeCodeDiff> {
      const state = await loadDeliveryState(db, ticketID);
      if (!state?.branchName) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, state.projectID);
      const repo = forgeRepositoryFromURL(state.repositoryURL);
      const existingPr = prNum(state.prNumber);
      const pr = existingPr
        ? { number: existingPr, url: state.prUrl || undefined }
        : await forge.getPullRequest(repo, state.defaultBranch, state.branchName);
      const listed = pr?.number ? await forge.listPullRequestFiles(repo, pr.number) : null;
      const files = listed?.files ?? [];
      return {
        ...(pr?.number ? { pullRequestNumber: pr.number } : {}),
        ...(pr?.url ? { pullRequestUrl: pr.url } : {}),
        baseBranch: state.defaultBranch,
        headBranch: state.branchName,
        ...(state.commitSHA ? { headSha: state.commitSHA } : {}),
        totalAdditions: files.reduce((s, f) => s + f.additions, 0),
        totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
        truncated: Boolean(listed?.truncated),
        files,
      };
    },
    approveView: async (userID: string, ticketID: string): Promise<DeliveryView> =>
      requireView(await api.approve(ticketID, userID)),
    retryStepView: async (
      userID: string,
      ticketID: string,
      commandID: string,
      step: RetryStepInput,
    ): Promise<DeliveryView> => requireView(await api.retryStep(ticketID, userID, commandID, step)),
    reconcile,
  };
  return api;
}
