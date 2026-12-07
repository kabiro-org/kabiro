import { and, eq, isNull, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { candidateReview, reviewScenario } from "#db/schema";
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

async function assertReviewMutableForScenarioIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
) {
  const [review] = await db
    .select({
      state: candidateReview.state,
      result: candidateReview.result,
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
}

export async function readActiveReviewScenarioIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
) {
  const [scenario] = await db
    .select({ id: reviewScenario.scenarioKey })
    .from(reviewScenario)
    .where(and(eq(reviewScenario.reviewId, reviewID), isNull(reviewScenario.completedAt)));
  return scenario;
}

export async function readReviewScenariosIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
): Promise<ReviewScenarioRow[]> {
  return db
    .select({
      id: reviewScenario.scenarioKey,
      criterion: reviewScenario.criterion,
      category: reviewScenario.category,
      status: reviewScenario.status,
      observationKind: reviewScenario.observationKind,
    })
    .from(reviewScenario)
    .where(eq(reviewScenario.reviewId, reviewID));
}

export async function startReviewScenarioIn(
  sql: DatabaseTransaction,
  current: ReviewScope,
  args: ScenarioStartArgs,
) {
  const db = drizzleTransaction(sql);
  await assertReviewMutableForScenarioIn(db, current.id);
  const active = await readActiveReviewScenarioIn(db, current.id);
  const [count] = await db
    .select({ count: query<number>`count(*)::int` })
    .from(reviewScenario)
    .where(eq(reviewScenario.reviewId, current.id));
  if (active || (count?.count ?? 0) >= 64 || args.criterion > current.criteria) {
    throw new CommandError(
      "conflict",
      "Finish the current case; use an approved criterion and at most 64 cases",
    );
  }
  await sql`WITH ts AS (SELECT clock_timestamp() AS started)
    INSERT INTO kabiro.review_scenario(
      id,review_id,scenario_key,criterion,category,state,status,observation_kind,payload,created_at,updated_at)
    SELECT ${crypto.randomUUID()},${current.id},${args.id},${args.criterion},${args.category},
      'active',NULL,${args.observationKind},
      jsonb_build_object(
        'reviewId',${current.id}::text,
        'id',${args.id}::text,
        'title',${args.title}::text,
        'category',${args.category}::text,
        'criterion',${args.criterion}::integer,
        'expected',${args.expected}::text,
        'startedAt',ts.started::text,
        'endedAt',NULL,
        'observed',NULL,
        'mediaStartedMs',NULL,
        'mediaSessionId',NULL,
        'status',NULL,
        'observationKind',${args.observationKind}::text
      ),
      ts.started,ts.started
    FROM ts`;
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
  await assertReviewMutableForScenarioIn(db, current.id);
  const [scenario] = await db
    .select({
      id: reviewScenario.id,
      observationKind: reviewScenario.observationKind,
      completedAt: reviewScenario.completedAt,
      state: reviewScenario.state,
    })
    .from(reviewScenario)
    .where(and(eq(reviewScenario.reviewId, current.id), eq(reviewScenario.scenarioKey, args.id)))
    .for("update");
  if (!scenario || scenario.completedAt !== null || scenario.state !== "active") {
    throw new CommandError("conflict", "Case is not currently active");
  }
  const kind = scenario.observationKind ?? "app";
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
  const updated = await sql<{ id: string }[]>`WITH ts AS (SELECT clock_timestamp() AS ended)
    UPDATE kabiro.review_scenario
    SET state='completed',
      status=${args.status},
      completed_at=ts.ended,
      updated_at=now(),
      payload=payload || jsonb_build_object(
        'endedAt',ts.ended::text,
        'status',${args.status}::text,
        'observed',${args.observed}::text,
        'mediaStartedMs',${mediaStartedMs}::bigint,
        'mediaSessionId',${mediaSessionId}::text
      )
    FROM ts
    WHERE kabiro.review_scenario.id=${scenario.id}
      AND kabiro.review_scenario.completed_at IS NULL
    RETURNING kabiro.review_scenario.scenario_key AS id`;
  if (!updated.length) throw new CommandError("conflict", "Case is not currently active");
}
