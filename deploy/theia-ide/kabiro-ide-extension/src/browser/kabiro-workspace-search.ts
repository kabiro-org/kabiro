import type { CancellationToken } from "@theia/core/lib/common/cancellation";
import URI from "@theia/core/lib/common/uri";
import type { FileSearchService } from "@theia/file-search/lib/common/file-search-service";
import type {
  SearchInWorkspaceClient,
  SearchInWorkspaceOptions,
  SearchInWorkspaceServer,
  SearchMatch,
} from "@theia/search-in-workspace/lib/common/search-in-workspace-interface";
import {
  isTemporarySaveEntry,
  KabiroSourceClient,
  type SourceTransport,
  validateWorkspaceResource,
  WorkspaceReadCache,
} from "./kabiro-source-client";
import { workspaceResource } from "./kabiro-workspace-files";

type WireSearchResult = {
  results: Array<{ path: string; matches: SearchMatch[] }>;
  truncated: boolean;
};

export class KabiroWorkspaceSearch implements SearchInWorkspaceServer {
  private nextID = 0;
  private readonly pending = new Map<number, AbortController>();
  constructor(
    private readonly transport: SourceTransport,
    private client: SearchInWorkspaceClient | undefined,
  ) {}

  setClient(client: SearchInWorkspaceClient | undefined): void {
    this.client = client;
  }

  async search(
    what: string,
    roots: string[],
    options: SearchInWorkspaceOptions = {},
  ): Promise<number> {
    if (roots.length !== 1) throw new Error("Select one Workspace for source search");
    const root = new URI(roots[0]);
    if (workspaceResource(root).path) throw new Error("Search the Workspace root");
    if (options.multiline || options.followSymlinks)
      throw new Error("Multiline and symlink search are not supported");
    const [id, ctrl] = [++this.nextID, new AbortController()];
    this.pending.set(id, ctrl);
    setTimeout(() => void this.execute(id, root, what, options, ctrl), 0);
    return id;
  }

  private async execute(
    id: number,
    root: URI,
    query: string,
    opts: SearchInWorkspaceOptions,
    ctrl: AbortController,
  ) {
    if (ctrl.signal.aborted) return;
    try {
      const res = (await this.transport.request(
        workspaceResource(root).workspaceID,
        "search",
        {
          path: "",
          search: {
            query,
            regex: opts.useRegExp,
            matchCase: opts.matchCase,
            wholeWord: opts.matchWholeWord,
            include: opts.include,
            exclude: opts.exclude,
            maxResults: opts.maxResults,
          },
        },
        ctrl.signal,
      )) as WireSearchResult;
      if (ctrl.signal.aborted) return;
      for (const file of res.results) {
        const resource = root.resolve(file.path);
        workspaceResource(resource);
        this.client?.onResult(id, {
          root: root.toString(),
          fileUri: resource.toString(),
          matches: file.matches,
        });
      }
      this.client?.onDone(
        id,
        res.truncated
          ? "Search reached its source limit. Narrow the query or included files."
          : undefined,
      );
    } catch {
      if (!ctrl.signal.aborted) this.client?.onDone(id, "Workspace source search is unavailable.");
    } finally {
      this.pending.delete(id);
    }
  }

  async cancel(id: number): Promise<void> {
    this.pending.get(id)?.abort();
    this.pending.delete(id);
  }

  dispose(): void {
    for (const p of this.pending.values()) p.abort();
    this.pending.clear();
    this.client = undefined;
  }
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
  private readonly cache: WorkspaceReadCache;
  constructor(private readonly transport: SourceTransport) {
    this.cache =
      transport instanceof KabiroSourceClient ? transport.cache : new WorkspaceReadCache();
  }

  async find(
    pattern: string,
    options: FileSearchService.Options,
    token?: CancellationToken,
  ): Promise<string[]> {
    const roots = options.rootUris ?? Object.keys(options.rootOptions ?? {});
    const [limit, query] = [
      options.limit && options.limit > 0 ? options.limit : 100,
      pattern.trim(),
    ];
    const scored: Array<{ uri: string; score: number }> = [];
    for (const rootStr of roots) {
      if (token?.isCancellationRequested) return [];
      let root: URI;
      let wsID: string;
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
        wsID = id.workspaceID;
      } catch {
        continue;
      }
      const files = await this.cache.get(wsID, "source:files", 15_000, async () => {
        const ac = new AbortController();
        const sub = token?.onCancellationRequested(() => ac.abort());
        try {
          const res = (await this.transport.request(wsID, "files", {}, ac.signal)) as {
            files?: string[];
          };
          return (res.files ?? []).filter((f) => f && !f.split("/").some(isTemporarySaveEntry));
        } finally {
          sub?.dispose();
        }
      });
      for (const rel of files) {
        const score = fuzzyScore(rel, query);
        if (score !== undefined) scored.push({ uri: root.resolve(rel).toString(), score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri));
    return scored.slice(0, limit).map((i) => i.uri);
  }
}
