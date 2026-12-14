import { createHash } from "node:crypto";
import { and, eq, isNull, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { candidateReview } from "#db/schema";
import type { BuildBrowserCall, BuildBrowserResult } from "#domain/agent-execution";
import {
  type CandidateReviewResult,
  candidateReviewCallInput,
  candidateReviewToolCatalogue,
  reviewNeedsBrowser,
} from "#domain/review";
import {
  objectStorageConfigured,
  readJsonBlob,
  storeJsonBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import {
  actualAppObservation,
  createBoundedReviewCache,
  createEnvForgeClient,
  createReviewSourceReader,
  type Database,
  executeReviewSourceTool,
  formatReviewTextResult,
  type Inventory,
  isCandidateSourceObservation,
  type ReviewCall,
  type ReviewForgeClient,
  type ReviewScope,
  readForgeEnvBinding,
} from "./candidate-review-tools";
import { createAgentTurnStore } from "./turn-store";

type ReviewRowArray = Array<Record<string, unknown>>;

async function loadMutableReviewScenariosIn(
  db: ReturnType<typeof drizzleTransaction>,
  reviewID: string,
): Promise<ReviewRowArray> {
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

function extractScenarioMediaWindow(
  evidence: ReviewRowArray,
  scenarioID: string,
  kind: "app" | "source",
) {
  const positions = evidence.flatMap((item) => {
    const ctx = item["context"];
    if (
      kind !== "app" ||
      item["scenarioId"] !== scenarioID ||
      !actualAppObservation(item) ||
      !ctx ||
      typeof ctx !== "object"
    ) {
      return [];
    }
    const v = ctx as Record<string, unknown>;
    return typeof v["recordingTimeMs"] === "number" &&
      Number.isSafeInteger(v["recordingTimeMs"]) &&
      v["recordingTimeMs"] >= 0 &&
      typeof v["sessionId"] === "string"
      ? [{ time: v["recordingTimeMs"], session: v["sessionId"] }]
      : [];
  });
  const mediaSession = positions.at(-1)?.session;
  const times = positions.filter((p) => p.session === mediaSession).map((p) => p.time);
  return {
    mediaStartedMs: times.length ? Math.min(...times) : null,
    mediaSessionId: mediaSession ?? null,
  };
}

function computeReviewUiRequired(
  scope: ReviewScope,
  before: Inventory,
  candidate: Inventory,
): boolean {
  const oldFiles = new Map(before.map((f) => [f.path, f.sha]));
  const newFiles = new Map(candidate.map((f) => [f.path, f.sha]));
  return (
    scope.focusNeedsApp ||
    reviewNeedsBrowser(
      [...new Set([...oldFiles.keys(), ...newFiles.keys()])].filter(
        (path) => oldFiles.get(path) !== newFiles.get(path),
      ),
    )
  );
}

function validatePrimaryReviewEvidence(
  decodedEvidence: ReviewRowArray,
  result: CandidateReviewResult,
  uiRequired: boolean,
) {
  if (result.verdict === "incomplete") return;
  if (!decodedEvidence.some(isCandidateSourceObservation)) {
    throw new CommandError("conflict", "Review needs observed source evidence");
  }
  if (result.ui === "checked" && !decodedEvidence.some((item) => item["screenshotSHA256"])) {
    throw new CommandError("conflict", "App review needs an exact-candidate screenshot");
  }
  if (
    result.verdict === "passed" &&
    uiRequired &&
    (result.ui !== "checked" || !decodedEvidence.some(actualAppObservation))
  ) {
    throw new CommandError("conflict", "User-facing changes need actual App review");
  }
}

export function createCandidateReviewController(
  database: Database,
  forgeOverride?: ReviewForgeClient,
) {
  const turns = createAgentTurnStore(database);
  const binding = readForgeEnvBinding();
  const forge = forgeOverride ?? createEnvForgeClient(binding);
  const sourceReader = createReviewSourceReader(forge, binding, createBoundedReviewCache());

  async function scopeIn(sql: DatabaseTransaction, turnID: string): Promise<ReviewScope> {
    const [row] = await sql<ReviewScope[]>`
      SELECT review.id,review.change_id AS "changeID",review.commit_sha AS "commitSHA",
        review.base_sha AS "baseSHA",project.repository_url AS "repositoryURL",review.result,review.evidence,
        attempt.id AS "attemptID", focus.commit_sha AS "previousSHA",
        (COALESCE(focus.result->>'ui'='unverified',false) OR EXISTS(
          SELECT 1 FROM LATERAL jsonb_array_elements(COALESCE(focus.scenarios, '[]'::jsonb)) AS scenario
          WHERE scenario->>'observationKind'='app' AND scenario->>'status' IN ('failed','unverified')
        )) AS "focusNeedsApp",
        jsonb_array_length(revision.canonical_content::jsonb->'acceptanceCriteria') AS criteria
      FROM kabiro.candidate_review review
      JOIN kabiro.change change ON change.id=review.change_id
      LEFT JOIN kabiro.candidate_review focus ON focus.id=review.focus_review_id AND focus.change_id=change.id
      JOIN kabiro.project project ON project.id=change.project_id
      JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id
        AND ticket.approved_requirement_revision_id=change.approved_requirement_revision_id
      JOIN kabiro.ticket_revision revision ON revision.id=ticket.approved_requirement_revision_id
        AND revision.kind='requirement'
      JOIN kabiro.agent_turn turn ON turn.id=review.turn_id AND turn.coding_prompt_id IS NOT NULL
      JOIN kabiro.runtime_attempt attempt ON attempt.id=turn.coding_runtime_attempt_id
      WHERE review.turn_id=${turnID} AND review.state IN ('pending','running')
        AND change.session_active_turn_id=review.turn_id
        AND change.session_runtime_attempt_id=attempt.id AND change.runtime_attempt_id=attempt.id
        AND change.opencode_session_id=turn.coding_session_id AND attempt.state='ready'
        AND NOT change.session_stop_pending AND change.session_state IN ('starting','working')
      FOR UPDATE OF review`;
    if (!row) throw new CommandError("conflict", "Independent review authority changed");
    return row;
  }

  async function authorized<T>(
    turnID: string,
    ownerToken: string,
    use: (sql: DatabaseTransaction, scope: ReviewScope) => Promise<T>,
  ) {
    let result!: T;
    const allowed = await turns.validateExecution(turnID, ownerToken, async (sql) => {
      result = await use(sql, await scopeIn(sql, turnID));
    });
    if (!allowed) {
      throw new CommandError("conflict", "Independent review no longer owns this candidate");
    }
    return result;
  }

  async function record(turnID: string, ownerToken: string, observation: Record<string, unknown>) {
    await authorized(turnID, ownerToken, async (sql, scope) => {
      if (scope.result) throw new CommandError("conflict", "Review report is already recorded");
      const db = drizzleTransaction(sql);
      const [reviewRow] = await db
        .select({ scenarios: candidateReview.scenarios })
        .from(candidateReview)
        .where(eq(candidateReview.id, scope.id));
      const active = (Array.isArray(reviewRow?.scenarios) ? reviewRow.scenarios : []).find(
        (item) => item["endedAt"] == null,
      );
      const current = Array.isArray(scope.evidence) ? (scope.evidence as ReviewRowArray) : [];
      if (current.some((item) => item["id"] === observation["id"])) return;
      if (current.length >= 256)
        throw new CommandError("conflict", "Review evidence limit reached");
      await db
        .update(candidateReview)
        .set({
          evidence: [
            ...current,
            { ...observation, ...(active ? { scenarioId: String(active["id"]) } : {}) },
          ],
        })
        .where(eq(candidateReview.id, scope.id));
    });
  }

  async function mutateScenario(
    turnID: string,
    ownerToken: string,
    call: Extract<ReviewCall, { name: "review_scenario" | "review_scenario_result" }>,
  ) {
    await authorized(turnID, ownerToken, async (sql, current) => {
      if (current.result) throw new CommandError("conflict", "Review report is already recorded");
      const db = drizzleTransaction(sql);
      const scenarios = await loadMutableReviewScenariosIn(db, current.id);
      const [ts] = await sql<{ now: string }[]>`SELECT clock_timestamp()::text AS now`;
      const now = ts?.now ?? new Date().toISOString();
      const next =
        call.name === "review_scenario"
          ? startScenarioEntry(scenarios, current, call.arguments, now)
          : completeScenarioEntry(scenarios, current, call.arguments, now);
      await db
        .update(candidateReview)
        .set({ scenarios: next })
        .where(eq(candidateReview.id, current.id));
    });
  }

  function startScenarioEntry(
    scenarios: ReviewRowArray,
    current: ReviewScope,
    args: Extract<ReviewCall, { name: "review_scenario" }>["arguments"],
    now: string,
  ): ReviewRowArray {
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
    return [
      ...scenarios,
      {
        reviewId: current.id,
        ...args,
        state: "active",
        startedAt: now,
        endedAt: null,
        observed: null,
        mediaStartedMs: null,
        mediaSessionId: null,
        status: null,
      },
    ];
  }

  function completeScenarioEntry(
    scenarios: ReviewRowArray,
    current: ReviewScope,
    args: Extract<ReviewCall, { name: "review_scenario_result" }>["arguments"],
    now: string,
  ): ReviewRowArray {
    const index = scenarios.findIndex((item) => item["id"] === args.id);
    const scenario = index === -1 ? undefined : scenarios[index];
    if (!scenario || scenario["endedAt"] != null || scenario["state"] !== "active") {
      throw new CommandError("conflict", "Case is not currently active");
    }
    const kind = (scenario["observationKind"] as "app" | "source" | undefined) ?? "app";
    const evidence = Array.isArray(current.evidence) ? (current.evidence as ReviewRowArray) : [];
    const hasEvidence =
      kind === "app"
        ? evidence.some(actualAppObservation)
        : evidence.some(isCandidateSourceObservation);
    if (args.status === "passed" && !hasEvidence) {
      throw new CommandError(
        "conflict",
        kind === "app"
          ? `App case ${args.id} needs an actual App observation before passing. Inspect the App; do not replay an unconfirmed mutation.`
          : `Source case ${args.id} needs an immutable candidate source read or diff before passing.`,
      );
    }
    const window = extractScenarioMediaWindow(evidence, args.id, kind);
    return scenarios.map((item, pos) =>
      pos === index
        ? {
            ...item,
            state: "completed",
            status: args.status,
            endedAt: now,
            observed: args.observed,
            ...window,
          }
        : item,
    );
  }

  async function savePrimaryReportIn(
    sql: DatabaseTransaction,
    current: ReviewScope,
    decodedEvidence: ReviewRowArray,
    result: CandidateReviewResult,
    uiRequired: boolean,
    storedEvidence: ReviewRowArray | undefined,
  ) {
    const db = drizzleTransaction(sql);
    if (current.result) {
      if (JSON.stringify(current.result) !== JSON.stringify(result)) {
        const [same] = await db
          .select({ id: candidateReview.id })
          .from(candidateReview)
          .where(
            and(
              eq(candidateReview.id, current.id),
              query`${candidateReview.result}=${JSON.stringify(result)}::jsonb`,
            ),
          );
        if (!same) throw new CommandError("conflict", "The immutable review report changed");
      }
      return;
    }
    validatePrimaryReviewEvidence(decodedEvidence, result, uiRequired);
    const [saved] = await db
      .update(candidateReview)
      .set({ result, ...(storedEvidence !== undefined ? { evidence: storedEvidence } : {}) })
      .where(and(eq(candidateReview.id, current.id), isNull(candidateReview.result)))
      .returning({ changeId: candidateReview.changeId });
    if (saved) await notifyChangeById(db, saved.changeId);
  }

  async function submitReviewReport(
    turnID: string,
    ownerToken: string,
    scope: ReviewScope,
    inventory: Awaited<ReturnType<typeof sourceReader.inventories>>,
    result: CandidateReviewResult,
  ) {
    if (
      result.criteria.length !== scope.criteria ||
      result.criteria.some((item) => item.criterion > scope.criteria)
    ) {
      throw new CommandError(
        "conflict",
        "Review must cover every approved acceptance criterion exactly once",
      );
    }
    const before = scope.previousSHA
      ? (await sourceReader.revisionFiles(scope, inventory, "previous")).files
      : inventory.base;
    const uiRequired = computeReviewUiRequired(scope, before, inventory.candidate);
    let expectedRaw = scope.evidence;
    let expectedSerialized = JSON.stringify(expectedRaw);
    for (let attempt = 0; attempt < 4; attempt++) {
      const decoded = expectedRaw == null ? [] : await readJsonBlob<unknown>(expectedRaw);
      const decodedEvidence = Array.isArray(decoded) ? (decoded as ReviewRowArray) : [];
      if (!scope.result) validatePrimaryReviewEvidence(decodedEvidence, result, uiRequired);
      const storedEvidence =
        !scope.result && objectStorageConfigured() && Array.isArray(expectedRaw)
          ? ((await storeJsonBlob("review-evidence", decodedEvidence)) as unknown as ReviewRowArray)
          : undefined;
      const outcome = await authorized(turnID, ownerToken, async (sql, current) => {
        const currentSerialized = JSON.stringify(current.evidence);
        if (currentSerialized !== expectedSerialized) {
          return { retry: true as const, raw: current.evidence, serialized: currentSerialized };
        }
        await savePrimaryReportIn(
          sql,
          current,
          decodedEvidence,
          result,
          uiRequired,
          storedEvidence,
        );
        return { retry: false as const };
      });
      if (!outcome.retry) return;
      expectedRaw = outcome.raw;
      expectedSerialized = outcome.serialized;
    }
    throw new CommandError("conflict", "Review evidence changed concurrently");
  }

  return {
    async tools(turnID: string) {
      const turn = await turns.get(turnID);
      return turn?.command.kind === "change-review" ? candidateReviewToolCatalogue : [];
    },

    async observeBrowser(
      turnID: string,
      ownerToken: string,
      call: BuildBrowserCall,
      requestID: string | number,
      result: BuildBrowserResult,
    ) {
      const turn = await turns.get(turnID);
      if (turn?.authority.mode !== "build" || !turn.authority.review || result.isError) return;
      const context = result.structuredContent;
      if (
        !context ||
        context.headCommit !== turn.authority.review.commitSha ||
        context.workingTreeModified
      ) {
        throw new CommandError(
          "conflict",
          "App observation does not match the clean reviewed commit. This review remains unverified.",
        );
      }
      const image = result.content.find((part) => part.type === "image");
      const evidenceId = `browser:${typeof requestID}:${requestID}`;
      await record(turnID, ownerToken, {
        id: evidenceId,
        kind: "browser",
        call: call.name,
        context,
        ...(image?.type === "image"
          ? {
              screenshotSHA256: createHash("sha256")
                .update(Buffer.from(image.data, "base64"))
                .digest("hex"),
            }
          : {}),
      });
      const reference = `\nReview evidence ID: ${evidenceId}`;
      const text = result.content.find((part) => part.type === "text");
      if (text?.type === "text") {
        text.text = text.text.slice(0, 32_768 - reference.length) + reference;
      } else if (result.content.length < 16) {
        result.content.push({ type: "text", text: reference });
      }
    },

    async call(
      turnID: string,
      ownerToken: string,
      raw: unknown,
      requestID: string | number,
    ): Promise<BuildBrowserResult> {
      const call = candidateReviewCallInput.parse(raw);
      if (call.name === "review_scenario" || call.name === "review_scenario_result") {
        await mutateScenario(turnID, ownerToken, call);
        return formatReviewTextResult(
          "Case recorded. Continue with the actual observations; do not replay App actions.",
        );
      }
      const scope = await authorized(turnID, ownerToken, async (_sql, current) => current);
      if (scope.result && call.name !== "review_report") {
        throw new CommandError("conflict", "Review report is already recorded");
      }
      const inventory = await sourceReader.inventories(scope);
      if (call.name === "review_report") {
        await submitReviewReport(turnID, ownerToken, scope, inventory, call.arguments);
        return formatReviewTextResult(
          "Review report recorded. End with a brief ordinary summary. Kabiro still requires native settlement, exact checks and human Delivery approval.",
        );
      }
      const { output, observation } = await executeReviewSourceTool(
        scope,
        call,
        inventory,
        sourceReader,
      );
      const evidenceId = `source:${typeof requestID}:${requestID}`;
      await record(turnID, ownerToken, { ...observation, id: evidenceId, commit: scope.commitSHA });
      return formatReviewTextResult({
        evidenceId,
        ...(typeof output === "object" && output ? output : { text: output }),
      });
    },
  };
}
