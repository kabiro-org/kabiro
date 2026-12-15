import URI from "@theia/core/lib/common/uri";
import type {
  SearchInWorkspaceClient,
  SearchInWorkspaceOptions,
  SearchInWorkspaceServer,
  SearchMatch,
} from "@theia/search-in-workspace/lib/common/search-in-workspace-interface";
import type { SourceTransport } from "./kabiro-source-client";
import { workspaceResource } from "./kabiro-workspace-files";

const isPosInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const asRec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : null;

function searchResults(value: unknown) {
  const r = asRec(value);
  if (
    !r ||
    !Array.isArray(r["results"]) ||
    r["results"].length > 500 ||
    typeof r["truncated"] !== "boolean"
  )
    throw new Error("Invalid source search result");
  let count = 0;
  const files = r["results"].map((item: unknown) => {
    const f = asRec(item);
    if (!f || typeof f["path"] !== "string" || !Array.isArray(f["matches"]))
      throw new Error("Invalid source search file");
    const matches = f["matches"].map((m: unknown): SearchMatch => {
      const mr = asRec(m);
      if (
        ++count > 500 ||
        !mr ||
        !isPosInt(mr["line"]) ||
        !isPosInt(mr["character"]) ||
        !isPosInt(mr["length"]) ||
        typeof mr["lineText"] !== "string" ||
        mr["lineText"].length > 8192
      )
        throw new Error("Invalid source search match");
      return {
        line: mr["line"],
        character: mr["character"],
        length: mr["length"],
        lineText: mr["lineText"],
      };
    });
    return { path: f["path"], matches };
  });
  return { files, truncated: r["truncated"] };
}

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
    const id = ++this.nextID;
    const ctrl = new AbortController();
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
      const { workspaceID } = workspaceResource(root);
      const res = searchResults(
        await this.transport.request(
          workspaceID,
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
        ),
      );
      if (ctrl.signal.aborted) return;
      for (const file of res.files) {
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
