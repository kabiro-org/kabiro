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
import { createForgejoClient } from "#forge/forge";
import {
  type BlobRef,
  objectStorageConfigured,
  readJsonBlob,
  storeJsonBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import {
  actualAppObservation,
  createBoundedReviewCache,
  createReviewSourceReader,
  type Database,
  executeReviewSourceTool,
  formatReviewTextResult,
  type Inventory,
  isCandidateSourceObservation,
  type ReviewCall,
  type ReviewForgeClient,
  type ReviewScope,
} from "./candidate-review-tools";
import { createAgentTurnStore } from "./turn-store";

async function storeCandidateReviewEvidence(
  evidence: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  // Drizzle types jsonb columns as their domain shape while runtime storage may
  // persist an S3 BlobRef envelope that readCandidateReviewEvidence transparently decodes.
  const stored: BlobRef | Array<Record<string, unknown>> = await storeJsonBlob(
    "review-evidence",
    evidence,
  );
  return stored as unknown as Array<Record<string, unknown>>;
}

async function readCandidateReviewEvidence(
  stored: unknown,
): Promise<Array<Record<string, unknown>>> {
  if (stored === null || stored === undefined) return [];
  const decoded = await readJsonBlob<unknown>(stored);
  return Array.isArray(decoded) ? (decoded as Array<Record<string, unknown>>) : [];
}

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
  evidence: Array<Record<string, unknown>>,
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
  decodedEvidence: Array<Record<string, unknown>>,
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
  if (
    args.status === "passed" &&
    !(kind === "app"
      ? decodedEvidence.some(actualAppObservation)
      : decodedEvidence.some(isCandidateSourceObservation))
  ) {
    throw new CommandError(
      "conflict",
      kind === "app"
        ? `App case ${args.id} needs an actual App observation before passing. Inspect the App; do not replay an unconfirmed mutation.`
        : `Source case ${args.id} needs an immutable candidate source read or diff before passing.`,
    );
  }
  const { mediaStartedMs, mediaSessionId } = extractScenarioMediaWindow(
    decodedEvidence,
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

async function assertImmutableResult(
  db: ReturnType<typeof drizzleTransaction>,
  id: string,
  value: unknown,
  message: string,
) {
  const [same] = await db
    .select({ id: candidateReview.id })
    .from(candidateReview)
    .where(
      and(
        eq(candidateReview.id, id),
        query`${candidateReview.result}=${JSON.stringify(value)}::jsonb`,
      ),
    );
  if (!same) throw new CommandError("conflict", message);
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

function appendReviewEvidence(
  currentEvidence: Array<Record<string, unknown>>,
  observation: Record<string, unknown>,
  scenarioId: string | null,
): Array<Record<string, unknown>> | null {
  if (currentEvidence.some((item) => item["id"] === observation["id"])) return null;
  if (currentEvidence.length >= 256) {
    throw new CommandError("conflict", "Review evidence limit reached");
  }
  const attributed = {
    ...observation,
    ...(scenarioId ? { scenarioId } : {}),
  };
  return [...currentEvidence, attributed];
}

function validatePrimaryReviewEvidence(
  decodedEvidence: Array<Record<string, unknown>>,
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

async function settlePrimaryReviewIn(
  sql: DatabaseTransaction,
  current: ReviewScope,
  decodedEvidence: Array<Record<string, unknown>>,
  result: CandidateReviewResult,
  uiRequired: boolean,
  storedEvidence?: Array<Record<string, unknown>>,
) {
  const db = drizzleTransaction(sql);
  if (current.result) {
    if (JSON.stringify(current.result) !== JSON.stringify(result)) {
      // PostgreSQL jsonb changes key order, so compare in SQL instead.
      await assertImmutableResult(db, current.id, result, "The immutable review report changed");
    }
    return;
  }
  validatePrimaryReviewEvidence(decodedEvidence, result, uiRequired);
  const [saved] = await db
    .update(candidateReview)
    .set({
      result,
      ...(storedEvidence !== undefined ? { evidence: storedEvidence } : {}),
    })
    .where(and(eq(candidateReview.id, current.id), isNull(candidateReview.result)))
    .returning({ changeId: candidateReview.changeId });
  if (saved) await notifyChangeById(db, saved.changeId);
}

export function createCandidateReviewController(
  database: Database,
  forgeOverride?: ReviewForgeClient,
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
    const [row] = await sql<ReviewScope[]>`
      SELECT review.id,review.change_id AS "changeID",review.commit_sha AS "commitSHA",
        review.base_sha AS "baseSHA",project.repository_url AS "repositoryURL",review.result,review.evidence,
        attempt.id AS "attemptID",
        focus.commit_sha AS "previousSHA",
        (COALESCE(focus.result->>'ui'='unverified',false) OR EXISTS(
          SELECT 1
          FROM LATERAL jsonb_array_elements(COALESCE(focus.scenarios, '[]'::jsonb)) AS scenario
          WHERE scenario->>'observationKind'='app'
            AND scenario->>'status' IN ('failed','unverified')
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
    // Keep review evidence durable inline in PostgreSQL JSONB during the active
    // turn (0 S3 uploads per tool call, survives restart/recovery, no lost updates),
    // and compact/offload to S3 once inside review_report.
    for (let attempt = 0; attempt < 8; attempt++) {
      const outcome = await authorized(turnID, ownerToken, async (sql, scope) => {
        if (scope.result) throw new CommandError("conflict", "Review report is already recorded");
        const db = drizzleTransaction(sql);
        const scenario = await readActiveReviewScenarioIn(db, scope.id);
        if (scope.evidence != null && !Array.isArray(scope.evidence)) {
          return {
            done: false as const,
            rawEvidence: scope.evidence,
            rawSerialized: JSON.stringify(scope.evidence),
            expectedScenarioId: scenario?.id ?? null,
          };
        }
        const currentEvidence = Array.isArray(scope.evidence)
          ? (scope.evidence as Array<Record<string, unknown>>)
          : [];
        const nextEvidence = appendReviewEvidence(
          currentEvidence,
          observation,
          scenario?.id ?? null,
        );
        if (nextEvidence) {
          await db
            .update(candidateReview)
            .set({ evidence: nextEvidence })
            .where(eq(candidateReview.id, scope.id));
        }
        return { done: true as const };
      });
      if (outcome.done) return;
      // Legacy/offloaded evidence on an active review: decode outside the lock
      // and persist the updated list inline in PostgreSQL with CAS protection.
      const nextEvidence = appendReviewEvidence(
        await readCandidateReviewEvidence(outcome.rawEvidence),
        observation,
        outcome.expectedScenarioId,
      );
      if (!nextEvidence) return;
      const committed = await authorized(turnID, ownerToken, async (sql, scope) => {
        if (scope.result) throw new CommandError("conflict", "Review report is already recorded");
        const db = drizzleTransaction(sql);
        const scenario = await readActiveReviewScenarioIn(db, scope.id);
        if (
          JSON.stringify(scope.evidence) !== outcome.rawSerialized ||
          (scenario?.id ?? null) !== outcome.expectedScenarioId
        ) {
          return false;
        }
        await db
          .update(candidateReview)
          .set({ evidence: nextEvidence })
          .where(eq(candidateReview.id, scope.id));
        return true;
      });
      if (committed) return;
    }
    throw new CommandError("conflict", "Review evidence changed concurrently");
  }

  async function authorizedWithEvidence(
    turnID: string,
    ownerToken: string,
    initialEvidence: unknown,
    use: (
      sql: DatabaseTransaction,
      current: ReviewScope,
      decodedEvidence: Array<Record<string, unknown>>,
    ) => Promise<void>,
  ) {
    let expectedRaw = initialEvidence;
    let expectedSerialized = JSON.stringify(expectedRaw);
    for (let attempt = 0; attempt < 4; attempt++) {
      const decodedEvidence = await readCandidateReviewEvidence(expectedRaw);
      const outcome = await authorized(turnID, ownerToken, async (sql, current) => {
        const currentSerialized = JSON.stringify(current.evidence);
        if (currentSerialized !== expectedSerialized) {
          return { retry: true as const, raw: current.evidence, serialized: currentSerialized };
        }
        await use(sql, current, decodedEvidence);
        return { retry: false as const };
      });
      if (!outcome.retry) return;
      expectedRaw = outcome.raw;
      expectedSerialized = outcome.serialized;
    }
    throw new CommandError("conflict", "Review evidence changed concurrently");
  }

  async function completeScenarioResult(
    turnID: string,
    ownerToken: string,
    args: Extract<ReviewCall, { name: "review_scenario_result" }>["arguments"],
  ) {
    const fallback = await authorized(turnID, ownerToken, async (sql, current) => {
      if (current.result) {
        throw new CommandError("conflict", "Review report is already recorded");
      }
      if (current.evidence == null || Array.isArray(current.evidence)) {
        const inlineEvidence = Array.isArray(current.evidence)
          ? (current.evidence as Array<Record<string, unknown>>)
          : [];
        await completeReviewScenarioIn(sql, current, inlineEvidence, args);
        return null;
      }
      return { evidence: current.evidence };
    });
    if (!fallback) return;
    await authorizedWithEvidence(
      turnID,
      ownerToken,
      fallback.evidence,
      async (sql, current, decodedEvidence) => {
        if (current.result) {
          throw new CommandError("conflict", "Review report is already recorded");
        }
        await completeReviewScenarioIn(sql, current, decodedEvidence, args);
      },
    );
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
      const decodedEvidence = await readCandidateReviewEvidence(expectedRaw);
      if (!scope.result) {
        validatePrimaryReviewEvidence(decodedEvidence, result, uiRequired);
      }
      const storedEvidence =
        !scope.result && objectStorageConfigured() && Array.isArray(expectedRaw)
          ? await storeCandidateReviewEvidence(decodedEvidence)
          : undefined;
      const outcome = await authorized(turnID, ownerToken, async (sql, current) => {
        const currentSerialized = JSON.stringify(current.evidence);
        if (currentSerialized !== expectedSerialized) {
          return { retry: true as const, raw: current.evidence, serialized: currentSerialized };
        }
        await settlePrimaryReviewIn(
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
      if (call.name === "review_scenario") {
        await authorized(turnID, ownerToken, async (sql, current) => {
          if (current.result) {
            throw new CommandError("conflict", "Review report is already recorded");
          }
          await startReviewScenarioIn(sql, current, call.arguments);
        });
        return formatReviewTextResult(
          "Case recorded. Continue with the actual observations; do not replay App actions.",
        );
      }
      if (call.name === "review_scenario_result") {
        await completeScenarioResult(turnID, ownerToken, call.arguments);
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
