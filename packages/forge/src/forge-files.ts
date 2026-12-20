import type { BranchState, ForgeRepository } from "./contracts";
import {
  coalesce,
  encodeRepoFilePath,
  ensureIdempotent,
  type ForgeTransport,
  hasInvalidRelativePath,
  nullOnNotFound,
  type ProtectBranchInput,
  protectBranch,
  repositoryPath,
  segment,
} from "./forge-http";

type ContentResponse = { content: string; encoding: string; sha: string };
type TreeEntry = { path: string; type: string; size?: number; sha: string };
type TreeResponse = { truncated?: boolean; total_count?: number; tree: TreeEntry[] };
type BranchResponse = { name: string; commit: { id: string } };
type ListedFile = { path: string; sha: string; size: number };

const MAXIMUM_TREE_ENTRIES = 100_000;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const repoKey = (repo: ForgeRepository) => `${repo.owner}\0${repo.name}`;

function createCoalescedLru<T>(opts: {
  maxEntries: number;
  maxItemWeight: number;
  maxTotalWeight?: number;
  weight: (value: T) => number;
  clone: (value: T) => T;
}) {
  const cache = new Map<string, { value: T; weight: number }>();
  const inFlight = new Map<string, Promise<T>>();
  let totalWeight = 0;

  return async (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return opts.clone(hit.value);
    }
    const value = await coalesce(inFlight, key, async () => {
      const loaded = await load();
      const weight = opts.weight(loaded);
      if (weight <= opts.maxItemWeight) {
        while (
          cache.size >= opts.maxEntries ||
          (opts.maxTotalWeight !== undefined &&
            cache.size > 0 &&
            totalWeight + weight > opts.maxTotalWeight)
        ) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          totalWeight -= cache.get(oldest)?.weight ?? 0;
          cache.delete(oldest);
        }
        cache.set(key, { value: loaded, weight });
        totalWeight += weight;
      }
      return loaded;
    });
    return opts.clone(value);
  };
}

const isLastTreePage = (res: Response, value: TreeResponse, size: number) =>
  !/rel="next"/.test(res.headers.get("link") ?? "") &&
  (value.total_count !== undefined ? size >= value.total_count : value.tree.length < 1000);

export function createForgeFiles(transport: ForgeTransport) {
  const fileCache = createCoalescedLru<{ content: string; sha: string }>({
    maxEntries: 256,
    maxItemWeight: 512 * 1024,
    maxTotalWeight: 8 * 1024 * 1024,
    weight: (r) => Buffer.byteLength(r.content),
    clone: (r) => ({ ...r }),
  });
  const treeCache = createCoalescedLru<ListedFile[]>({
    maxEntries: 32,
    maxItemWeight: 100_000,
    maxTotalWeight: 100_000,
    weight: (r) => r.length,
    clone: (r) => r.map((entry) => ({ ...entry })),
  });

  const cachedByCommit = <T>(
    ref: string,
    key: string,
    cache: (k: string, fn: () => Promise<T>) => Promise<T>,
    load: () => Promise<T>,
  ) => (COMMIT_SHA_PATTERN.test(ref) ? cache(key, load) : load());

  const getFileInfo = (repo: ForgeRepository, path: string, ref: string) =>
    cachedByCommit(ref, `${repoKey(repo)}\0${ref}\0${path}`, fileCache, async () => {
      const v = await transport.json<ContentResponse>(
        `${repositoryPath(repo)}/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
      );
      return { content: Buffer.from(v.content, "base64").toString(), sha: v.sha };
    });

  const listFiles = (repo: ForgeRepository, commitSha: string): Promise<ListedFile[]> =>
    cachedByCommit(commitSha, `${repoKey(repo)}\0${commitSha}`, treeCache, async () => {
      const entries = new Map<string, TreeEntry>();
      for (let page = 1; page <= 1000; page++) {
        const res = await transport.response(
          `${repositoryPath(repo)}/git/trees/${segment(commitSha)}?recursive=true&page=${page}&per_page=1000`,
        );
        const value = (await res.json()) as TreeResponse;
        if (value.truncated) throw new Error("Forge repository inventory exceeds its bound");
        const before = entries.size;
        for (const entry of value.tree) entries.set(entry.path, entry);
        if (entries.size > MAXIMUM_TREE_ENTRIES)
          throw new Error("Forge repository inventory exceeds its bound");
        if (isLastTreePage(res, value, entries.size))
          return [...entries.values()]
            .filter((e) => e.type === "blob")
            .map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
        if (before === entries.size)
          throw new Error("Forge repository inventory is incomplete: empty page");
      }
      throw new Error("Forge repository inventory is incomplete: pagination bound");
    });

  const getFile = async (repo: ForgeRepository, path: string, ref: string) =>
    (await getFileInfo(repo, path, ref)).content;

  return {
    getFileInfo,
    getFile,
    getOptionalFile: (repo: ForgeRepository, path: string, ref: string) =>
      nullOnNotFound(() => getFile(repo, path, ref)),
    listFiles,
    async upsertFiles(input: {
      repository: ForgeRepository;
      branch: string;
      message: string;
      files: readonly ({ path: string; content: string } | { path: string; delete: true })[];
    }): Promise<{ commitSha: string }> {
      if (!input.files.length || input.files.length > 50)
        throw new Error("Invalid file batch size");
      for (const file of input.files)
        if (hasInvalidRelativePath(file.path)) throw new Error(`Invalid file path: ${file.path}`);
      const existing = await nullOnNotFound(() => listFiles(input.repository, input.branch));
      const shaByPath = new Map<string, string>(existing?.map((e) => [e.path, e.sha]));
      const batch: Array<
        | { operation: "delete"; path: string; sha: string }
        | { operation: "update"; path: string; sha: string; content: string }
        | { operation: "create"; path: string; content: string }
      > = [];
      for (const file of input.files) {
        const sha = shaByPath.get(file.path);
        if ("delete" in file) {
          if (sha !== undefined) batch.push({ operation: "delete", path: file.path, sha });
          continue;
        }
        const content = Buffer.from(file.content).toString("base64");
        batch.push(
          sha !== undefined
            ? { operation: "update", path: file.path, sha, content }
            : { operation: "create", path: file.path, content },
        );
      }
      if (!batch.length) throw new Error("No repository file changes to commit");
      const res = await transport.jsonBody<{ commit: { sha: string } }>(
        `${repositoryPath(input.repository)}/contents`,
        "POST",
        { branch: input.branch, message: input.message, files: batch },
      );
      return { commitSha: res.commit.sha };
    },
  };
}

export function createForgeBranches(transport: ForgeTransport) {
  const inFlightDefaultBranch = new Map<string, Promise<BranchState>>();
  const toBranch = (v: BranchResponse): BranchState => ({ name: v.name, headSha: v.commit.id });

  const getBranch = (repo: ForgeRepository, branch: string): Promise<BranchState | null> =>
    nullOnNotFound(async () =>
      toBranch(
        await transport.json<BranchResponse>(`${repositoryPath(repo)}/branches/${segment(branch)}`),
      ),
    );

  async function getDefaultBranch(repo: ForgeRepository): Promise<BranchState> {
    const value = await transport.json<{ default_branch: string }>(repositoryPath(repo));
    const branch = await getBranch(repo, value.default_branch);
    if (!branch) throw new Error("Forge default branch does not exist");
    return branch;
  }

  return {
    getBranch,
    getDefaultBranch,
    getDefaultBranchCached: (repo: ForgeRepository) =>
      coalesce(inFlightDefaultBranch, repoKey(repo), () => getDefaultBranch(repo)),
    ensureBranch: (repo: ForgeRepository, branch: string, startSha: string) =>
      ensureIdempotent({
        find: () => getBranch(repo, branch),
        matches: (existing) => existing.headSha === startSha,
        create: async () =>
          toBranch(
            await transport.jsonBody<BranchResponse>(`${repositoryPath(repo)}/branches`, "POST", {
              new_branch_name: branch,
              old_ref_name: startSha,
            }),
          ),
        conflictMessage: (existing) =>
          `Branch ${branch} exists at ${existing.headSha}, expected ${startSha}`,
      }),
    protectBranch: (input: ProtectBranchInput) => protectBranch(transport, input),
  };
}

export type ForgeBranches = ReturnType<typeof createForgeBranches>;
