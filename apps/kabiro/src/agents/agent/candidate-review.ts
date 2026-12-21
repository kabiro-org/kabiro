import { createTwoFilesPatch } from "diff";
import { and, desc, eq, inArray, isNull, ne, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { project, ticket, ticketRevision, verification } from "#db/schema";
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
import { activeRuns } from "../active-runs";
import { truncateUtf8 } from "./message-projection";

type Inventory = Array<{ path: string; sha: string; size: number }>;
type ScenarioRow = Record<string, unknown>;
type StaticMeta = {
  verificationID: string;
  repositoryURL: string;
  criteria: number;
  previousSHA: string | null;
};
type ReviewScope = StaticMeta & {
  id: string;
  ticketID: string;
  commitSHA: string;
  baseSHA: string;
  result: unknown;
  scenarios: ScenarioRow[];
};
type ReviewCall = ReturnType<typeof candidateReviewCallInput.parse>;

const MAX_FILE_BYTES = 1_048_576;
const AUTH_CHANGED = "Independent review authority changed";
const asRows = (v: unknown): ScenarioRow[] => (Array.isArray(v) ? (v as ScenarioRow[]) : []);

const formatText = (value: unknown): BuildBrowserResult => ({
  content: [
    {
      type: "text",
      text: truncateUtf8(
        typeof value === "string" ? value : JSON.stringify(value),
        32_000,
        "\n[Truncated. Read a smaller line range.]",
      ),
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

export function createCandidateReviewController(
  database: ReturnType<typeof createDatabase>,
  forge?: ReturnType<typeof createForgejoClient>,
) {
  const metaCache = new Map<string, StaticMeta>();
  const treeCache = new Map<string, { files: Inventory; byPath: Map<string, Inventory[number]> }>();
  const reqForge = () => {
    if (!forge) throw new CommandError("unavailable", "Review repository reader is not configured");
    return forge;
  };
  const repoOf = (scope: ReviewScope) =>
    forgeRepositoryFromURL(
      scope.repositoryURL,
      () => new Error("Review repository is not the configured Project forge"),
    );
  const listRev = async (scope: ReviewScope, rev: string) => {
    const map: Record<string, string | null> = {
      candidate: scope.commitSHA,
      base: scope.baseSHA,
      previous: scope.previousSHA,
    };
    const sha = rev in map ? map[rev] : rev;
    if (!sha) throw new CommandError("conflict", "This review has no previous candidate");
    const repo = repoOf(scope);
    const cacheKey = `${repo.owner}/${repo.name}@${sha}`;
    let cached = treeCache.get(cacheKey);
    if (cached) {
      treeCache.delete(cacheKey);
      treeCache.set(cacheKey, cached);
    } else {
      const files: Inventory = await reqForge().listFiles(repo, sha);
      cached = { files, byPath: new Map(files.map((f) => [f.path, f])) };
      if (treeCache.size >= 64) {
        const oldest = treeCache.keys().next().value;
        if (oldest !== undefined) treeCache.delete(oldest);
      }
      treeCache.set(cacheKey, cached);
    }
    return { sha, files: cached.files, byPath: cached.byPath };
  };
  const readSource = async (
    scope: ReviewScope,
    byPath: ReadonlyMap<string, Inventory[number]>,
    path: string,
    sha: string,
  ) => {
    const file = byPath.get(path);
    if (!file) throw new CommandError("not-found", "File is absent from this exact revision");
    if (file.size > MAX_FILE_BYTES)
      throw new CommandError("conflict", "Review file exceeds the 1 MiB text limit");
    const content = await reqForge().getFile(repoOf(scope), path, sha);
    if (Buffer.byteLength(content) > MAX_FILE_BYTES || content.includes("\0"))
      throw new CommandError("conflict", "Review requires a bounded text file");
    return content;
  };

  function scanLines(
    path: string,
    content: string,
    q: string,
    firstLine: number,
    out: Array<{ path: string; line: number; text: string }>,
  ) {
    const lines = content.split("\n");
    for (let ln = firstLine; ln < lines.length && out.length < 100; ln++) {
      const text = lines[ln];
      const pos = text ? text.indexOf(q) : -1;
      if (pos < 0 || !text) continue;
      const start = Math.max(0, pos - 200);
      out.push({ path, line: ln + 1, text: text.slice(start, start + 1_000) });
    }
  }

  async function searchSource(
    scope: ReviewScope,
    {
      revision,
      pathPrefix,
      offset,
      startLine,
      query: q,
    }: Extract<ReviewCall, { name: "review_search" }>["arguments"],
  ) {
    const [rev, repo] = [await listRev(scope, revision), repoOf(scope)];
    const files = rev.files
      .filter((f) => f.path.startsWith(pathPrefix))
      .sort((a, b) => a.path.localeCompare(b.path));
    const slice = files.slice(offset, offset + 10);
    const [matches, skipped]: [Array<{ path: string; line: number; text: string }>, string[]] = [
      [],
      [],
    ];
    const fetched: Array<string | null> = new Array(slice.length).fill(null);
    await runBounded(slice, 8, async (f, i) => {
      if (f.size <= MAX_FILE_BYTES) fetched[i] = await reqForge().getFile(repo, f.path, rev.sha);
    });
    for (let i = 0; i < slice.length && matches.length < 100; i++) {
      const f = slice[i];
      if (!f) break;
      const content = fetched[i];
      if (content === null || content === undefined || content.includes("\0")) skipped.push(f.path);
      else scanLines(f.path, content, q, i === 0 ? startLine - 1 : 0, matches);
    }
    return {
      revision,
      commit: rev.sha,
      matches,
      skipped,
      nextOffset: offset + slice.length < files.length ? offset + slice.length : null,
      nextLine: 1,
    };
  }

  async function runSourceTool(
    scope: ReviewScope,
    call: Extract<
      ReviewCall,
      { name: "review_files" | "review_search" | "review_read" | "review_diff" }
    >,
  ): Promise<unknown> {
    if (call.name === "review_search") return searchSource(scope, call.arguments);
    if (call.name === "review_read") {
      const { path, revision, startLine, lines } = call.arguments;
      const rev = await listRev(scope, revision);
      const all = (await readSource(scope, rev.byPath, path, rev.sha)).split("\n");
      return {
        path,
        revision,
        commit: rev.sha,
        totalLines: all.length,
        text: all
          .slice(startLine - 1, startLine - 1 + lines)
          .map((l, i) => `${startLine + i}: ${l}`)
          .join("\n"),
      };
    }
    const [comp, cand] = await Promise.all([
      listRev(scope, call.arguments.comparison),
      listRev(scope, "candidate"),
    ]);
    if (call.name === "review_diff") {
      const p = call.arguments.path;
      const [bFile, cFile] = [comp.byPath.get(p), cand.byPath.get(p)];
      if (!bFile && !cFile) throw new CommandError("not-found", "File is absent from the review");
      const [before, after] = await Promise.all([
        bFile ? readSource(scope, comp.byPath, p, comp.sha) : "",
        cFile ? readSource(scope, cand.byPath, p, cand.sha) : "",
      ]);
      return createTwoFilesPatch(`base/${p}`, `candidate/${p}`, before, after, comp.sha, cand.sha, {
        context: 4,
      });
    }
    const files = [...new Set([...comp.byPath.keys(), ...cand.byPath.keys()])]
      .sort()
      .map((path) => ({
        path,
        base: comp.byPath.get(path) ?? null,
        candidate: cand.byPath.get(path) ?? null,
        changed: comp.byPath.get(path)?.sha !== cand.byPath.get(path)?.sha,
      }))
      .filter((f) => !call.arguments.changedOnly || f.changed);
    const page = files.slice(call.arguments.offset, call.arguments.offset + 200);
    return {
      commit: scope.commitSHA,
      base: comp.sha,
      files: page,
      nextOffset:
        call.arguments.offset + page.length < files.length
          ? call.arguments.offset + page.length
          : null,
    };
  }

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
    return {
      ticketId: run.ticketId,
      reviewId: run.reviewId,
      commitSha: run.commitSha,
      baseSha: run.baseSha,
    };
  }

  async function loadScopeIn(
    db: DbExecutor,
    run: ReturnType<typeof requireActiveReview>,
  ): Promise<ReviewScope> {
    const [row] = await db
      .select({
        verificationID: verification.id,
        result: verification.reviewResult,
        scenarios: verification.reviewScenarios,
      })
      .from(verification)
      .where(
        and(
          eq(verification.reviewId, run.reviewId),
          eq(verification.ticketId, run.ticketId),
          inArray(verification.reviewState, ["pending", "running"]),
        ),
      )
      .limit(1);
    if (!row) throw new CommandError("conflict", AUTH_CHANGED);
    let meta = metaCache.get(run.reviewId);
    if (!meta) {
      const [[staticRow], [prev]] = await Promise.all([
        db
          .select({
            repositoryURL: project.repositoryUrl,
            criteria: query<number>`jsonb_array_length(${ticketRevision.canonicalContent}::jsonb->'acceptanceCriteria')`,
          })
          .from(ticket)
          .innerJoin(project, eq(project.id, ticket.projectId))
          .innerJoin(
            ticketRevision,
            and(
              eq(ticketRevision.id, ticket.approvedRequirementRevisionId),
              eq(ticketRevision.kind, "requirement"),
            ),
          )
          .where(eq(ticket.id, run.ticketId))
          .limit(1),
        db
          .select({ commitSha: verification.commitSha })
          .from(verification)
          .where(
            and(
              eq(verification.ticketId, run.ticketId),
              ne(verification.id, row.verificationID),
              inArray(verification.reviewState, ["passed", "changes-requested"]),
            ),
          )
          .orderBy(desc(verification.createdAt))
          .limit(1),
      ]);
      if (!staticRow) throw new CommandError("conflict", AUTH_CHANGED);
      meta = {
        verificationID: row.verificationID,
        repositoryURL: staticRow.repositoryURL,
        criteria: Number(staticRow.criteria),
        previousSHA: prev?.commitSha ?? null,
      };
      if (metaCache.size >= 64) metaCache.delete(metaCache.keys().next().value as string);
      metaCache.set(run.reviewId, meta);
    }
    return {
      ...meta,
      id: run.reviewId,
      ticketID: run.ticketId,
      commitSHA: run.commitSha,
      baseSHA: run.baseSha,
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
      activeRuns.get(turnID)?.kind === "review" ? candidateReviewToolCatalogue : [],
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
      if (call.name === "review_report") {
        await authorized(turnID, (tx, current) => saveReportIn(tx, current, call.arguments));
        return formatText(
          "Review report recorded. End with a brief ordinary summary. Kabiro still requires native settlement, exact checks and human Delivery approval.",
        );
      }
      const scope = await loadScopeIn(database.db, requireActiveReview(turnID));
      if (scope.result) throw new CommandError("conflict", "Review report is already recorded");
      return formatText(await runSourceTool(scope, call));
    },
  };
}
