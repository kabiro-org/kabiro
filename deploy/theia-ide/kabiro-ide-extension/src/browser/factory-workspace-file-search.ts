import type { CancellationToken } from "@theia/core/lib/common/cancellation";
import URI from "@theia/core/lib/common/uri";
import type { FileSearchService } from "@theia/file-search/lib/common/file-search-service";
import type { SourceTransport } from "./factory-source-client";

const WORKSPACE_SCHEME = "factory-workspace";
const WORKSPACE_AUTHORITY = /^[a-z0-9][a-z0-9-]{0,63}$/;

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  "venv",
]);
const CACHE_TTL_MS = 15_000;
const MAX_WALK_FILES = 3_000;
const MAX_WALK_DIRS = 400;

interface CacheEntry {
  readonly files: string[];
  readonly expiresAt: number;
}

function parseListEntries(value: unknown): Array<{ name: string; kind: "file" | "directory" }> {
  if (!value || typeof value !== "object" || !("entries" in value) || !Array.isArray(value.entries))
    return [];
  const entries: Array<{ name: string; kind: "file" | "directory" }> = [];
  for (const item of value.entries) {
    if (
      item &&
      typeof item === "object" &&
      "name" in item &&
      typeof item.name === "string" &&
      "kind" in item &&
      (item.kind === "file" || item.kind === "directory")
    ) {
      entries.push({ name: item.name, kind: item.kind });
    }
  }
  return entries;
}

function fuzzyScore(path: string, query: string): number | undefined {
  if (!query) return 0;
  const lowerPath = path.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const baseName = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  if (baseName === lowerQuery) return 1000 - path.length * 0.01;
  if (baseName.startsWith(lowerQuery)) return 800 - path.length * 0.01;
  if (baseName.includes(lowerQuery)) return 600 - path.length * 0.01;
  if (lowerPath.includes(lowerQuery)) return 400 - path.length * 0.01;
  let qi = 0;
  let consecutive = 0;
  let bonus = 0;
  for (let pi = 0; pi < lowerPath.length && qi < lowerQuery.length; pi++) {
    if (lowerPath[pi] === lowerQuery[qi]) {
      qi++;
      consecutive++;
      const prev = pi > 0 ? lowerPath[pi - 1] : "/";
      if (prev === "/" || prev === "-" || prev === "_" || prev === ".") bonus += 8;
      bonus += consecutive * 2;
    } else {
      consecutive = 0;
    }
  }
  if (qi < lowerQuery.length) return undefined;
  return 100 + bonus - path.length * 0.1;
}

/**
 * Adapts Theia's official @theia/file-search (Cmd+P Quick Open) to Factory's
 * isolated factory-workspace:// source API without touching the local disk.
 */
export class FactoryWorkspaceFileSearch implements FileSearchService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly transport: SourceTransport) {}

  async find(
    searchPattern: string,
    options: FileSearchService.Options,
    cancellationToken?: CancellationToken,
  ): Promise<string[]> {
    const roots = options.rootUris ?? Object.keys(options.rootOptions ?? {});
    const limit = options.limit && options.limit > 0 ? options.limit : 100;
    const query = searchPattern.trim();
    const scored: Array<{ uri: string; score: number }> = [];

    for (const rootString of roots) {
      if (cancellationToken?.isCancellationRequested) return [];
      let root: URI;
      let workspaceID: string;
      try {
        root = new URI(rootString);
        if (root.scheme !== WORKSPACE_SCHEME || !WORKSPACE_AUTHORITY.test(root.authority)) continue;
        workspaceID = root.authority;
      } catch {
        continue;
      }
      const files = await this.listWorkspaceFiles(workspaceID, cancellationToken);
      for (const relativePath of files) {
        const score = fuzzyScore(relativePath, query);
        if (score === undefined) continue;
        scored.push({
          uri: root.resolve(relativePath).toString(),
          score,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri));
    return scored.slice(0, limit).map((item) => item.uri);
  }

  private async listWorkspaceFiles(
    workspaceID: string,
    cancellationToken?: CancellationToken,
  ): Promise<string[]> {
    const cached = this.cache.get(workspaceID);
    if (cached && cached.expiresAt > Date.now()) return cached.files;

    const files: string[] = [];
    const queue: string[] = [""];
    let visitedDirs = 0;

    while (queue.length > 0 && files.length < MAX_WALK_FILES && visitedDirs < MAX_WALK_DIRS) {
      if (cancellationToken?.isCancellationRequested) return files;
      const batch = queue.splice(0, 6);
      visitedDirs += batch.length;
      const results = await Promise.allSettled(
        batch.map(async (dir) => {
          const response = await this.transport.request(workspaceID, "list", { path: dir });
          return { dir, entries: parseListEntries(response) };
        }),
      );
      for (const outcome of results) {
        if (outcome.status !== "fulfilled") continue;
        const { dir, entries } = outcome.value;
        for (const entry of entries) {
          if (entry.name.startsWith(".factory-save-")) continue;
          const next = dir ? `${dir}/${entry.name}` : entry.name;
          if (entry.kind === "file") {
            files.push(next);
            if (files.length >= MAX_WALK_FILES) break;
          } else if (!SKIP_DIRS.has(entry.name)) {
            queue.push(next);
          }
        }
      }
    }

    this.cache.set(workspaceID, { files, expiresAt: Date.now() + CACHE_TTL_MS });
    return files;
  }
}
