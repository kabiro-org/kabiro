import type { CancellationToken } from "@theia/core/lib/common/cancellation";
import URI from "@theia/core/lib/common/uri";
import type { FileSearchService } from "@theia/file-search/lib/common/file-search-service";
import {
  isTemporarySaveEntry,
  type SourceTransport,
  validateWorkspaceResource,
} from "./kabiro-source-client";

const SKIP_DIRS = new Set(
  ".git node_modules .next .nuxt .svelte-kit dist build target __pycache__ .venv venv".split(" "),
);
const CACHE_TTL_MS = 15_000;
const MAX_WALK_FILES = 3_000;
const MAX_WALK_DIRS = 400;

function parseListEntries(value: unknown): Array<{ name: string; kind: "file" | "directory" }> {
  const entries = Array.isArray(value)
    ? value
    : value && typeof value === "object" && "entries" in value
      ? value.entries
      : null;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((i: unknown) => {
    const r = i && typeof i === "object" ? (i as Record<string, unknown>) : null;
    return r && typeof r["name"] === "string" && (r["kind"] === "file" || r["kind"] === "directory")
      ? [{ name: r["name"], kind: r["kind"] as "file" | "directory" }]
      : [];
  });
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
    const files: string[] = [];
    const queue = [""];
    let visited = 0;
    while (queue.length > 0 && files.length < MAX_WALK_FILES && visited < MAX_WALK_DIRS) {
      if (token?.isCancellationRequested) return files;
      const batch = queue.splice(0, 6);
      visited += batch.length;
      const results = await Promise.allSettled(
        batch.map(async (dir) => ({
          dir,
          entries: parseListEntries(
            await this.transport.request(workspaceID, "list", { path: dir }),
          ),
        })),
      );
      for (const res of results) {
        if (res.status !== "fulfilled") continue;
        for (const e of res.value.entries) {
          if (isTemporarySaveEntry(e.name)) continue;
          const next = res.value.dir ? `${res.value.dir}/${e.name}` : e.name;
          if (e.kind === "file") {
            files.push(next);
            if (files.length >= MAX_WALK_FILES) break;
          } else if (!SKIP_DIRS.has(e.name)) queue.push(next);
        }
      }
    }
    this.cache.set(workspaceID, { files, expiresAt: Date.now() + CACHE_TTL_MS });
    return files;
  }
}
