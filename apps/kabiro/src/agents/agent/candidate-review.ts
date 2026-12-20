import { createTwoFilesPatch } from "diff";
import { and, eq, isNull, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { verification } from "#db/schema";
import type { BuildBrowserCall, BuildBrowserResult } from "#domain/agent-execution";
import {
  type CandidateReviewResult,
  candidateReviewCallInput,
  candidateReviewToolCatalogue,
} from "#domain/review";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createAgentTurnStore } from "../turn-authority/api";

type ReviewForgeClient = ReturnType<typeof createForgejoClient>;
type Inventory = Array<{ path: string; sha: string; size: number }>;
type ReviewScope = {
  id: string;
  changeID: string;
  commitSHA: string;
  baseSHA: string;
  repositoryURL: string;
  criteria: number;
  result: unknown;
  previousSHA: string | null;
  attemptID: string;
};
type ReviewCall = ReturnType<typeof candidateReviewCallInput.parse>;
type ReviewScenarioRow = Record<string, unknown>;

const MAX_REVIEW_FILE_BYTES = 1_048_576;
const asScenarioRows = (value: unknown): ReviewScenarioRow[] =>
  Array.isArray(value) ? (value as ReviewScenarioRow[]) : [];

function formatReviewTextResult(value: unknown): BuildBrowserResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const bytes = Buffer.from(text);
  let end = 32_000;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return {
    content: [
      {
        type: "text",
        text:
          bytes.length <= 32_000
            ? text
            : `${bytes.subarray(0, end).toString()}\n[Truncated. Read a smaller line range.]`,
      },
    ],
  };
}

function createReviewSourceReader(forge: ReviewForgeClient | undefined) {
  const inventoryCache = new Map<string, Promise<Inventory>>();
  const indexCache = new WeakMap<Inventory, ReadonlyMap<string, Inventory[number]>>();
  const requireForge = () => {
    if (!forge) throw new CommandError("unavailable", "Review repository reader is not configured");
    return forge;
  };
  const indexOf = (files: Inventory) => {
    let map = indexCache.get(files);
    if (!map) {
      map = new Map(files.map((item) => [item.path, item]));
      indexCache.set(files, map);
    }
    return map;
  };
  const repoFor = (scope: ReviewScope) =>
    forgeRepositoryFromURL(
      scope.repositoryURL,
      () => new Error("Review repository is not the configured Project forge"),
    );
  const listRef = (scope: ReviewScope, sha: string): Promise<Inventory> => {
    const key = `${scope.repositoryURL}:${sha}`;
    const cached = inventoryCache.get(key);
    if (cached) return cached;
    if (inventoryCache.size >= 64) {
      const oldest = inventoryCache.keys().next().value;
      if (oldest !== undefined) inventoryCache.delete(oldest);
    }
    const pending = requireForge()
      .listFiles(repoFor(scope), sha)
      .catch((cause) => {
        inventoryCache.delete(key);
        throw cause;
      });
    inventoryCache.set(key, pending);
    return pending;
  };
  const readRawFile = (scope: ReviewScope, path: string, ref: string) =>
    requireForge().getFile(repoFor(scope), path, ref);

  return {
    indexOf,
    readRawFile,
    async inventories(scope: ReviewScope) {
      const [base, candidate] = await Promise.all([
        listRef(scope, scope.baseSHA),
        listRef(scope, scope.commitSHA),
      ]);
      return { base, candidate };
    },
    async revisionFiles(
      scope: ReviewScope,
      inventory: { base: Inventory; candidate: Inventory },
      revision: string,
    ) {
      if (revision === "candidate" || revision === "base") {
        const files = inventory[revision];
        return {
          files,
          byPath: indexOf(files),
          sha: revision === "base" ? scope.baseSHA : scope.commitSHA,
        };
      }
      const sha = revision === "previous" ? scope.previousSHA : revision;
      if (!sha) throw new CommandError("conflict", "This review has no previous candidate");
      const files = await listRef(scope, sha);
      return { sha, files, byPath: indexOf(files) };
    },
    async readSource(scope: ReviewScope, files: Inventory, path: string, ref: string) {
      const file = indexOf(files).get(path);
      if (!file) throw new CommandError("not-found", "File is absent from this exact revision");
      if (file.size > MAX_REVIEW_FILE_BYTES)
        throw new CommandError("conflict", "Review file exceeds the 1 MiB text limit");
      const content = await readRawFile(scope, path, ref);
      if (Buffer.byteLength(content) > MAX_REVIEW_FILE_BYTES || content.includes("\0"))
        throw new CommandError("conflict", "Review requires a bounded text file");
      return content;
    },
  };
}

type SourceReader = ReturnType<typeof createReviewSourceReader>;

function collectFileMatches(
  path: string,
  content: string,
  queryText: string,
  firstLine: number,
  matches: Array<{ path: string; line: number; text: string }>,
  consume: (item: unknown) => boolean,
): number | null {
  const lines = content.split("\n");
  for (let line = firstLine; line < lines.length; line++) {
    const text = lines[line];
    const pos = text ? text.indexOf(queryText) : -1;
    if (pos < 0 || !text) continue;
    const start = Math.max(0, pos - 200);
    const match = { path, line: line + 1, text: text.slice(start, start + 1_000) };
    if (!consume(match)) return line + 1;
    matches.push(match);
  }
  return null;
}

async function executeReviewSearch(
  scope: ReviewScope,
  args: Extract<ReviewCall, { name: "review_search" }>["arguments"],
  inventory: { base: Inventory; candidate: Inventory },
  reader: SourceReader,
) {
  const selected = await reader.revisionFiles(scope, inventory, args.revision);
  const files = selected.files
    .filter((f) => f.path.startsWith(args.pathPrefix))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const batch: Array<{ index: number; file: Inventory[number] }> = [];
  let plannedBytes = 0;
  let scanEnd = args.offset;
  for (let i = args.offset; i < Math.min(files.length, args.offset + 200); i++) {
    const file = files[i];
    if (!file) break;
    if (file.size <= MAX_REVIEW_FILE_BYTES) {
      if (plannedBytes + file.size > MAX_REVIEW_FILE_BYTES && i > args.offset) break;
      plannedBytes += file.size;
      batch.push({ index: i, file });
    }
    scanEnd = i + 1;
  }
  const contents = new Map<number, string>();
  await runBounded(batch, 16, async ({ index, file }) => {
    contents.set(index, await reader.readRawFile(scope, file.path, selected.sha));
  });
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const skipped: string[] = [];
  let bytes = 0;
  let nextOffset: number | null = null;
  let nextLine = 1;
  const consume = (item: unknown) => {
    const size = Buffer.byteLength(JSON.stringify(item));
    if (bytes + size > 24_000) {
      if (!bytes) throw new CommandError("conflict", "Search contains an oversized path");
      return false;
    }
    bytes += size;
    return true;
  };
  let index = args.offset;
  for (; index < scanEnd; index++) {
    const file = files[index];
    if (!file) break;
    const content = contents.get(index);
    if (
      content === undefined ||
      file.size > MAX_REVIEW_FILE_BYTES ||
      content.includes("\0") ||
      Buffer.byteLength(content) > MAX_REVIEW_FILE_BYTES
    ) {
      if (!consume(file.path)) break;
      skipped.push(file.path);
      continue;
    }
    const stopLine = collectFileMatches(
      file.path,
      content,
      args.query,
      index === args.offset ? args.startLine - 1 : 0,
      matches,
      consume,
    );
    if (stopLine !== null) {
      nextOffset = index;
      nextLine = stopLine;
      break;
    }
  }
  if (nextOffset === null && index < files.length) nextOffset = index;
  return { revision: args.revision, commit: selected.sha, matches, skipped, nextOffset, nextLine };
}

async function executeReviewSourceTool(
  scope: ReviewScope,
  call: Extract<
    ReviewCall,
    { name: "review_files" | "review_search" | "review_read" | "review_diff" }
  >,
  inventory: { base: Inventory; candidate: Inventory },
  reader: SourceReader,
): Promise<unknown> {
  if (call.name === "review_search")
    return executeReviewSearch(scope, call.arguments, inventory, reader);
  if (call.name === "review_files") {
    const comparison = await reader.revisionFiles(scope, inventory, call.arguments.comparison);
    const after = reader.indexOf(inventory.candidate);
    const files = [...new Set([...comparison.byPath.keys(), ...after.keys()])]
      .sort()
      .map((path) => ({
        path,
        base: comparison.byPath.get(path) ?? null,
        candidate: after.get(path) ?? null,
        changed: comparison.byPath.get(path)?.sha !== after.get(path)?.sha,
      }))
      .filter((f) => !call.arguments.changedOnly || f.changed);
    const page: typeof files = [];
    let bytes = 256;
    for (const file of files.slice(call.arguments.offset, call.arguments.offset + 200)) {
      const size = Buffer.byteLength(JSON.stringify(file)) + 1;
      if (bytes + size > 30_000) {
        if (!page.length)
          throw new CommandError("conflict", "Review inventory contains an oversized path");
        break;
      }
      page.push(file);
      bytes += size;
    }
    return {
      commit: scope.commitSHA,
      base: comparison.sha,
      files: page,
      nextOffset:
        call.arguments.offset + page.length < files.length
          ? call.arguments.offset + page.length
          : null,
    };
  }
  if (call.name === "review_read") {
    const { path, revision, startLine, lines } = call.arguments;
    const selected = await reader.revisionFiles(scope, inventory, revision);
    const all = (await reader.readSource(scope, selected.files, path, selected.sha)).split("\n");
    return {
      path,
      revision,
      commit: selected.sha,
      totalLines: all.length,
      text: all
        .slice(startLine - 1, startLine - 1 + lines)
        .map((line, idx) => `${startLine + idx}: ${line}`)
        .join("\n"),
    };
  }
  const { path, comparison } = call.arguments;
  const beforeRev = await reader.revisionFiles(scope, inventory, comparison);
  const beforeFile = beforeRev.byPath.get(path);
  const candidateFile = reader.indexOf(inventory.candidate).get(path);
  if (!beforeFile && !candidateFile)
    throw new CommandError("not-found", "File is absent from the review");
  const [before, after] = await Promise.all([
    beforeFile ? reader.readSource(scope, beforeRev.files, path, beforeRev.sha) : "",
    candidateFile ? reader.readSource(scope, inventory.candidate, path, scope.commitSHA) : "",
  ]);
  return createTwoFilesPatch(
    `base/${path}`,
    `candidate/${path}`,
    before,
    after,
    beforeRev.sha,
    scope.commitSHA,
    {
      context: 4,
    },
  );
}

function applyScenarioCall(
  scenarios: ReviewScenarioRow[],
  call: Extract<ReviewCall, { name: "review_scenario" | "review_scenario_result" }>,
  maxCriteria: number,
  now: string,
): ReviewScenarioRow[] {
  if (call.name === "review_scenario") {
    const args = call.arguments;
    if (scenarios.length >= 64 || args.criterion > maxCriteria)
      throw new CommandError("conflict", "Use an approved criterion and at most 64 cases");
    if (scenarios.some((item) => item["id"] === args.id))
      throw new CommandError("conflict", "Case ID is already used in this review");
    return [
      ...scenarios,
      {
        id: args.id,
        ordinal: scenarios.length + 1,
        title: args.title,
        category: args.category,
        observationKind: args.observationKind,
        criterion: args.criterion,
        expected: args.expected,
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
  const index = scenarios.findIndex((item) => item["id"] === call.arguments.id);
  const scenario = index === -1 ? undefined : scenarios[index];
  if (!scenario || scenario["endedAt"] != null || scenario["state"] !== "active")
    throw new CommandError("conflict", "Case is not currently active");
  return scenarios.map((item, pos) =>
    pos === index
      ? {
          ...item,
          state: "completed",
          status: call.arguments.status,
          endedAt: now,
          observed: call.arguments.observed,
        }
      : item,
  );
}

export function createCandidateReviewController(
  database: ReturnType<typeof createDatabase>,
  forgeOrOptions?: ReviewForgeClient | { forge?: ReviewForgeClient },
) {
  const turns = createAgentTurnStore(database);
  const forge =
    forgeOrOptions && "listFiles" in forgeOrOptions ? forgeOrOptions : forgeOrOptions?.forge;
  const sourceReader = createReviewSourceReader(forge);

  const authorized = <T>(turnID: string, use: (tx: DbExecutor, scope: ReviewScope) => Promise<T>) =>
    database.db.transaction(async (tx) => {
      const [row] = await tx.execute<ReviewScope>(query`
        SELECT review.review_id AS id,review.change_id AS "changeID",review.commit_sha AS "commitSHA",
          review.review_base_sha AS "baseSHA",project.repository_url AS "repositoryURL",review.review_result AS result,
          turn.coding_runtime_attempt_id AS "attemptID", focus.commit_sha AS "previousSHA",
          jsonb_array_length(revision.canonical_content::jsonb->'acceptanceCriteria') AS criteria
        FROM kabiro.verification review
        JOIN kabiro.change change ON change.id=review.change_id
        LEFT JOIN kabiro.verification focus ON focus.id=review.review_focus_id AND focus.change_id=change.id
        JOIN kabiro.project project ON project.id=change.project_id
        JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id
        JOIN kabiro.ticket_revision revision ON revision.id=ticket.approved_requirement_revision_id AND revision.kind='requirement'
        JOIN kabiro.agent_turn turn ON turn.id=review.review_turn_id
        WHERE review.review_turn_id=${turnID} AND review.review_state IN ('pending','running')
          AND turn.state IN ('dispatching','running')
          AND change.session_active_turn_id=turn.id`);
      if (!row) throw new CommandError("conflict", "Independent review authority changed");
      return use(tx, row);
    });

  async function saveReport(turnID: string, scope: ReviewScope, result: CandidateReviewResult) {
    if (
      result.criteria.length !== scope.criteria ||
      result.criteria.some((item) => item.criterion > scope.criteria)
    )
      throw new CommandError(
        "conflict",
        "Review must cover every approved acceptance criterion exactly once",
      );
    await authorized(turnID, async (db, current) => {
      if (current.result) {
        if (JSON.stringify(current.result) !== JSON.stringify(result)) {
          const [same] = await db
            .select({ id: verification.reviewId })
            .from(verification)
            .where(
              and(
                eq(verification.reviewId, current.id),
                query`${verification.reviewResult}=${JSON.stringify(result)}::text::jsonb`,
              ),
            );
          if (!same) throw new CommandError("conflict", "The immutable review report changed");
        }
        return;
      }
      const [saved] = await db
        .update(verification)
        .set({ reviewResult: result })
        .where(and(eq(verification.reviewId, current.id), isNull(verification.reviewResult)))
        .returning({ changeId: verification.changeId });
      if (saved) await notifyChangeById(db, saved.changeId);
    });
  }

  return {
    tools: async (turnID: string) =>
      (await turns.get(turnID))?.command.kind === "change-review"
        ? candidateReviewToolCatalogue
        : [],

    async observeBrowser(turnID: string, _call: BuildBrowserCall, result: BuildBrowserResult) {
      const turn = await turns.get(turnID);
      if (turn?.authority.mode !== "build" || !turn.authority.review || result.isError) return;
      const context = result.structuredContent;
      if (
        !context ||
        context.headCommit !== turn.authority.review.commitSha ||
        context.workingTreeModified
      )
        throw new CommandError(
          "conflict",
          "App observation does not match the clean reviewed commit. This review remains unverified.",
        );
      const offsetMs = context.recordingTimeMs;
      if (typeof offsetMs !== "number" || !Number.isFinite(offsetMs) || !context.sessionId) return;
      await authorized(turnID, async (tx, current) => {
        const [review] = await tx
          .select({ scenarios: verification.reviewScenarios })
          .from(verification)
          .where(eq(verification.reviewId, current.id));
        const rows = asScenarioRows(review?.scenarios);
        const activeIdx = rows.findIndex(
          (item) => item["state"] === "active" && item["mediaStartedMs"] == null,
        );
        if (activeIdx === -1) return;
        await tx
          .update(verification)
          .set({
            reviewScenarios: rows.map((item, pos) =>
              pos === activeIdx
                ? {
                    ...item,
                    mediaStartedMs: Math.max(0, Math.round(offsetMs)),
                    mediaSessionId: context.sessionId,
                  }
                : item,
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
          const [review] = await tx
            .select({
              state: verification.reviewState,
              result: verification.reviewResult,
              scenarios: verification.reviewScenarios,
            })
            .from(verification)
            .where(eq(verification.reviewId, current.id));
          if (
            !review ||
            review.result !== null ||
            !["pending", "running"].includes(review.state ?? "")
          )
            throw new CommandError(
              "conflict",
              "Review scenario intent and completed outcome are immutable",
            );
          await tx
            .update(verification)
            .set({
              reviewScenarios: applyScenarioCall(
                asScenarioRows(review.scenarios),
                call,
                current.criteria,
                new Date().toISOString(),
              ),
            })
            .where(eq(verification.reviewId, current.id));
          await notifyChangeById(tx, current.changeID);
        });
        return formatReviewTextResult(
          "Case recorded. Continue with the actual observations; do not replay App actions.",
        );
      }
      const scope = await authorized(turnID, async (_sql, current) => current);
      if (call.name === "review_report") {
        await saveReport(turnID, scope, call.arguments);
        return formatReviewTextResult(
          "Review report recorded. End with a brief ordinary summary. Kabiro still requires native settlement, exact checks and human Delivery approval.",
        );
      }
      if (scope.result) throw new CommandError("conflict", "Review report is already recorded");
      return formatReviewTextResult(
        await executeReviewSourceTool(
          scope,
          call,
          await sourceReader.inventories(scope),
          sourceReader,
        ),
      );
    },
  };
}
