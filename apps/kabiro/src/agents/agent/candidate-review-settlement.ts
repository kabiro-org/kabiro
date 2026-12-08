import { and, eq, isNull, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { candidateReview } from "#db/schema";
import {
  type CandidateReviewResult,
  candidateReviewResultInput,
  checkedReviewResult,
  type FindingCheckResult,
  reviewNeedsBrowser,
} from "#domain/conversation/candidate-review";
import { CommandError } from "../../shared/command-error";
import {
  actualAppObservation,
  type FindingCheckReviewPhase,
  hasCaseObservation,
  type Inventory,
  isCandidateSourceObservation,
  type ReviewCall,
  type ReviewScenarioRow,
  type ReviewScope,
} from "./candidate-review-types";

async function loadMutableReviewScenariosIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
): Promise<Array<Record<string, unknown>>> {
  const [review] = await db
    .select({
      state: candidateReview.state,
      result: candidateReview.result,
      scenarios: candidateReview.scenarios,
    })
    .from(candidateReview)
    .where(eq(candidateReview.id, reviewID))
    .for("update");
  if (!review || review.result !== null || !["pending", "running"].includes(review.state)) {
    throw new CommandError(
      "conflict",
      "Review scenario intent and completed outcome are immutable",
    );
  }
  return Array.isArray(review.scenarios) ? review.scenarios : [];
}

async function loadScenariosArrayIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
): Promise<Array<Record<string, unknown>>> {
  const [review] = await db
    .select({ scenarios: candidateReview.scenarios })
    .from(candidateReview)
    .where(eq(candidateReview.id, reviewID));
  return Array.isArray(review?.scenarios) ? review.scenarios : [];
}

export async function readActiveReviewScenarioIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
) {
  const active = (await loadScenariosArrayIn(db, reviewID)).find((item) => item["endedAt"] == null);
  return active ? { id: String(active["id"]) } : undefined;
}

async function readReviewScenariosIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
): Promise<ReviewScenarioRow[]> {
  return (await loadScenariosArrayIn(db, reviewID)).map((item) => ({
    id: String(item["id"]),
    criterion: Number(item["criterion"]),
    category: item["category"] as ReviewScenarioRow["category"],
    status: (item["status"] ?? null) as ReviewScenarioRow["status"],
    observationKind: (item["observationKind"] ?? null) as ReviewScenarioRow["observationKind"],
  }));
}

export async function startReviewScenarioIn(
  sql: DatabaseTransaction,
  current: ReviewScope,
  args: Extract<ReviewCall, { name: "review_scenario" }>["arguments"],
) {
  const db = drizzleTransaction(sql);
  const scenarios = await loadMutableReviewScenariosIn(db, current.id);
  if (
    scenarios.some((item) => item["endedAt"] == null) ||
    scenarios.length >= 64 ||
    args.criterion > current.criteria
  ) {
    throw new CommandError(
      "conflict",
      "Finish the current case; use an approved criterion and at most 64 cases",
    );
  }
  if (scenarios.some((item) => item["id"] === args.id)) {
    throw new CommandError("conflict", "Case ID is already used in this review");
  }
  const [ts] = await sql<{ started: string }[]>`SELECT clock_timestamp()::text AS started`;
  const entry: Record<string, unknown> = {
    reviewId: current.id,
    ...args,
    state: "active",
    startedAt: ts?.started ?? new Date().toISOString(),
    endedAt: null,
    observed: null,
    mediaStartedMs: null,
    mediaSessionId: null,
    status: null,
  };
  await db
    .update(candidateReview)
    .set({ scenarios: [...scenarios, entry] })
    .where(eq(candidateReview.id, current.id));
}

function extractScenarioMediaWindow(
  evidence: ReviewScope["evidence"],
  scenarioID: string,
  kind: "app" | "source",
) {
  const positions = evidence.flatMap((item) => {
    const context = item["context"];
    if (
      kind !== "app" ||
      item["scenarioId"] !== scenarioID ||
      !actualAppObservation(item) ||
      !context ||
      typeof context !== "object"
    ) {
      return [];
    }
    const value = context as Record<string, unknown>;
    return typeof value["recordingTimeMs"] === "number" &&
      Number.isSafeInteger(value["recordingTimeMs"]) &&
      value["recordingTimeMs"] >= 0 &&
      typeof value["sessionId"] === "string"
      ? [{ time: value["recordingTimeMs"], session: value["sessionId"] }]
      : [];
  });
  const mediaSession = positions.at(-1)?.session;
  const times = positions.filter((item) => item.session === mediaSession).map((item) => item.time);
  return {
    mediaStartedMs: times.length ? Math.min(...times) : null,
    mediaSessionId: mediaSession ?? null,
  };
}

export async function completeReviewScenarioIn(
  sql: DatabaseTransaction,
  current: ReviewScope,
  args: Extract<ReviewCall, { name: "review_scenario_result" }>["arguments"],
) {
  const db = drizzleTransaction(sql);
  const scenarios = await loadMutableReviewScenariosIn(db, current.id);
  const index = scenarios.findIndex((item) => item["id"] === args.id);
  const scenario = index === -1 ? undefined : scenarios[index];
  if (!scenario || scenario["endedAt"] != null || scenario["state"] !== "active") {
    throw new CommandError("conflict", "Case is not currently active");
  }
  const kind = (scenario["observationKind"] as "app" | "source" | undefined) ?? "app";
  if (args.status !== "unverified" && !hasCaseObservation(current.evidence, args.id, kind)) {
    throw new CommandError(
      "conflict",
      kind === "app"
        ? `App case ${args.id} needs its own actual App observation before its result. Keep this case active and inspect the App; do not replay an unconfirmed mutation.`
        : `Source case ${args.id} needs its own immutable candidate source read or diff before its result.`,
    );
  }
  const { mediaStartedMs, mediaSessionId } = extractScenarioMediaWindow(
    current.evidence,
    args.id,
    kind,
  );
  const [ts] = await sql<{ ended: string }[]>`SELECT clock_timestamp()::text AS ended`;
  const endedAt = ts?.ended ?? new Date().toISOString();
  await db
    .update(candidateReview)
    .set({
      scenarios: scenarios.map((item, position) =>
        position === index
          ? {
              ...item,
              state: "completed",
              status: args.status,
              endedAt,
              observed: args.observed,
              mediaStartedMs,
              mediaSessionId,
            }
          : item,
      ),
    })
    .where(eq(candidateReview.id, current.id));
}

function validateFindingCheckEvidence(current: ReviewScope, check: FindingCheckResult) {
  for (const item of [...check.checks, ...check.criteria]) {
    if (item.status === "unresolved" || item.status === "unverified") continue;
    const observations = item.evidenceIds.map((id) =>
      current.evidence.find((observation) => observation["id"] === id),
    );
    const invalid = observations.findIndex(
      (observation) =>
        !observation ||
        !(
          observation["kind"] === "browser" ||
          (observation["kind"] === "execution" && observation["commit"] === current.commitSHA) ||
          isCandidateSourceObservation(observation)
        ),
    );
    if (!observations.length || invalid !== -1) {
      const observation = observations[invalid];
      const reason = !observation
        ? "was not recorded in this review"
        : observation["kind"] === "inventory"
          ? "is inventory from review_files"
          : "is not current-candidate evidence";
      const detail = observations.length
        ? `${JSON.stringify(item.evidenceIds[invalid])} ${reason}.`
        : "No evidence IDs were supplied.";
      throw new CommandError(
        "conflict",
        `Finding decisions need your own exact-candidate observations. ${detail} Cite your own candidate review_read, review_search or review_diff, permitted App observations, or exact-candidate review_execution evidence. Remove or replace ineligible references; already observed App actions need not be repeated.`,
      );
    }
  }
}

async function assertImmutableJsonb(
  db: ReturnType<typeof drizzleTransaction>,
  id: string,
  column: typeof candidateReview.result | typeof candidateReview.findingChecks,
  value: unknown,
  message: string,
) {
  const [same] = await db
    .select({ id: candidateReview.id })
    .from(candidateReview)
    .where(and(eq(candidateReview.id, id), query`${column}=${JSON.stringify(value)}::jsonb`));
  if (!same) throw new CommandError("conflict", message);
}

const isAdverseCategory = (category: string) => category === "error" || category === "boundary";

function hasRequiredCoverage(
  items: readonly {
    criterion: number;
    category: string;
    observationKind?: string | null | undefined;
  }[],
  criteria: readonly { criterion: number }[],
  uiRequired: boolean,
) {
  const coversAllCriteria = criteria.every((c) => items.some((i) => i.criterion === c.criterion));
  const hasNormal = items.some((i) => i.category === "normal");
  const hasAdverse = items.some((i) => isAdverseCategory(i.category));
  const hasAppNormal =
    !uiRequired ||
    items.some((i) => (i.observationKind ?? "app") === "app" && i.category === "normal");
  const hasAppAdverse =
    !uiRequired ||
    items.some((i) => (i.observationKind ?? "app") === "app" && isAdverseCategory(i.category));
  return { coversAllCriteria, hasNormal, hasAdverse, hasAppNormal, hasAppAdverse };
}

export async function settleFindingCheckIn(
  sql: DatabaseTransaction,
  current: ReviewScope,
  phase: FindingCheckReviewPhase,
  check: FindingCheckResult,
): Promise<string> {
  const db = drizzleTransaction(sql);
  if (current.result) {
    await assertImmutableJsonb(
      db,
      current.id,
      candidateReview.findingChecks,
      check,
      "The immutable finding check changed",
    );
    return "Finding check already recorded. Finish normally.";
  }
  const proposal = candidateReviewResultInput.parse(current.proposal);
  validateFindingCheckEvidence(current, check);
  let result = checkedReviewResult(proposal, check);
  if (result.verdict === "passed") {
    const [original] = await db
      .select({
        evidence: query<ReviewScope["evidence"]>`${candidateReview.evidence}`,
        uiRequired: candidateReview.uiRequired,
      })
      .from(candidateReview)
      .where(eq(candidateReview.id, phase.findingSourceID));
    const cases = await readReviewScenariosIn(db, phase.findingSourceID);
    const rechecked = (criterion: number, kind: "app" | "source") =>
      check.criteria.some(
        (item) =>
          item.criterion === criterion &&
          item.status === "passed" &&
          item.evidenceIds.some((id) =>
            current.evidence.some(
              (observation) =>
                observation["id"] === id &&
                (kind === "app"
                  ? actualAppObservation(observation)
                  : observation["kind"] === "source" || observation["kind"] === "browser"),
            ),
          ),
      );
    const accepted = cases.filter((item) => {
      const kind = item.observationKind ?? "app";
      return (
        hasCaseObservation(original?.evidence ?? [], item.id, kind) &&
        (item.status === "passed" || rechecked(item.criterion, kind))
      );
    });
    const cov = hasRequiredCoverage(accepted, result.criteria, Boolean(original?.uiRequired));
    if (
      accepted.length !== cases.length ||
      !cov.coversAllCriteria ||
      !cov.hasNormal ||
      !cov.hasAdverse ||
      !cov.hasAppNormal ||
      !cov.hasAppAdverse
    ) {
      result = {
        ...result,
        verdict: "incomplete",
        summary: `${check.summary}\nRequired candidate coverage remains incomplete.`.slice(
          0,
          2_000,
        ),
      };
    }
  }
  await db
    .update(candidateReview)
    .set({
      findingChecks: check,
      result,
      uiRequired: query`(${db
        .select({ uiRequired: candidateReview.uiRequired })
        .from(candidateReview)
        .where(eq(candidateReview.id, phase.findingSourceID))})`,
    })
    .where(and(eq(candidateReview.id, current.id), isNull(candidateReview.result)));
  return "Finding check recorded. Finish normally; only confirmed blockers can request correction.";
}

export function computeReviewUiRequired(
  scope: ReviewScope,
  before: Inventory,
  candidate: Inventory,
): boolean {
  const oldFiles = new Map(before.map((file) => [file.path, file.sha]));
  const newFiles = new Map(candidate.map((file) => [file.path, file.sha]));
  return (
    scope.focusNeedsApp ||
    reviewNeedsBrowser(
      [...new Set([...oldFiles.keys(), ...newFiles.keys()])].filter(
        (path) => oldFiles.get(path) !== newFiles.get(path),
      ),
    )
  );
}

async function validatePassedPrimaryReviewIn(
  db: ReturnType<typeof drizzleTransaction>,
  current: ReviewScope,
  result: CandidateReviewResult,
  uiRequired: boolean,
) {
  const cases = await readReviewScenariosIn(db, current.id);
  const cov = hasRequiredCoverage(cases, result.criteria, false);
  if (
    cases.some((item) => item.status !== "passed") ||
    !cov.coversAllCriteria ||
    !cov.hasNormal ||
    !cov.hasAdverse
  ) {
    throw new CommandError(
      "conflict",
      "Passing review needs observed normal coverage, every approved criterion and a relevant adverse case",
    );
  }
  const unobserved = cases.filter(
    (item) =>
      !hasCaseObservation(
        current.evidence,
        item.id,
        item.observationKind ?? (uiRequired ? "app" : "source"),
      ),
  );
  if (unobserved.length) {
    throw new CommandError(
      "conflict",
      `Review cases need their own declared observations: ${unobserved.map((item) => item.id).join(", ")}`,
    );
  }
  if (!uiRequired) return;
  const appCases = cases.filter(
    (item) =>
      (item.observationKind ?? "app") === "app" &&
      hasCaseObservation(current.evidence, item.id, "app"),
  );
  const appCov = hasRequiredCoverage(appCases, [], true);
  if (!appCov.hasAppNormal || !appCov.hasAppAdverse) {
    throw new CommandError(
      "conflict",
      "User-facing changes need actual normal and adverse App cases; source checks cannot replace them",
    );
  }
}

export async function settlePrimaryReviewIn(
  sql: DatabaseTransaction,
  current: ReviewScope,
  result: CandidateReviewResult,
  uiRequired: boolean,
) {
  const db = drizzleTransaction(sql);
  if (current.result) {
    if (JSON.stringify(current.result) !== JSON.stringify(result)) {
      // PostgreSQL jsonb changes key order, so compare in SQL instead.
      await assertImmutableJsonb(
        db,
        current.id,
        candidateReview.result,
        result,
        "The immutable review report changed",
      );
    }
    return;
  }
  if (result.verdict !== "incomplete") {
    if (!current.evidence.some(isCandidateSourceObservation)) {
      throw new CommandError("conflict", "Review needs observed source evidence");
    }
    if (result.verdict === "passed" && uiRequired && result.ui !== "checked") {
      throw new CommandError("conflict", "User-facing changes need actual App review");
    }
    if (result.ui === "checked" && !current.evidence.some((item) => item["screenshotSHA256"])) {
      throw new CommandError("conflict", "App review needs an exact-candidate screenshot");
    }
    if (result.verdict === "passed") {
      await validatePassedPrimaryReviewIn(db, current, result, uiRequired);
    }
  }
  await db
    .update(candidateReview)
    .set({ result, uiRequired })
    .where(and(eq(candidateReview.id, current.id), isNull(candidateReview.result)));
}
