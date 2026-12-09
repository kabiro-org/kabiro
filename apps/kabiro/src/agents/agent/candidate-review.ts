import { createHash } from "node:crypto";
import { and, eq, isNull, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { candidateReview } from "#db/schema";
import type { BuildBrowserCall, BuildBrowserResult } from "#domain/agent-execution";
import {
  type CandidateReviewResult,
  candidateReviewCallInput,
  candidateReviewResultInput,
  checkedReviewResult,
  type FindingCheckResult,
  reviewNeedsBrowser,
} from "#domain/review";
import { createForgejoClient } from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import {
  actualAppObservation,
  createBoundedReviewCache,
  createReviewSourceReader,
  type Database,
  deriveReviewPhase,
  executeReviewSourceTool,
  type FindingCheckReviewPhase,
  formatReviewTextResult,
  hasCaseObservation,
  type Inventory,
  isCandidateSourceObservation,
  isToolAllowedInPhase,
  type RawReviewScopeRow,
  type ReviewCall,
  type ReviewForgeClient,
  type ReviewScenarioRow,
  type ReviewScope,
  toolsForReviewPhase,
} from "./candidate-review-tools";
import { createReviewExecutionReader } from "./review-execution";
import { createAgentTurnStore } from "./turn-store";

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

async function readActiveReviewScenarioIn(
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

async function startReviewScenarioIn(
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

async function completeReviewScenarioIn(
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

async function settleFindingCheckIn(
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

function computeReviewUiRequired(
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

async function settlePrimaryReviewIn(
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

export function createCandidateReviewController(
  database: Database,
  forgeOverride?: ReviewForgeClient,
  execution = createReviewExecutionReader(database),
) {
  const turns = createAgentTurnStore(database);
  const binding = {
    apiURL: process.env["KABIRO_FORGEJO_API_URL"] ?? "",
    publicURL: process.env["KABIRO_FORGEJO_PUBLIC_URL"],
    owner: process.env["KABIRO_FORGEJO_OWNER"] ?? "",
  };
  const forge =
    forgeOverride ??
    createForgejoClient({
      apiURL: binding.apiURL,
      token: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
    });
  const sourceReader = createReviewSourceReader(forge, binding, createBoundedReviewCache());

  // Exact immutable source only. No checkout file service, shell, test execution,
  // writes, ambient credentials or Project-chosen MCP tools are exposed here.
  async function scopeIn(sql: DatabaseTransaction, turnID: string): Promise<ReviewScope> {
    const [row] = await sql<RawReviewScopeRow[]>`
      SELECT review.id,review.change_id AS "changeID",review.commit_sha AS "commitSHA",
        review.base_sha AS "baseSHA",project.repository_url AS "repositoryURL",review.result,review.evidence,
        review.finding_source_id AS "findingSourceID",
        review.focus_review_id AS "focusReviewID",attempt.id AS "attemptID",
        source.result AS proposal,focus.commit_sha AS "previousSHA",
        (COALESCE(focus.result->>'ui'='unverified',false) OR EXISTS(
          SELECT 1
          FROM kabiro.candidate_review focus_source,
               LATERAL jsonb_array_elements(focus_source.scenarios) AS scenario
          WHERE focus_source.id=COALESCE(focus.finding_source_id,focus.id)
            AND scenario->>'observationKind'='app'
            AND scenario->>'status' IN ('failed','unverified')
        )) AS "focusNeedsApp",
        jsonb_array_length(revision.canonical_content::jsonb->'acceptanceCriteria') AS criteria
      FROM kabiro.candidate_review review
      JOIN kabiro.change change ON change.id=review.change_id
      LEFT JOIN kabiro.candidate_review source ON source.id=review.finding_source_id
      LEFT JOIN kabiro.candidate_review focus ON focus.id=review.focus_review_id AND focus.change_id=change.id
      JOIN kabiro.project project ON project.id=change.project_id
      JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id
        AND ticket.requirement_approval_id=change.requirement_approval_id
      JOIN kabiro.requirement_revision revision ON revision.id=ticket.approved_requirement_revision_id
      JOIN kabiro.agent_turn turn ON turn.id=review.turn_id AND turn.coding_prompt_id IS NOT NULL
      JOIN kabiro.runtime_attempt attempt ON attempt.id=turn.coding_runtime_attempt_id
      WHERE review.turn_id=${turnID} AND review.state IN ('pending','running')
        AND change.session_active_turn_id=review.turn_id
        AND change.session_runtime_attempt_id=attempt.id AND change.runtime_attempt_id=attempt.id
        AND change.opencode_session_id=turn.coding_session_id AND attempt.state='ready'
        AND NOT change.session_stop_pending AND change.session_state IN ('starting','working')
      FOR UPDATE OF review`;
    if (!row) throw new CommandError("conflict", "Independent review authority changed");
    const { findingSourceID, focusReviewID, ...rest } = row;
    return {
      ...rest,
      phase: deriveReviewPhase(findingSourceID, focusReviewID),
    };
  }

  async function authorized<T>(
    turnID: string,
    ownerToken: string,
    use: (sql: DatabaseTransaction, scope: ReviewScope) => Promise<T>,
  ) {
    let result: T | undefined;
    const allowed = await turns.validateExecution(turnID, ownerToken, async (sql) => {
      result = await use(sql, await scopeIn(sql, turnID));
    });
    if (!allowed) {
      throw new CommandError("conflict", "Independent review no longer owns this candidate");
    }
    return result as T;
  }

  async function record(turnID: string, ownerToken: string, observation: Record<string, unknown>) {
    await authorized(turnID, ownerToken, async (sql, scope) => {
      if (scope.result) throw new CommandError("conflict", "Review report is already recorded");
      if (scope.evidence.some((item) => item["id"] === observation["id"])) return;
      if (scope.evidence.length >= 256) {
        throw new CommandError("conflict", "Review evidence limit reached");
      }
      const db = drizzleTransaction(sql);
      const scenario = await readActiveReviewScenarioIn(db, scope.id);
      const attributed = { ...observation, ...(scenario ? { scenarioId: scenario.id } : {}) };
      await db
        .update(candidateReview)
        .set({
          evidence: query`${candidateReview.evidence} || ${JSON.stringify([attributed])}::jsonb`,
        })
        .where(eq(candidateReview.id, scope.id));
    });
  }

  return {
    async tools(turnID: string) {
      const turn = await turns.get(turnID);
      if (turn?.command.kind !== "change-review") return [];
      const [review] = await database.db
        .select({
          findingSourceID: candidateReview.findingSourceId,
          focusReviewID: candidateReview.focusReviewId,
        })
        .from(candidateReview)
        .where(eq(candidateReview.turnId, turnID));
      return toolsForReviewPhase(deriveReviewPhase(review?.findingSourceID, review?.focusReviewID));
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
      await record(turnID, ownerToken, {
        id: `browser:${typeof requestID}:${requestID}`,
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
      const reference = `\nReview evidence ID: browser:${typeof requestID}:${requestID}`;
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
      const scope = await authorized(turnID, ownerToken, async (_sql, current) => current);
      if (scope.result && !["review_report", "review_finding_report"].includes(call.name)) {
        throw new CommandError("conflict", "Review report is already recorded");
      }
      if (!isToolAllowedInPhase(scope.phase, call.name)) {
        throw new CommandError("conflict", "This tool does not belong to this review phase");
      }
      if (call.name === "review_execution") {
        const result = await execution(scope, call.arguments);
        const id = `execution:${typeof requestID}:${requestID}`;
        await record(turnID, ownerToken, {
          id,
          kind: "execution",
          commit: scope.commitSHA,
          section: call.arguments.section,
          responseSHA256: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
        });
        return formatReviewTextResult(`${JSON.stringify(result)}\nReview evidence ID: ${id}`);
      }
      if (call.name === "review_finding_report") {
        const message = await authorized(turnID, ownerToken, async (sql, current) => {
          if (current.phase.kind !== "finding-check") {
            throw new CommandError("conflict", "This tool does not belong to this review phase");
          }
          return settleFindingCheckIn(sql, current, current.phase, call.arguments);
        });
        return formatReviewTextResult(message);
      }
      if (call.name === "review_scenario" || call.name === "review_scenario_result") {
        await authorized(turnID, ownerToken, async (sql, current) => {
          if (current.result) {
            throw new CommandError("conflict", "Review report is already recorded");
          }
          if (call.name === "review_scenario") {
            await startReviewScenarioIn(sql, current, call.arguments);
          } else {
            await completeReviewScenarioIn(sql, current, call.arguments);
          }
        });
        return formatReviewTextResult(
          "Case recorded. Continue with the actual observations; do not replay App actions.",
        );
      }
      const inventory = await sourceReader.inventories(scope);
      if (call.name === "review_report") {
        const result = call.arguments;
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
        await authorized(turnID, ownerToken, async (sql, current) => {
          await settlePrimaryReviewIn(sql, current, result, uiRequired);
        });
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
      await record(turnID, ownerToken, {
        ...observation,
        id: `source:${typeof requestID}:${requestID}`,
        commit: scope.commitSHA,
      });
      return formatReviewTextResult({
        evidenceId: `source:${typeof requestID}:${requestID}`,
        ...(typeof output === "object" && output ? output : { text: output }),
      });
    },
  };
}
