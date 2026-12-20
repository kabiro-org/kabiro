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

type ReviewForgeClient = ReturnType<typeof createForgejoClient>;
type Inventory = Array<{ path: string; sha: string; size: number }>;
type ReviewScope = {
  id: string;
  ticketID: string;
  commitSHA: string;
  baseSHA: string;
  repositoryURL: string;
  criteria: number;
  result: unknown;
  previousSHA: string | null;
  attemptID: string;
};
type ReviewCall = ReturnType<typeof candidateReviewCallInput.parse>;
type ScenarioRow = Record<string, unknown>;

const MAX_FILE_BYTES = 1_048_576;
const asRows = (v: unknown): ScenarioRow[] => (Array.isArray(v) ? (v as ScenarioRow[]) : []);

function formatText(value: unknown): BuildBrowserResult {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const bytes = Buffer.from(text);
  if (bytes.length <= 32_000) return { content: [{ type: "text", text }] };
  let end = 32_000;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return {
    content: [
      {
        type: "text",
        text: `${bytes.subarray(0, end).toString()}\n[Truncated. Read a smaller line range.]`,
      },
    ],
  };
}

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
        id: a.id,
        ordinal: rows.length + 1,
        title: a.title,
        category: a.category,
        observationKind: a.observationKind,
        criterion: a.criterion,
        expected: a.expected,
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
  forgeOrOptions?: ReviewForgeClient | { forge?: ReviewForgeClient },
) {
  const forge =
    forgeOrOptions && "listFiles" in forgeOrOptions ? forgeOrOptions : forgeOrOptions?.forge;
  const reqForge = () => {
    if (!forge) throw new CommandError("unavailable", "Review repository reader is not configured");
    return forge;
  };
  const repoOf = (scope: ReviewScope) =>
    forgeRepositoryFromURL(
      scope.repositoryURL,
      () => new Error("Review repository is not the configured Project forge"),
    );
  const revSha = (scope: ReviewScope, rev: string) => {
    if (rev === "candidate") return scope.commitSHA;
    if (rev === "base") return scope.baseSHA;
    const sha = rev === "previous" ? scope.previousSHA : rev;
    if (!sha) throw new CommandError("conflict", "This review has no previous candidate");
    return sha;
  };
  const listRev = async (scope: ReviewScope, rev: string) => {
    const sha = revSha(scope, rev);
    const files: Inventory = await reqForge().listFiles(repoOf(scope), sha);
    return { sha, files, byPath: new Map(files.map((f) => [f.path, f])) };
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

  function matchLines(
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
    args: Extract<ReviewCall, { name: "review_search" }>["arguments"],
  ) {
    const { revision, pathPrefix, offset, startLine, query: q } = args;
    const rev = await listRev(scope, revision);
    const files = rev.files
      .filter((f) => f.path.startsWith(pathPrefix))
      .sort((a, b) => a.path.localeCompare(b.path));
    const slice = files.slice(offset, offset + 40);
    const matches: Array<{ path: string; line: number; text: string }> = [];
    const skipped: string[] = [];
    const contents = new Map<string, string>();
    await runBounded(
      slice.filter((f) => f.size <= MAX_FILE_BYTES),
      8,
      async (f) => {
        contents.set(f.path, await reqForge().getFile(repoOf(scope), f.path, rev.sha));
      },
    );
    for (let i = 0; i < slice.length && matches.length < 100; i++) {
      const f = slice[i];
      if (!f) break;
      const content = contents.get(f.path);
      if (!content || content.includes("\0")) skipped.push(f.path);
      else matchLines(f.path, content, q, i === 0 ? startLine - 1 : 0, matches);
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
    if (call.name === "review_diff") {
      const [beforeRev, cand] = await Promise.all([
        listRev(scope, call.arguments.comparison),
        listRev(scope, "candidate"),
      ]);
      const p = call.arguments.path;
      const [bFile, cFile] = [beforeRev.byPath.get(p), cand.byPath.get(p)];
      if (!bFile && !cFile) throw new CommandError("not-found", "File is absent from the review");
      const [before, after] = await Promise.all([
        bFile ? readSource(scope, beforeRev.byPath, p, beforeRev.sha) : "",
        cFile ? readSource(scope, cand.byPath, p, cand.sha) : "",
      ]);
      return createTwoFilesPatch(
        `base/${p}`,
        `candidate/${p}`,
        before,
        after,
        beforeRev.sha,
        cand.sha,
        { context: 4 },
      );
    }
    const [comp, cand] = await Promise.all([
      listRev(scope, call.arguments.comparison),
      listRev(scope, "candidate"),
    ]);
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

  const authorized = <T>(
    turnID: string,
    use: (tx: DbExecutor, scope: ReviewScope) => Promise<T>,
  ) => {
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
      throw new CommandError("conflict", "Independent review authority changed");
    const { ticketId, reviewId, attemptId, commitSha, baseSha } = run;
    return database.db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          verificationID: verification.id,
          result: verification.reviewResult,
          repositoryURL: project.repositoryUrl,
          criteria: query<number>`jsonb_array_length(${ticketRevision.canonicalContent}::jsonb->'acceptanceCriteria')`,
        })
        .from(verification)
        .innerJoin(ticket, eq(ticket.id, verification.ticketId))
        .innerJoin(project, eq(project.id, ticket.projectId))
        .innerJoin(
          ticketRevision,
          and(
            eq(ticketRevision.id, ticket.approvedRequirementRevisionId),
            eq(ticketRevision.kind, "requirement"),
          ),
        )
        .where(
          and(
            eq(verification.reviewId, reviewId),
            eq(verification.ticketId, ticketId),
            inArray(verification.reviewState, ["pending", "running"]),
          ),
        )
        .limit(1);
      if (!row) throw new CommandError("conflict", "Independent review authority changed");
      const [prev] = await tx
        .select({ commitSha: verification.commitSha })
        .from(verification)
        .where(
          and(
            eq(verification.ticketId, ticketId),
            ne(verification.id, row.verificationID),
            inArray(verification.reviewState, ["passed", "changes-requested"]),
          ),
        )
        .orderBy(desc(verification.createdAt))
        .limit(1);
      return use(tx, {
        id: reviewId,
        ticketID: ticketId,
        commitSHA: commitSha,
        baseSHA: baseSha,
        repositoryURL: row.repositoryURL,
        criteria: Number(row.criteria),
        result: row.result,
        previousSHA: prev?.commitSha ?? null,
        attemptID: attemptId,
      });
    });
  };

  async function saveReport(turnID: string, scope: ReviewScope, result: CandidateReviewResult) {
    if (
      result.criteria.length !== scope.criteria ||
      result.criteria.some((i) => i.criterion > scope.criteria)
    )
      throw new CommandError(
        "conflict",
        "Review must cover every approved acceptance criterion exactly once",
      );
    await authorized(turnID, async (db, current) => {
      if (current.result) {
        if (!Bun.deepEquals(current.result, result))
          throw new CommandError("conflict", "The immutable review report changed");
        return;
      }
      const [saved] = await db
        .update(verification)
        .set({ reviewResult: result })
        .where(and(eq(verification.reviewId, current.id), isNull(verification.reviewResult)))
        .returning({ ticketId: verification.ticketId });
      if (saved) await notifyChangeById(db, saved.ticketId);
    });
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
        const [rev] = await tx
          .select({ scenarios: verification.reviewScenarios })
          .from(verification)
          .where(eq(verification.reviewId, current.id));
        const rows = asRows(rev?.scenarios);
        const idx = rows.findIndex((r) => r["state"] === "active" && r["mediaStartedMs"] == null);
        if (idx === -1) return;
        await tx
          .update(verification)
          .set({
            reviewScenarios: rows.map((r, i) =>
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
          const [rev] = await tx
            .select({
              state: verification.reviewState,
              result: verification.reviewResult,
              scenarios: verification.reviewScenarios,
            })
            .from(verification)
            .where(eq(verification.reviewId, current.id));
          if (!rev || rev.result !== null || !["pending", "running"].includes(rev.state ?? ""))
            throw new CommandError(
              "conflict",
              "Review scenario intent and completed outcome are immutable",
            );
          await tx
            .update(verification)
            .set({
              reviewScenarios: applyScenarioCall(
                asRows(rev.scenarios),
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
      const scope = await authorized(turnID, async (_tx, c) => c);
      if (call.name === "review_report") {
        await saveReport(turnID, scope, call.arguments);
        return formatText(
          "Review report recorded. End with a brief ordinary summary. Kabiro still requires native settlement, exact checks and human Delivery approval.",
        );
      }
      if (scope.result) throw new CommandError("conflict", "Review report is already recorded");
      return formatText(await runSourceTool(scope, call));
    },
  };
}
