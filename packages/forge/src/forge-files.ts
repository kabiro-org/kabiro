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

type ContentRes = { content: string; encoding: string; sha: string };
type TreeEntry = { path: string; type: string; size?: number; sha: string };
type TreeRes = { truncated?: boolean; total_count?: number; tree: TreeEntry[] };
type BranchRes = { name: string; commit: { id: string } };
type ListedFile = { path: string; sha: string; size: number };

const MAX_TREE = 100_000;
const SHA_RE = /^[0-9a-f]{40}$/;
const repoKey = (repo: ForgeRepository) => `${repo.owner}\0${repo.name}`;

function createCoalescedLru<T>(
  maxEntries: number,
  maxItemWeight: number,
  maxTotalWeight: number,
  weight: (v: T) => number,
  clone: (v: T) => T,
) {
  const cache = new Map<string, { value: T; weight: number }>();
  const inFlight = new Map<string, Promise<T>>();
  let total = 0;

  return async (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return clone(hit.value);
    }
    return clone(
      await coalesce(inFlight, key, async () => {
        const loaded = await load();
        const w = weight(loaded);
        if (w <= maxItemWeight) {
          while (cache.size >= maxEntries || (cache.size > 0 && total + w > maxTotalWeight)) {
            const oldest = cache.keys().next().value as string;
            total -= cache.get(oldest)?.weight ?? 0;
            cache.delete(oldest);
          }
          cache.set(key, { value: loaded, weight: w });
          total += w;
        }
        return loaded;
      }),
    );
  };
}

export function createForgeFiles(transport: ForgeTransport) {
  const fileCache = createCoalescedLru<{ content: string; sha: string }>(
    256,
    512 * 1024,
    8 * 1024 * 1024,
    (r) => Buffer.byteLength(r.content),
    (r) => ({ ...r }),
  );
  const treeCache = createCoalescedLru<ListedFile[]>(
    32,
    MAX_TREE,
    MAX_TREE,
    (r) => r.length,
    (r) => r,
  );
  const byCommit = <T>(
    ref: string,
    key: string,
    cache: (k: string, fn: () => Promise<T>) => Promise<T>,
    load: () => Promise<T>,
  ) => (SHA_RE.test(ref) ? cache(key, load) : load());

  const getFileInfo = (repo: ForgeRepository, path: string, ref: string) =>
    byCommit(ref, `${repoKey(repo)}\0${ref}\0${path}`, fileCache, async () => {
      const v = await transport.json<ContentRes>(
        `${repositoryPath(repo)}/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
      );
      return { content: Buffer.from(v.content, "base64").toString(), sha: v.sha };
    });

  const isLastTreePage = (res: Response, value: TreeRes, size: number) =>
    !/rel="next"/.test(res.headers.get("link") ?? "") &&
    (value.total_count !== undefined ? size >= value.total_count : value.tree.length < 1000);

  const listFiles = (repo: ForgeRepository, commitSha: string): Promise<ListedFile[]> =>
    byCommit(commitSha, `${repoKey(repo)}\0${commitSha}`, treeCache, async () => {
      const entries = new Map<string, TreeEntry>();
      for (let page = 1; page <= 1000; page++) {
        const res = await transport.response(
          `${repositoryPath(repo)}/git/trees/${segment(commitSha)}?recursive=true&page=${page}&per_page=1000`,
        );
        const value = (await res.json()) as TreeRes;
        if (value.truncated) throw new Error("Forge repository inventory exceeds its bound");
        const before = entries.size;
        for (const e of value.tree) entries.set(e.path, e);
        if (entries.size > MAX_TREE)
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
      for (const f of input.files)
        if (hasInvalidRelativePath(f.path)) throw new Error(`Invalid file path: ${f.path}`);
      const shaByPath = new Map(
        (await nullOnNotFound(() => listFiles(input.repository, input.branch)))?.map((e) => [
          e.path,
          e.sha,
        ]),
      );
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
        {
          branch: input.branch,
          message: input.message,
          files: batch,
        },
      );
      return { commitSha: res.commit.sha };
    },
  };
}

export function createForgeBranches(transport: ForgeTransport) {
  const inFlight = new Map<string, Promise<BranchState>>();
  const toBranch = (v: BranchRes): BranchState => ({ name: v.name, headSha: v.commit.id });
  const getBranch = (repo: ForgeRepository, branch: string) =>
    nullOnNotFound(async () =>
      toBranch(
        await transport.json<BranchRes>(`${repositoryPath(repo)}/branches/${segment(branch)}`),
      ),
    );

  async function getDefaultBranch(repo: ForgeRepository): Promise<BranchState> {
    const { default_branch } = await transport.json<{ default_branch: string }>(
      repositoryPath(repo),
    );
    const branch = await getBranch(repo, default_branch);
    if (!branch) throw new Error("Forge default branch does not exist");
    return branch;
  }

  return {
    getBranch,
    getDefaultBranch,
    getDefaultBranchCached: (repo: ForgeRepository) =>
      coalesce(inFlight, repoKey(repo), () => getDefaultBranch(repo)),
    ensureBranch: (repo: ForgeRepository, branch: string, startSha: string) =>
      ensureIdempotent({
        find: () => getBranch(repo, branch),
        matches: (existing) => existing.headSha === startSha,
        create: async () =>
          toBranch(
            await transport.jsonBody<BranchRes>(`${repositoryPath(repo)}/branches`, "POST", {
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
