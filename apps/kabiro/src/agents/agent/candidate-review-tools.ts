import { createTwoFilesPatch } from "diff";
import type { createDatabase } from "#db/client";
import type { BuildBrowserResult } from "#domain/agent-execution";
import { type candidateReviewCallInput, candidateReviewToolCatalogue } from "#domain/review";
import type { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { CommandError } from "../../shared/command-error";

export type Database = ReturnType<typeof createDatabase>;
export type ReviewForgeClient = ReturnType<typeof createForgejoClient>;
export type ReviewCall = ReturnType<typeof candidateReviewCallInput.parse>;

export type ReviewPhase =
  | { kind: "primary" }
  | { kind: "finding-check"; findingSourceID: string; focusReviewID: string | null };

export type FindingCheckReviewPhase = Extract<ReviewPhase, { kind: "finding-check" }>;

export type RawReviewScopeRow = {
  id: string;
  changeID: string;
  commitSHA: string;
  baseSHA: string;
  repositoryURL: string;
  criteria: number;
  result: unknown;
  findingSourceID: string | null;
  focusReviewID?: string | null;
  proposal: unknown;
  previousSHA: string | null;
  focusNeedsApp: boolean;
  attemptID: string;
  evidence: Array<Record<string, unknown>>;
};

export type ReviewScope = Omit<RawReviewScopeRow, "findingSourceID" | "focusReviewID"> & {
  phase: ReviewPhase;
};

export type Inventory = Array<{ path: string; sha: string; size: number }>;

export type ReviewScenarioRow = {
  id: string;
  criterion: number;
  category: "normal" | "error" | "boundary";
  status: "passed" | "failed" | "unverified" | null;
  observationKind: "app" | "source" | null;
};

type ReviewForgeBinding = {
  apiURL: string;
  publicURL: string | undefined;
  owner: string;
};

const PRIMARY_ONLY_TOOLS = new Set<string>([
  "review_report",
  "review_scenario",
  "review_scenario_result",
]);
const FINDING_CHECK_ONLY_TOOLS = new Set<string>(["review_finding_report"]);

export function deriveReviewPhase(
  findingSourceID: string | null | undefined,
  focusReviewID: string | null | undefined = null,
): ReviewPhase {
  return findingSourceID
    ? { kind: "finding-check", findingSourceID, focusReviewID: focusReviewID ?? null }
    : { kind: "primary" };
}

export function isToolAllowedInPhase(phase: ReviewPhase, toolName: string): boolean {
  return phase.kind === "primary"
    ? !FINDING_CHECK_ONLY_TOOLS.has(toolName)
    : !PRIMARY_ONLY_TOOLS.has(toolName);
}

export function toolsForReviewPhase(phase: ReviewPhase) {
  return candidateReviewToolCatalogue.filter((tool) => isToolAllowedInPhase(phase, tool.name));
}

export function actualAppObservation(item: Record<string, unknown>) {
  return item["kind"] === "browser" && item["call"] !== "browser_http_observations";
}

export function isCandidateSourceObservation(item: Record<string, unknown>) {
  return item["kind"] === "source" && (item["revision"] === "candidate" || item["diff"] === true);
}

export function hasCaseObservation(
  evidence: ReviewScope["evidence"],
  id: string,
  kind: "app" | "source",
) {
  return evidence.some(
    (item) =>
      item["scenarioId"] === id &&
      (kind === "app" ? actualAppObservation(item) : isCandidateSourceObservation(item)),
  );
}

export function formatReviewTextResult(value: unknown): BuildBrowserResult {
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

// Revision-scoped caches hold source only, never authority or review verdicts.
// In-flight reads coalesce; rejected reads can be retried.
export function createBoundedReviewCache() {
  const cache = new Map<string, { promise: Promise<unknown>; bytes: number }>();
  let cacheBytes = 0;

  function forget(key: string) {
    cacheBytes -= cache.get(key)?.bytes ?? 0;
    cache.delete(key);
  }

  function forgetOldest() {
    const key = cache.keys().next().value;
    if (key === undefined) return false;
    forget(key);
    return true;
  }

  return async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const old = cache.get(key);
    if (old) return old.promise as Promise<T>;
    if (cache.size >= 256) forgetOldest();
    const entry = { promise: Promise.resolve<unknown>(undefined), bytes: 0 };
    entry.promise = load()
      .then((value) => {
        if (cache.get(key) === entry) {
          entry.bytes = Buffer.byteLength(
            typeof value === "string" ? value : JSON.stringify(value),
          );
          cacheBytes += entry.bytes;
          while (cacheBytes > 8 * 1_048_576) {
            if (!forgetOldest()) break;
          }
        }
        return value;
      })
      .catch((cause) => {
        if (cache.get(key) === entry) forget(key);
        throw cause;
      });
    cache.set(key, entry);
    return entry.promise as Promise<T>;
  };
}

type ReviewCache = ReturnType<typeof createBoundedReviewCache>;

type ReviewSourceCall = Extract<
  ReviewCall,
  { name: "review_files" | "review_search" | "review_read" | "review_diff" }
>;

type ReviewInventories = { base: Inventory; candidate: Inventory };

export function createReviewSourceReader(
  forge: ReviewForgeClient,
  binding: ReviewForgeBinding,
  cached: ReviewCache,
) {
  function repository(scope: ReviewScope) {
    return boundForgeRepositoryFromURL(
      scope.repositoryURL,
      binding,
      () => new Error("Review repository is not the configured Project forge"),
    );
  }

  async function inventories(scope: ReviewScope): Promise<ReviewInventories> {
    const repo = repository(scope);
    const [base, candidate] = await Promise.all([
      cached(`inventory:${scope.repositoryURL}:${scope.baseSHA}`, () =>
        forge.listFiles(repo, scope.baseSHA),
      ),
      cached(`inventory:${scope.repositoryURL}:${scope.commitSHA}`, () =>
        forge.listFiles(repo, scope.commitSHA),
      ),
    ]);
    return { base, candidate };
  }

  async function revisionFiles(scope: ReviewScope, inventory: ReviewInventories, revision: string) {
    if (revision === "candidate" || revision === "base") {
      return {
        files: inventory[revision],
        sha: revision === "base" ? scope.baseSHA : scope.commitSHA,
      };
    }
    const sha = revision === "previous" ? scope.previousSHA : revision;
    if (!sha) throw new CommandError("conflict", "This review has no previous candidate");
    return {
      sha,
      files: await cached(`inventory:${scope.repositoryURL}:${sha}`, () =>
        forge.listFiles(repository(scope), sha),
      ),
    };
  }

  async function readRawFile(scope: ReviewScope, path: string, ref: string) {
    return cached(`file:${scope.repositoryURL}:${ref}:${path}`, () =>
      forge.getFile(repository(scope), path, ref),
    );
  }

  async function readSource(scope: ReviewScope, files: Inventory, path: string, ref: string) {
    const file = files.find((item) => item.path === path);
    if (!file) throw new CommandError("not-found", "File is absent from this exact revision");
    if (file.size > 1_048_576) {
      throw new CommandError("conflict", "Review file exceeds the 1 MiB text limit");
    }
    const content = await readRawFile(scope, path, ref);
    if (Buffer.byteLength(content) > 1_048_576 || content.includes("\0")) {
      throw new CommandError("conflict", "Review requires a bounded text file");
    }
    return content;
  }

  return { inventories, revisionFiles, readRawFile, readSource };
}

type ReviewSourceReader = ReturnType<typeof createReviewSourceReader>;

type ReviewSourceOutput = { output: unknown; observation: Record<string, unknown> };

async function executeReviewFilesTool(
  scope: ReviewScope,
  call: Extract<ReviewSourceCall, { name: "review_files" }>,
  inventory: ReviewInventories,
  reader: ReviewSourceReader,
): Promise<ReviewSourceOutput> {
  const comparison = await reader.revisionFiles(scope, inventory, call.arguments.comparison);
  const before = new Map(comparison.files.map((file) => [file.path, file]));
  const after = new Map(inventory.candidate.map((file) => [file.path, file]));
  const files = [...new Set([...before.keys(), ...after.keys()])]
    .sort()
    .map((path) => ({
      path,
      base: before.get(path) ?? null,
      candidate: after.get(path) ?? null,
      changed: before.get(path)?.sha !== after.get(path)?.sha,
    }))
    .filter((file) => !call.arguments.changedOnly || file.changed);
  const page: typeof files = [];
  let bytes = 256;
  for (const file of files.slice(call.arguments.offset, call.arguments.offset + 200)) {
    const size = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (bytes + size > 30_000) {
      if (!page.length) {
        throw new CommandError("conflict", "Review inventory contains an oversized path");
      }
      break;
    }
    page.push(file);
    bytes += size;
  }
  return {
    output: {
      commit: scope.commitSHA,
      base: comparison.sha,
      files: page,
      nextOffset:
        call.arguments.offset + page.length < files.length
          ? call.arguments.offset + page.length
          : null,
    },
    observation: {
      kind: "inventory",
      changedOnly: call.arguments.changedOnly,
      offset: call.arguments.offset,
    },
  };
}

type SearchState = {
  matches: Array<{ path: string; line: number; text: string }>;
  skipped: string[];
  bytes: number;
  nextOffset: number | null;
  nextLine: number;
};

function appendSearchMatches(
  state: SearchState,
  filePath: string,
  content: string,
  query: string,
  firstLine: number,
  fileIndex: number,
) {
  const lines = content.split("\n");
  for (let line = firstLine; line < lines.length; line++) {
    const text = lines[line];
    if (text === undefined) continue;
    const position = text.indexOf(query);
    if (position < 0) continue;
    const start = Math.max(0, position - 200);
    const match = {
      path: filePath,
      line: line + 1,
      text: text.slice(start, start + 1_000),
    };
    const size = Buffer.byteLength(JSON.stringify(match));
    if (state.bytes + size > 24_000) {
      if (!state.bytes) throw new CommandError("conflict", "Search contains an oversized path");
      state.nextOffset = fileIndex;
      state.nextLine = line + 1;
      return false;
    }
    state.matches.push(match);
    state.bytes += size;
  }
  return true;
}

async function executeReviewSearchTool(
  scope: ReviewScope,
  call: Extract<ReviewSourceCall, { name: "review_search" }>,
  inventory: ReviewInventories,
  reader: ReviewSourceReader,
): Promise<ReviewSourceOutput> {
  const { query, revision, pathPrefix, offset, startLine } = call.arguments;
  const selected = await reader.revisionFiles(scope, inventory, revision);
  const files = selected.files
    .filter((file) => file.path.startsWith(pathPrefix))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const state: SearchState = {
    matches: [],
    skipped: [],
    bytes: 0,
    nextOffset: null,
    nextLine: 1,
  };
  let readBytes = 0;
  let index = offset;
  function skip(path: string) {
    const size = Buffer.byteLength(JSON.stringify(path));
    if (state.bytes + size > 24_000) {
      if (!state.bytes) throw new CommandError("conflict", "Search contains an oversized path");
      return false;
    }
    state.skipped.push(path);
    state.bytes += size;
    return true;
  }
  for (; index < Math.min(files.length, offset + 200); index++) {
    const file = files[index];
    if (!file) break;
    if (file.size > 1_048_576) {
      if (!skip(file.path)) break;
      continue;
    }
    if (readBytes + file.size > 1_048_576 && index > offset) break;
    const content = await reader.readRawFile(scope, file.path, selected.sha);
    readBytes += Buffer.byteLength(content);
    if (content.includes("\0") || Buffer.byteLength(content) > 1_048_576) {
      if (!skip(file.path)) break;
      continue;
    }
    const firstLine = index === offset ? startLine - 1 : 0;
    if (!appendSearchMatches(state, file.path, content, query, firstLine, index)) break;
  }
  if (state.nextOffset === null && index < files.length) state.nextOffset = index;
  return {
    output: {
      revision,
      commit: selected.sha,
      matches: state.matches,
      skipped: state.skipped,
      nextOffset: state.nextOffset,
      nextLine: state.nextLine,
    },
    observation: {
      kind: state.matches.length ? "source" : "search",
      revision: selected.sha === scope.commitSHA ? "candidate" : revision,
      sourceCommit: selected.sha,
      search: query,
      pathPrefix,
      offset,
      startLine,
      paths: state.matches.map((match) => match.path),
    },
  };
}

async function executeReviewReadTool(
  scope: ReviewScope,
  call: Extract<ReviewSourceCall, { name: "review_read" }>,
  inventory: ReviewInventories,
  reader: ReviewSourceReader,
): Promise<ReviewSourceOutput> {
  const { path, revision, startLine, lines } = call.arguments;
  const selected = await reader.revisionFiles(scope, inventory, revision);
  const content = await reader.readSource(scope, selected.files, path, selected.sha);
  const all = content.split("\n");
  return {
    output: {
      path,
      revision,
      commit: selected.sha,
      totalLines: all.length,
      text: all
        .slice(startLine - 1, startLine - 1 + lines)
        .map((line, idx) => `${startLine + idx}: ${line}`)
        .join("\n"),
    },
    observation: {
      kind: "source",
      path,
      revision: selected.sha === scope.commitSHA ? "candidate" : revision,
      sourceCommit: selected.sha,
      startLine,
      lines,
    },
  };
}

async function executeReviewDiffTool(
  scope: ReviewScope,
  call: Extract<ReviewSourceCall, { name: "review_diff" }>,
  inventory: ReviewInventories,
  reader: ReviewSourceReader,
): Promise<ReviewSourceOutput> {
  const { path, comparison } = call.arguments;
  const beforeRevision = await reader.revisionFiles(scope, inventory, comparison);
  const beforeFile = beforeRevision.files.find((file) => file.path === path);
  const candidateFile = inventory.candidate.find((file) => file.path === path);
  if (!beforeFile && !candidateFile) {
    throw new CommandError("not-found", "File is absent from the review");
  }
  const before = beforeFile
    ? await reader.readSource(scope, beforeRevision.files, path, beforeRevision.sha)
    : "";
  const after = candidateFile
    ? await reader.readSource(scope, inventory.candidate, path, scope.commitSHA)
    : "";
  return {
    output: createTwoFilesPatch(
      `base/${path}`,
      `candidate/${path}`,
      before,
      after,
      beforeRevision.sha,
      scope.commitSHA,
      { context: 4 },
    ),
    observation: { kind: "source", path, diff: true, comparison },
  };
}

export function executeReviewSourceTool(
  scope: ReviewScope,
  call: ReviewSourceCall,
  inventory: ReviewInventories,
  reader: ReviewSourceReader,
): Promise<ReviewSourceOutput> {
  if (call.name === "review_files") return executeReviewFilesTool(scope, call, inventory, reader);
  if (call.name === "review_search") return executeReviewSearchTool(scope, call, inventory, reader);
  if (call.name === "review_read") return executeReviewReadTool(scope, call, inventory, reader);
  return executeReviewDiffTool(scope, call, inventory, reader);
}
