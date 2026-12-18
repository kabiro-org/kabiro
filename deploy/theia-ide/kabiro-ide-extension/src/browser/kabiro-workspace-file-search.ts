import type { CancellationToken } from "@theia/core/lib/common/cancellation";
import URI from "@theia/core/lib/common/uri";
import type { FileSearchService } from "@theia/file-search/lib/common/file-search-service";
import {
  isTemporarySaveEntry,
  type SourceTransport,
  validateWorkspaceResource,
} from "./kabiro-source-client";

const CACHE_TTL_MS = 15_000;

function parseFileList(value: unknown): string[] {
  const files =
    value && typeof value === "object" && "files" in value && Array.isArray(value.files)
      ? value.files
      : null;
  if (!files) return [];
  return files.filter(
    (item): item is string =>
      typeof item === "string" &&
      item.length > 0 &&
      !item.split("/").some((part) => isTemporarySaveEntry(part)),
  );
}

function fuzzyScore(path: string, query: string): number | undefined {
  if (!query) return 0;
  const [lp, lq] = [path.toLowerCase(), query.toLowerCase()];
  const base = lp.slice(lp.lastIndexOf("/") + 1);
  if (base === lq) return 1000 - path.length * 0.01;
  if (base.startsWith(lq)) return 800 - path.length * 0.01;
  if (base.includes(lq)) return 600 - path.length * 0.01;
  if (lp.includes(lq)) return 400 - path.length * 0.01;
  let [qi, streak, bonus] = [0, 0, 0];
  for (let pi = 0; pi < lp.length && qi < lq.length; pi++) {
    if (lp[pi] === lq[qi]) {
      qi++;
      streak++;
      if (pi === 0 || "/-_.".includes(lp[pi - 1] ?? "")) bonus += 8;
      bonus += streak * 2;
    } else streak = 0;
  }
  return qi < lq.length ? undefined : 100 + bonus - path.length * 0.1;
}

export class KabiroWorkspaceFileSearch implements FileSearchService {
  private readonly cache = new Map<
    string,
    { readonly files: string[]; readonly expiresAt: number }
  >();
  constructor(private readonly transport: SourceTransport) {}

  async find(
    searchPattern: string,
    options: FileSearchService.Options,
    token?: CancellationToken,
  ): Promise<string[]> {
    const roots = options.rootUris ?? Object.keys(options.rootOptions ?? {});
    const limit = options.limit && options.limit > 0 ? options.limit : 100;
    const query = searchPattern.trim();
    const scored: Array<{ uri: string; score: number }> = [];
    for (const rootStr of roots) {
      if (token?.isCancellationRequested) return [];
      let root: URI;
      let workspaceID: string;
      try {
        root = new URI(rootStr);
        const id = validateWorkspaceResource(
          root.scheme,
          root.authority,
          root.path.toString(),
          root.query,
          root.fragment,
        );
        if ("error" in id || id.path) continue;
        workspaceID = id.workspaceID;
      } catch {
        continue;
      }
      for (const rel of await this.listWorkspaceFiles(workspaceID, token)) {
        const score = fuzzyScore(rel, query);
        if (score !== undefined) scored.push({ uri: root.resolve(rel).toString(), score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri));
    return scored.slice(0, limit).map((i) => i.uri);
  }

  private async listWorkspaceFiles(
    workspaceID: string,
    token?: CancellationToken,
  ): Promise<string[]> {
    const cached = this.cache.get(workspaceID);
    if (cached && cached.expiresAt > Date.now()) return cached.files;
    if (token?.isCancellationRequested) return [];
    const controller = new AbortController();
    const sub = token?.onCancellationRequested(() => controller.abort());
    try {
      const files = parseFileList(
        await this.transport.request(workspaceID, "files", {}, controller.signal),
      );
      this.cache.set(workspaceID, { files, expiresAt: Date.now() + CACHE_TTL_MS });
      return files;
    } finally {
      sub?.dispose();
    }
  }
}
