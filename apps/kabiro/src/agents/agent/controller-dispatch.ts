import { and, eq, sql as expression, inArray } from "drizzle-orm";
import { notifyChangeById } from "#db/invalidation";
import { ticket, verification } from "#db/schema";
import { candidateReviewPermissions, candidateReviewResultInput } from "#domain/review";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { type RuntimeHub, readWorkspaceGitStatus } from "../../coding/runtime/api";
import type { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import type { createBuildBrowserController } from "./browser-controller";
import { observeAgentRun } from "./controller-monitor";
import {
  type AgentActivity,
  type BuildIntent,
  bounded,
  type Database,
  type RuntimeController,
  readableError,
  requireActiveTicketWorkspace,
  type TicketWorkspaceRow,
} from "./controller-types";
import {
  awaitOpenCodeModel,
  connectOpenCodeBrowser,
  createAttemptOpenCodeClient,
} from "./opencode-adapter";
import type { createSessionArchives } from "./session-archive";
import { waitForBuildSandbox } from "./stop";
import { buildTurnObservation, changeOutcomeScope } from "./turn-observation";

export function createAgentDispatcher(deps: {
  database: Database;
  hub: RuntimeHub;
  runtime: RuntimeController;
  browser: ReturnType<typeof createBuildBrowserController> | undefined;
  usageJournal: ReturnType<typeof createRecordedOpenCodeUsage>;
  archives: ReturnType<typeof createSessionArchives>;
  commitRun(run: ActiveRun, workspaceID: string): Promise<{ committed: boolean; summary?: string }>;
  activity: AgentActivity;
}) {
  const { database, hub, runtime, browser, usageJournal, archives, commitRun, activity } = deps;

  async function prepareReviewApps(
    workspaceID: string,
    current: TicketWorkspaceRow,
    candidate: string,
    signal: AbortSignal,
  ) {
    const apps = current.declaredApps;
    const advertised = hub.appChannels(workspaceID);
    if (apps.length !== advertised.length || apps.some((a) => !advertised.includes(a)))
      throw new CommandError("unavailable", "Review declared Apps are not connected");
    if (!apps.length) return;
    if (!runtime.processAction)
      throw new CommandError("unavailable", "Review App preparation is not configured");
    if (!current.branchName)
      throw new CommandError("conflict", "Review App needs an active branch");
    const checkout = await readWorkspaceGitStatus(hub, workspaceID, current.branchName);
    if (
      checkout.head !== candidate ||
      checkout.branch !== current.branchName ||
      checkout.files.length
    )
      throw new CommandError("conflict", "Review App needs the clean submitted candidate");
    const actionSignal = AbortSignal.any([signal, AbortSignal.timeout(nativeLifecycleWindowMS)]);
    await Promise.all(
      apps.map((app) =>
        runtime.processAction?.(workspaceID, app, "restart", {
          waitForReady: true,
          signal: actionSignal,
        }),
      ),
    );
  }

  async function settleReviewSuccess(run: ActiveRun, signal: AbortSignal) {
    await browser?.finishTurnRecording(run.id, signal);
    const reviewID = run.reviewId;
    if (!reviewID) return "Review completed.";
    const [row] = await database.db
      .select({ result: verification.reviewResult })
      .from(verification)
      .where(eq(verification.reviewId, reviewID))
      .limit(1);
    const parsed = candidateReviewResultInput.safeParse(row?.result);
    const result = parsed.success ? parsed.data : null;
    const nextState = result?.verdict ?? "incomplete";
    const nextDeliveryState =
      nextState === "passed" ||
      (nextState === "incomplete" && !result?.findings.some((f) => f.severity === "blocking"))
        ? "ready"
        : "verifying";
    await database.db.transaction(async (tx) => {
      await tx
        .update(verification)
        .set({ reviewState: nextState, updatedAt: expression`now()` })
        .where(
          and(
            eq(verification.reviewId, reviewID),
            inArray(verification.reviewState, ["pending", "running"]),
          ),
        );
      if (run.changeId) {
        await tx
          .update(ticket)
          .set({
            deliveryState: nextDeliveryState,
            deliveryError: null,
            updatedAt: expression`now()`,
          })
          .where(eq(ticket.id, run.changeId));
        await notifyChangeById(tx, run.changeId);
      }
    });
    return bounded(
      result?.summary ??
        "Independent review ended without an accepted report. This candidate remains unverified.",
      2_000,
    );
  }

  async function failRun(run: ActiveRun, ticketID: string, isReview: boolean, cause: unknown) {
    if (activity.isClosed() || activeRuns.get(run.id) !== run) return;
    const summary = bounded(readableError(cause), 2_000);
    await database.db.transaction(async (tx) => {
      await tx
        .update(ticket)
        .set({ deliveryState: "failed", deliveryError: summary, updatedAt: expression`now()` })
        .where(eq(ticket.id, ticketID));
      if (isReview && run.reviewId)
        await tx
          .update(verification)
          .set({ reviewState: "incomplete", updatedAt: expression`now()` })
          .where(
            and(
              eq(verification.reviewId, run.reviewId),
              inArray(verification.reviewState, ["pending", "running"]),
            ),
          );
      await notifyChangeById(tx, ticketID);
    });
    activeRuns.finish(run.id, {
      scope: changeOutcomeScope(ticketID),
      observation: buildTurnObservation(run, "failed", summary),
    });
  }

  const buildPermissions = (run: ActiveRun, isReview: boolean) => [
    ...(isReview
      ? candidateReviewPermissions
      : [
          { action: "*", resource: "*", effect: "allow" as const },
          { action: "skill", resource: "*", effect: "deny" as const },
          ...run.skillRevisionIds.map((id) => ({
            action: "skill",
            resource: `kabiro-${id}`,
            effect: "allow" as const,
          })),
        ]),
    { action: "question", resource: "*", effect: "deny" as const },
  ];

  async function dispatchPrompt(
    run: ActiveRun,
    intent: BuildIntent,
    workspaceID: string,
    current: TicketWorkspaceRow,
    signal: AbortSignal,
  ) {
    const client = createAttemptOpenCodeClient(hub, workspaceID);
    const [{ location }] = await Promise.all([
      awaitOpenCodeModel(
        client,
        run.modelId,
        signal,
        () => !activity.isClosed() && !signal.aborted && activeRuns.get(run.id) === run,
      ),
      !intent.isReview && intent.skillManifest.files.length
        ? hub.parentOperation(workspaceID, {
            operationId: `${workspaceID}-skills-${intent.skillManifest.digest}`,
            action: "skills-install",
            data: JSON.stringify(intent.skillManifest),
          })
        : Promise.resolve(),
    ]);
    if (intent.isReview && run.commitSha) {
      await prepareReviewApps(workspaceID, current, run.commitSha, signal);
      if (run.reviewId)
        await database.db
          .update(verification)
          .set({ reviewState: "running", updatedAt: expression`now()` })
          .where(
            and(eq(verification.reviewId, run.reviewId), eq(verification.reviewState, "pending")),
          );
    }
    if (intent.bootstrap)
      await client.session.create({
        id: intent.sessionID,
        title: intent.title,
        location,
        model: { providerID: "kabiro", id: run.modelId },
        permissions: buildPermissions(run, intent.isReview),
      });
    await Promise.all([
      ...(intent.isReview
        ? [
            client.session.instructions.entry.put({
              sessionID: intent.sessionID,
              key: "kabiro-review-policy",
              value: intent.text,
            }),
          ]
        : []),
      (async () => {
        const grant = await browser?.prepare(run.id);
        if (grant) await connectOpenCodeBrowser(client, grant.runtimeEndpoint, grant.runtimeBearer);
      })(),
      ...(intent.bootstrap
        ? [client.session.switchAgent({ sessionID: intent.sessionID, agent: "build" })]
        : []),
      usageJournal
        .preparePersonal({
          operationID: `turn:${run.id}`,
          projectID: run.projectId,
          userID: run.userId,
          purpose: "coding",
          modelID: run.modelId,
          ...(run.modelConnection && { modelConnection: run.modelConnection }),
        })
        .catch(() => {}),
    ]);
    const metadata = intent.bootstrap
      ? { kabiroBootstrap: true }
      : intent.userText
        ? { kabiroUserText: intent.userText }
        : undefined;
    const admitted = await client.session.prompt({
      sessionID: intent.sessionID,
      id: intent.promptID,
      text: intent.text,
      ...(intent.skills.length && { skills: intent.skills }),
      ...(metadata && { metadata }),
      delivery: "queue",
      resume: true,
    });
    if (!admitted?.id) throw new Error("OpenCode returned an invalid durable admission");
    return client;
  }

  return {
    async execute(run: ActiveRun, intent: BuildIntent): Promise<void> {
      const ticketID = run.changeId as string;
      const signal = AbortSignal.any([activity.signal, run.abort.signal]);
      try {
        let current = await requireActiveTicketWorkspace(database, ticketID);
        if (!current.workspaceID || current.workspaceState !== "ready") {
          await runtime.startPersisted(ticketID, run.userId);
          current = await requireActiveTicketWorkspace(database, ticketID);
        }
        signal.throwIfAborted();
        if (!current.workspaceID) throw new Error("Ticket Sandbox was not created");
        const workspaceID = current.workspaceID;
        await waitForBuildSandbox(
          workspaceID,
          async () => {
            const c = await requireActiveTicketWorkspace(database, ticketID);
            return {
              active: activeRuns.get(run.id) !== undefined,
              runtimeAttemptID: c.workspaceID,
              runtimeState: c.workspaceState,
            };
          },
          () => activity.isClosed() || signal.aborted,
          { hub, signal },
        );
        run.attemptId = workspaceID;
        await database.db
          .update(ticket)
          .set({
            opencodeSessionId: intent.sessionID,
            deliveryState: intent.isReview ? "reviewing" : "building",
            deliveryError: null,
            updatedAt: expression`now()`,
          })
          .where(eq(ticket.id, ticketID));
        await notifyChangeById(database.db, ticketID);
        activity.notifyActivity(ticketID);

        const client = await dispatchPrompt(run, intent, workspaceID, current, signal);
        activity.notifyActivity(ticketID);

        const result = await observeAgentRun(
          { database, hub, usageJournal, activity },
          { run, intent, client, workspaceID, signal },
        );
        if (result.state === "stopped" || activity.isClosed() || activeRuns.get(run.id) !== run)
          return;
        await usageJournal.settle(run.id).catch(() => {});
        if (result.state === "failed")
          return void (await failRun(run, ticketID, intent.isReview, result.error));
        const summary = intent.isReview
          ? await settleReviewSuccess(run, signal)
          : ((await commitRun(run, workspaceID)).summary ??
            "OpenCode ended this Build turn. Source submission and independent Verification are separate steps; Delivery still requires approval.");
        activeRuns.finish(run.id, {
          scope: changeOutcomeScope(ticketID),
          observation: buildTurnObservation(run, "completed", summary),
        });
        activity.run(
          archives.snapshotTurn({
            changeID: ticketID,
            turnID: run.id,
            runtimeAttemptID: workspaceID,
            sessionID: intent.sessionID,
            promptInputs: new Map([[intent.promptID, intent.bootstrap ? null : intent.userText]]),
          }),
        );
      } catch (cause) {
        if (!signal.aborted && activeRuns.get(run.id) === run) {
          await usageJournal.settle(run.id).catch(() => {});
          await failRun(run, ticketID, intent.isReview, cause);
        }
      } finally {
        await browser?.closeTurn(run.id);
        activeRuns.finish(run.id);
        activity.notifyActivity(ticketID);
      }
    },
  };
}
