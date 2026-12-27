import { and, eq, inArray, isNotNull, isNull, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { ticket, verification } from "#db/schema";
import type { BuildBrowserCall, BuildBrowserResult } from "#domain/agent-execution";
import {
  type CandidateReviewResult,
  candidateReviewCallInput,
  candidateReviewToolCatalogue,
} from "#domain/review";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";
import { truncateUtf8 } from "./message-projection";

type ScenarioRow = Record<string, unknown>;
type ReviewScope = {
  id: string;
  ticketID: string;
  criteria: number;
  result: unknown;
  scenarios: ScenarioRow[];
};
type ReviewCall = ReturnType<typeof candidateReviewCallInput.parse>;

const AUTH_CHANGED = "Independent review authority changed";
const REVIEW_TOOLS = candidateReviewToolCatalogue;
const asRows = (v: unknown): ScenarioRow[] => (Array.isArray(v) ? (v as ScenarioRow[]) : []);
const formatText = (text: string): BuildBrowserResult => ({
  content: [
    {
      type: "text",
      text: truncateUtf8(text, 32_000, "\n[Truncated. Read a smaller line range.]"),
    },
  ],
});

function applyScenarioCall(
  rows: ScenarioRow[],
  call: Extract<ReviewCall, { name: "review_scenario" | "review_scenario_result" }>,
  maxCriteria: number,
  now: string,
): ScenarioRow[] {
  if (call.name === "review_scenario") {
    const a = call.arguments;
    if (rows.length >= 64 || a.criterion > maxCriteria)
      throw new CommandError("conflict", "Use an approved criterion and at most 64 cases");
    if (rows.some((r) => r["id"] === a.id))
      throw new CommandError("conflict", "Case ID is already used in this review");
    return [
      ...rows,
      {
        ...a,
        ordinal: rows.length + 1,
        state: "active",
        status: null,
        observed: null,
        startedAt: now,
        endedAt: null,
        mediaStartedMs: null,
        mediaEndedMs: null,
        mediaSessionId: null,
      },
    ];
  }
  const idx = rows.findIndex((r) => r["id"] === call.arguments.id);
  const cur = rows[idx];
  if (!cur || cur["endedAt"] != null || cur["state"] !== "active")
    throw new CommandError("conflict", "Case is not currently active");
  return rows.map((r, i) =>
    i === idx
      ? {
          ...r,
          state: "completed",
          status: call.arguments.status,
          endedAt: now,
          observed: call.arguments.observed,
        }
      : r,
  );
}

export function createCandidateReviewController(database: ReturnType<typeof createDatabase>) {
  function requireActiveReview(turnID: string) {
    const run = activeRuns.get(turnID);
    if (
      run?.kind !== "review" ||
      !run.ticketId ||
      !run.reviewId ||
      !run.attemptId ||
      !run.commitSha ||
      !run.baseSha ||
      activeRuns.byChange(run.ticketId)?.id !== turnID
    )
      throw new CommandError("conflict", AUTH_CHANGED);
    return { ticketId: run.ticketId, reviewId: run.reviewId };
  }

  async function loadScopeIn(
    db: DbExecutor,
    run: ReturnType<typeof requireActiveReview>,
  ): Promise<ReviewScope> {
    const [row] = await db
      .select({
        result: verification.reviewResult,
        scenarios: verification.reviewScenarios,
        criteria: query<number>`jsonb_array_length(${ticket.currentContent}::jsonb->'acceptanceCriteria')`,
      })
      .from(verification)
      .innerJoin(ticket, eq(ticket.id, verification.ticketId))
      .where(
        and(
          eq(verification.reviewId, run.reviewId),
          eq(verification.ticketId, run.ticketId),
          isNotNull(ticket.requirementApprovedAt),
          isNotNull(ticket.currentContent),
          inArray(verification.reviewState, ["pending", "running"]),
        ),
      )
      .limit(1);
    if (!row) throw new CommandError("conflict", AUTH_CHANGED);
    return {
      id: run.reviewId,
      ticketID: run.ticketId,
      criteria: Number(row.criteria),
      result: row.result,
      scenarios: asRows(row.scenarios),
    };
  }

  const authorized = <T>(
    turnID: string,
    use: (tx: DbExecutor, scope: ReviewScope) => Promise<T>,
  ) => {
    const run = requireActiveReview(turnID);
    return database.db.transaction(async (tx) => use(tx, await loadScopeIn(tx, run)));
  };

  async function saveReportIn(tx: DbExecutor, scope: ReviewScope, result: CandidateReviewResult) {
    if (
      result.criteria.length !== scope.criteria ||
      result.criteria.some((i) => i.criterion > scope.criteria)
    )
      throw new CommandError(
        "conflict",
        "Review must cover every approved acceptance criterion exactly once",
      );
    if (scope.result) {
      if (!Bun.deepEquals(scope.result, result))
        throw new CommandError("conflict", "The immutable review report changed");
      return;
    }
    const [saved] = await tx
      .update(verification)
      .set({ reviewResult: result })
      .where(and(eq(verification.reviewId, scope.id), isNull(verification.reviewResult)))
      .returning({ ticketId: verification.ticketId });
    if (saved) await notifyChangeById(tx, saved.ticketId);
  }

  return {
    tools: async (turnID: string) =>
      activeRuns.get(turnID)?.kind === "review" ? REVIEW_TOOLS : [],
    async observeBrowser(turnID: string, _call: BuildBrowserCall, result: BuildBrowserResult) {
      const run = activeRuns.get(turnID);
      if (run?.kind !== "review" || !run.commitSha || result.isError) return;
      const ctx = result.structuredContent;
      if (!ctx || ctx.headCommit !== run.commitSha || ctx.workingTreeModified)
        throw new CommandError(
          "conflict",
          "App observation does not match the clean reviewed commit. This review remains unverified.",
        );
      if (
        typeof ctx.recordingTimeMs !== "number" ||
        !Number.isFinite(ctx.recordingTimeMs) ||
        !ctx.sessionId
      )
        return;
      const offsetMs = Math.max(0, Math.round(ctx.recordingTimeMs));
      await authorized(turnID, async (tx, current) => {
        const idx = current.scenarios.findIndex(
          (r) => r["state"] === "active" && r["mediaStartedMs"] == null,
        );
        if (idx === -1) return;
        await tx
          .update(verification)
          .set({
            reviewScenarios: current.scenarios.map((r, i) =>
              i === idx ? { ...r, mediaStartedMs: offsetMs, mediaSessionId: ctx.sessionId } : r,
            ),
          })
          .where(eq(verification.reviewId, current.id));
      });
    },
    async call(turnID: string, raw: unknown): Promise<BuildBrowserResult> {
      const call = candidateReviewCallInput.parse(raw);
      if (call.name === "review_scenario" || call.name === "review_scenario_result") {
        await authorized(turnID, async (tx, current) => {
          if (current.result)
            throw new CommandError("conflict", "Review report is already recorded");
          await tx
            .update(verification)
            .set({
              reviewScenarios: applyScenarioCall(
                current.scenarios,
                call,
                current.criteria,
                new Date().toISOString(),
              ),
            })
            .where(eq(verification.reviewId, current.id));
          await notifyChangeById(tx, current.ticketID);
        });
        return formatText(
          "Case recorded. Continue with the actual observations; do not replay App actions.",
        );
      }
      await authorized(turnID, (tx, current) => saveReportIn(tx, current, call.arguments));
      return formatText(
        "Review report recorded. End with a brief ordinary summary. Kabiro still requires native settlement, exact checks and human Delivery approval.",
      );
    },
  };
}
