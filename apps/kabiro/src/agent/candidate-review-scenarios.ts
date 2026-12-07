import { eq } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { candidateReview } from "#db/schema";
import { CommandError } from "../command-error";
import {
  actualAppObservation,
  hasCaseObservation,
  type ReviewCall,
  type ReviewScenarioRow,
  type ReviewScope,
} from "./candidate-review-types";

type ScenarioStartArgs = Extract<ReviewCall, { name: "review_scenario" }>["arguments"];
type ScenarioResultArgs = Extract<ReviewCall, { name: "review_scenario_result" }>["arguments"];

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

export async function readActiveReviewScenarioIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
) {
  const [review] = await db
    .select({ scenarios: candidateReview.scenarios })
    .from(candidateReview)
    .where(eq(candidateReview.id, reviewID));
  const scenarios = Array.isArray(review?.scenarios) ? review.scenarios : [];
  const active = scenarios.find((item) => item["endedAt"] == null);
  return active ? { id: String(active["id"]) } : undefined;
}

export async function readReviewScenariosIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
): Promise<ReviewScenarioRow[]> {
  const [review] = await db
    .select({ scenarios: candidateReview.scenarios })
    .from(candidateReview)
    .where(eq(candidateReview.id, reviewID));
  const scenarios = Array.isArray(review?.scenarios) ? review.scenarios : [];
  return scenarios.map((item) => ({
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
  args: ScenarioStartArgs,
) {
  const db = drizzleTransaction(sql);
  const scenarios = await loadMutableReviewScenariosIn(db, current.id);
  const active = scenarios.some((item) => item["endedAt"] == null);
  if (active || scenarios.length >= 64 || args.criterion > current.criteria) {
    throw new CommandError(
      "conflict",
      "Finish the current case; use an approved criterion and at most 64 cases",
    );
  }
  if (scenarios.some((item) => item["id"] === args.id)) {
    throw new CommandError("conflict", "Case ID is already used in this review");
  }
  const [ts] = await sql<{ started: string }[]>`SELECT clock_timestamp()::text AS started`;
  const startedAt = ts?.started ?? new Date().toISOString();
  const entry: Record<string, unknown> = {
    reviewId: current.id,
    id: args.id,
    title: args.title,
    category: args.category,
    criterion: args.criterion,
    expected: args.expected,
    state: "active",
    startedAt,
    endedAt: null,
    observed: null,
    mediaStartedMs: null,
    mediaSessionId: null,
    status: null,
    observationKind: args.observationKind,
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
  args: ScenarioResultArgs,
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
  const nextScenarios = scenarios.map((item, position) =>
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
  );
  await db
    .update(candidateReview)
    .set({ scenarios: nextScenarios })
    .where(eq(candidateReview.id, current.id));
}
