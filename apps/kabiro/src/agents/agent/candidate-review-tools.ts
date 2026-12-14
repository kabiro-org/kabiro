import { createTwoFilesPatch } from "diff";
import type { createDatabase } from "#db/client";
import type { BuildBrowserResult } from "#domain/agent-execution";
import type { candidateReviewCallInput } from "#domain/review";
import { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL, forgeRepositoryFromURL } from "#forge/repository";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";

export { boundForgeRepositoryFromURL, forgeRepositoryFromURL };

export type Database = ReturnType<typeof createDatabase>;
export type ReviewForgeClient = ReturnType<typeof createForgejoClient>;
export type ReviewCall = ReturnType<typeof candidateReviewCallInput.parse>;
export type Inventory = Array<{ path: string; sha: string; size: number }>;
export type ReviewScope = {
  id: string;
  changeID: string;
  commitSHA: string;
  baseSHA: string;
  repositoryURL: string;
  criteria: number;
  result: unknown;
  previousSHA: string | null;
  focusNeedsApp: boolean;
  attemptID: string;
  evidence: unknown;
};

type ReviewForgeBinding = { apiURL: string; publicURL: string | undefined; owner: string };
type ReviewInventories = { base: Inventory; candidate: Inventory };
type ReviewSourceOutput = { output: unknown; observation: Record<string, unknown> };
type ReviewSourceCall = Extract<
  ReviewCall,
  { name: "review_files" | "review_search" | "review_read" | "review_diff" }
>;

export const readForgeEnvBinding = (): ReviewForgeBinding => ({
  apiURL: process.env["KABIRO_FORGEJO_API_URL"] ?? "",
  publicURL: process.env["KABIRO_FORGEJO_PUBLIC_URL"],
  owner: process.env["KABIRO_FORGEJO_OWNER"] ?? "",
});

export const createEnvForgeClient = (binding = readForgeEnvBinding()): ReviewForgeClient =>
  createForgejoClient({ apiURL: binding.apiURL, token: process.env["KABIRO_FORGEJO_TOKEN"] ?? "" });

export const actualAppObservation = (item: Record<string, unknown>) =>
  item["kind"] === "browser" && item["call"] !== "browser_http_observations";

export const isCandidateSourceObservation = (item: Record<string, unknown>) =>
  item["kind"] === "source" && (item["revision"] === "candidate" || item["diff"] === true);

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

export function createBoundedReviewCache() {
  const cache = new Map<string, { promise: Promise<unknown>; bytes: number }>();
  let cacheBytes = 0;
  const forget = (key: string) => {
    cacheBytes -= cache.get(key)?.bytes ?? 0;
    cache.delete(key);
  };
  const forgetOldest = () => {
    const key = cache.keys().next().value;
    if (key === undefined) return false;
    forget(key);
    return true;
  };
  return async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const old = cache.get(key);
    if (old) {
      cache.delete(key);
      cache.set(key, old);
      return old.promise as Promise<T>;
    }
    if (cache.size >= 1024) forgetOldest();
    const entry = { promise: Promise.resolve<unknown>(undefined), bytes: 0 };
    entry.promise = load()
      .then((value) => {
        if (cache.get(key) === entry) {
          entry.bytes = Buffer.byteLength(
            typeof value === "string" ? value : JSON.stringify(value),
          );
          cacheBytes += entry.bytes;
          while (cacheBytes > 16 * 1_048_576 && forgetOldest()) {}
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

const inventoryByPath = new WeakMap<Inventory, ReadonlyMap<string, Inventory[number]>>();

function indexInventory(files: Inventory): ReadonlyMap<string, Inventory[number]> {
  let map = inventoryByPath.get(files);
  if (!map) {
    map = new Map(files.map((item) => [item.path, item]));
    inventoryByPath.set(files, map);
  }
  return map;
}

export function createReviewSourceReader(
  forge: ReviewForgeClient,
  binding: ReviewForgeBinding,
  cached: ReturnType<typeof createBoundedReviewCache>,
) {
  const repoFor = (scope: ReviewScope) =>
    boundForgeRepositoryFromURL(
      scope.repositoryURL,
      binding,
      () => new Error("Review repository is not the configured Project forge"),
    );
  const listRef = (scope: ReviewScope, sha: string) =>
    cached(`inventory:${scope.repositoryURL}:${sha}`, () => forge.listFiles(repoFor(scope), sha));
  const readRawFile = (scope: ReviewScope, path: string, ref: string) =>
    cached(`file:${scope.repositoryURL}:${ref}:${path}`, () =>
      forge.getFile(repoFor(scope), path, ref),
    );

  return {
    async inventories(scope: ReviewScope): Promise<ReviewInventories> {
      const [base, candidate] = await Promise.all([
        listRef(scope, scope.baseSHA),
        listRef(scope, scope.commitSHA),
      ]);
      return { base, candidate };
    },
    async revisionFiles(scope: ReviewScope, inventory: ReviewInventories, revision: string) {
      if (revision === "candidate" || revision === "base") {
        const files = inventory[revision];
        return {
          files,
          byPath: indexInventory(files),
          sha: revision === "base" ? scope.baseSHA : scope.commitSHA,
        };
      }
      const sha = revision === "previous" ? scope.previousSHA : revision;
      if (!sha) throw new CommandError("conflict", "This review has no previous candidate");
      const files = await listRef(scope, sha);
      return { sha, files, byPath: indexInventory(files) };
    },
    readRawFile,
    async readSource(scope: ReviewScope, files: Inventory, path: string, ref: string) {
      const file = indexInventory(files).get(path);
      if (!file) throw new CommandError("not-found", "File is absent from this exact revision");
      if (file.size > 1_048_576) {
        throw new CommandError("conflict", "Review file exceeds the 1 MiB text limit");
      }
      const content = await readRawFile(scope, path, ref);
      if (Buffer.byteLength(content) > 1_048_576 || content.includes("\0")) {
        throw new CommandError("conflict", "Review requires a bounded text file");
      }
      return content;
    },
  };
}

type ReviewSourceReader = ReturnType<typeof createReviewSourceReader>;

async function executeReviewFilesTool(
  scope: ReviewScope,
  call: Extract<ReviewSourceCall, { name: "review_files" }>,
  inventory: ReviewInventories,
  reader: ReviewSourceReader,
): Promise<ReviewSourceOutput> {
  const comparison = await reader.revisionFiles(scope, inventory, call.arguments.comparison);
  const before = comparison.byPath;
  const after = indexInventory(inventory.candidate);
  const files = [...new Set([...before.keys(), ...after.keys()])]
    .sort()
    .map((path) => ({
      path,
      base: before.get(path) ?? null,
      candidate: after.get(path) ?? null,
      changed: before.get(path)?.sha !== after.get(path)?.sha,
    }))
    .filter((f) => !call.arguments.changedOnly || f.changed);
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
    const pos = text.indexOf(query);
    if (pos < 0) continue;
    const start = Math.max(0, pos - 200);
    const match = { path: filePath, line: line + 1, text: text.slice(start, start + 1_000) };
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

function skipSearchPath(state: SearchState, path: string): boolean {
  const size = Buffer.byteLength(JSON.stringify(path));
  if (state.bytes + size > 24_000) {
    if (!state.bytes) throw new CommandError("conflict", "Search contains an oversized path");
    return false;
  }
  state.skipped.push(path);
  state.bytes += size;
  return true;
}

async function prefetchSearchFiles(
  scope: ReviewScope,
  files: Inventory,
  sha: string,
  offset: number,
  limit: number,
  reader: ReviewSourceReader,
): Promise<Map<number, string>> {
  const toFetch: Array<{ index: number; file: Inventory[number] }> = [];
  let plannedBytes = 0;
  for (let i = offset; i < limit; i++) {
    const file = files[i];
    if (!file) break;
    if (file.size > 1_048_576) continue;
    if (plannedBytes + file.size > 1_048_576 && i > offset) break;
    plannedBytes += file.size;
    toFetch.push({ index: i, file });
  }
  const contents = new Map<number, string>();
  await runBounded(toFetch, 16, async ({ index: fileIndex, file }) => {
    contents.set(fileIndex, await reader.readRawFile(scope, file.path, sha));
  });
  return contents;
}

function scanSearchFile(
  state: SearchState,
  filePath: string,
  content: string,
  query: string,
  firstLine: number,
  index: number,
): { bytes: number; continueScan: boolean } {
  const bytes = Buffer.byteLength(content);
  if (content.includes("\0") || bytes > 1_048_576) {
    return { bytes, continueScan: skipSearchPath(state, filePath) };
  }
  return {
    bytes,
    continueScan: appendSearchMatches(state, filePath, content, query, firstLine, index),
  };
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
    .filter((f) => f.path.startsWith(pathPrefix))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const limit = Math.min(files.length, offset + 200);
  const contents = await prefetchSearchFiles(scope, files, selected.sha, offset, limit, reader);
  const state: SearchState = { matches: [], skipped: [], bytes: 0, nextOffset: null, nextLine: 1 };
  let readBytes = 0;
  let index = offset;
  for (; index < limit; index++) {
    const file = files[index];
    if (!file) break;
    if (file.size > 1_048_576) {
      if (!skipSearchPath(state, file.path)) break;
      continue;
    }
    if (readBytes + file.size > 1_048_576 && index > offset) break;
    const content =
      contents.get(index) ?? (await reader.readRawFile(scope, file.path, selected.sha));
    const scanned = scanSearchFile(
      state,
      file.path,
      content,
      query,
      index === offset ? startLine - 1 : 0,
      index,
    );
    readBytes += scanned.bytes;
    if (!scanned.continueScan) break;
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
      paths: state.matches.map((m) => m.path),
    },
  };
}

export async function executeReviewSourceTool(
  scope: ReviewScope,
  call: ReviewSourceCall,
  inventory: ReviewInventories,
  reader: ReviewSourceReader,
): Promise<ReviewSourceOutput> {
  if (call.name === "review_files") return executeReviewFilesTool(scope, call, inventory, reader);
  if (call.name === "review_search") return executeReviewSearchTool(scope, call, inventory, reader);
  if (call.name === "review_read") {
    const { path, revision, startLine, lines } = call.arguments;
    const selected = await reader.revisionFiles(scope, inventory, revision);
    const all = (await reader.readSource(scope, selected.files, path, selected.sha)).split("\n");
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
  const { path, comparison } = call.arguments;
  const beforeRev = await reader.revisionFiles(scope, inventory, comparison);
  const beforeFile = beforeRev.byPath.get(path);
  const candidateFile = indexInventory(inventory.candidate).get(path);
  if (!beforeFile && !candidateFile)
    throw new CommandError("not-found", "File is absent from the review");
  const [before, after] = await Promise.all([
    beforeFile ? reader.readSource(scope, beforeRev.files, path, beforeRev.sha) : "",
    candidateFile ? reader.readSource(scope, inventory.candidate, path, scope.commitSHA) : "",
  ]);
  return {
    output: createTwoFilesPatch(
      `base/${path}`,
      `candidate/${path}`,
      before,
      after,
      beforeRev.sha,
      scope.commitSHA,
      { context: 4 },
    ),
    observation: { kind: "source", path, diff: true, comparison },
  };
}
