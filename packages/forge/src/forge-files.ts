import { z } from "zod";
import type { BranchState, ForgeRepository } from "./contracts";
import {
  branchProtectionPath,
  encodeRepoFilePath,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
  ForgeHttpError,
  type ForgeTransport,
  hasInvalidRelativePath,
  isAmbiguousError,
  mapBounded,
  nonEmpty,
  nonNegInt,
  nullOnNotFound,
  repositoryPath,
  segment,
  sha,
  splitProtectedPatterns,
  VERIFICATION_WORKFLOW_PATH,
} from "./forge-http";

const contentResponse = z.looseObject({ content: z.string(), encoding: z.literal("base64"), sha });
const treeResponse = z.looseObject({
  truncated: z.boolean().optional(),
  total_count: nonNegInt.optional(),
  tree: z.array(
    z.looseObject({
      path: nonEmpty,
      type: z.string(),
      size: nonNegInt.optional(),
      sha,
    }),
  ),
});

type TreeEntry = z.infer<typeof treeResponse>["tree"][number];
type ListedFile = { path: string; sha: string; size: number };
const MAXIMUM_TREE_ENTRIES = 100_000;
const DEFAULT_BRANCH_CACHE_TTL_MS = 15_000;
const MAX_DEFAULT_BRANCH_CACHE_ENTRIES = 256;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_COMMIT_FILE_CACHE_ENTRIES = 256;
const MAX_COMMIT_FILE_CACHE_BYTES = 64 * 1024;

const repositoryCacheKey = (repository: ForgeRepository) =>
  `${repository.owner}\0${repository.name}`;

const defaultBranchInvalidators = new WeakMap<
  ForgeTransport,
  (repository: ForgeRepository) => void
>();

function isLastTreePage(
  result: Response,
  value: z.infer<typeof treeResponse>,
  entriesSize: number,
): boolean {
  if (/rel="next"/.test(result.headers.get("link") ?? "")) return false;
  return value.total_count !== undefined
    ? entriesSize >= value.total_count
    : value.tree.length < 1000;
}

export function createForgeFiles(transport: ForgeTransport) {
  const commitFileCache = new Map<string, { content: string; sha: string }>();
  const inFlightCommitFiles = new Map<string, Promise<{ content: string; sha: string }>>();

  async function fetchFileInfo(repository: ForgeRepository, path: string, ref: string) {
    const value = await transport.parse(
      `${repositoryPath(repository)}/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
      contentResponse,
    );
    return { content: Buffer.from(value.content, "base64").toString(), sha: value.sha };
  }

  async function getFileInfo(repository: ForgeRepository, path: string, ref: string) {
    if (!COMMIT_SHA_PATTERN.test(ref)) return fetchFileInfo(repository, path, ref);
    const key = `${repositoryCacheKey(repository)}\0${ref}\0${path}`;
    const cached = commitFileCache.get(key);
    if (cached) {
      commitFileCache.delete(key);
      commitFileCache.set(key, cached);
      return { content: cached.content, sha: cached.sha };
    }
    const pending = inFlightCommitFiles.get(key);
    if (pending) {
      const resolved = await pending;
      return { content: resolved.content, sha: resolved.sha };
    }
    const request = fetchFileInfo(repository, path, ref)
      .then((result) => {
        if (Buffer.byteLength(result.content) <= MAX_COMMIT_FILE_CACHE_BYTES) {
          if (commitFileCache.size >= MAX_COMMIT_FILE_CACHE_ENTRIES) {
            const oldest = commitFileCache.keys().next().value;
            if (oldest !== undefined) commitFileCache.delete(oldest);
          }
          commitFileCache.set(key, result);
        }
        return result;
      })
      .finally(() => {
        if (inFlightCommitFiles.get(key) === request) inFlightCommitFiles.delete(key);
      });
    inFlightCommitFiles.set(key, request);
    const resolved = await request;
    return { content: resolved.content, sha: resolved.sha };
  }

  async function readTreePage(repository: ForgeRepository, ref: string, recursive: boolean) {
    const entries = new Map<string, TreeEntry>();
    for (let page = 1; page <= 1000; page += 1) {
      const result = await transport.response(
        `${repositoryPath(repository)}/git/trees/${segment(ref)}?recursive=${recursive}&page=${page}&per_page=1000`,
      );
      const value = treeResponse.parse(await result.json());
      if (value.truncated) return { entries: [...entries.values()], truncated: true };
      const before = entries.size;
      for (const entry of value.tree) entries.set(entry.path, entry);
      if (entries.size > MAXIMUM_TREE_ENTRIES)
        throw new Error("Forge repository inventory exceeds its bound");
      if (isLastTreePage(result, value, entries.size))
        return { entries: [...entries.values()], truncated: false };
      if (before === entries.size)
        throw new Error("Forge repository inventory is incomplete: empty page");
    }
    throw new Error("Forge repository inventory is incomplete: pagination bound");
  }

  function expandSubtree(
    node: { ref: string; prefix: string },
    subtree: { entries: TreeEntry[]; truncated: boolean },
    entries: TreeEntry[],
    nextFrontier: { ref: string; prefix: string }[],
  ) {
    if (subtree.truncated)
      throw new Error("Forge repository inventory is incomplete: truncated subtree");
    for (const entry of subtree.entries) {
      if (hasInvalidRelativePath(entry.path))
        throw new Error("Forge tree contains an invalid path");
      const path = `${node.prefix}${entry.path}`;
      if (entry.type === "tree") nextFrontier.push({ ref: entry.sha, prefix: `${path}/` });
      else entries.push({ ...entry, path });
      if (entries.length + nextFrontier.length > MAXIMUM_TREE_ENTRIES)
        throw new Error("Forge repository inventory exceeds its bound");
    }
  }

  async function walkSubtrees(repository: ForgeRepository, commitSha: string) {
    const entries: TreeEntry[] = [];
    let frontier: { ref: string; prefix: string }[] = [{ ref: commitSha, prefix: "" }];
    while (frontier.length > 0) {
      const subtrees = await mapBounded(frontier, 6, (node) =>
        readTreePage(repository, node.ref, false),
      );
      const nextFrontier: { ref: string; prefix: string }[] = [];
      for (let i = 0; i < frontier.length; i++) {
        const node = frontier[i];
        const subtree = subtrees[i];
        if (node && subtree) expandSubtree(node, subtree, entries, nextFrontier);
      }
      frontier = nextFrontier;
    }
    return entries;
  }

  async function listFiles(repository: ForgeRepository, commitSha: string): Promise<ListedFile[]> {
    const recursive = await readTreePage(repository, commitSha, true);
    const entries = recursive.truncated
      ? await walkSubtrees(repository, commitSha)
      : recursive.entries;
    return entries
      .filter((entry) => entry.type === "blob")
      .map((entry) => ({ path: entry.path, sha: entry.sha, size: entry.size ?? 0 }));
  }

  const getFile = async (repository: ForgeRepository, path: string, ref: string) =>
    (await getFileInfo(repository, path, ref)).content;

  return {
    getFileInfo,
    getFile,
    getOptionalFile: (repository: ForgeRepository, path: string, ref: string) =>
      nullOnNotFound(() => getFile(repository, path, ref)),
    listFiles,
    async upsertFiles(input: {
      repository: ForgeRepository;
      branch: string;
      message: string;
      files: readonly ({ path: string; content: string } | { path: string; delete: true })[];
    }): Promise<{ commitSha: string }> {
      if (!input.files.length || input.files.length > 50)
        throw new Error("Invalid file batch size");
      for (const file of input.files) {
        if (hasInvalidRelativePath(file.path)) throw new Error(`Invalid file path: ${file.path}`);
      }
      const existing = await nullOnNotFound(() => listFiles(input.repository, input.branch));
      const shaByPath = new Map<string, string>(existing?.map((entry) => [entry.path, entry.sha]));
      const batch: Array<
        | { operation: "delete"; path: string; sha: string }
        | { operation: "update"; path: string; sha: string; content: string }
        | { operation: "create"; path: string; content: string }
      > = [];
      for (const file of input.files) {
        const existingSha = shaByPath.get(file.path);
        if ("delete" in file) {
          if (existingSha !== undefined) {
            batch.push({ operation: "delete", path: file.path, sha: existingSha });
          }
          continue;
        }
        const content = Buffer.from(file.content).toString("base64");
        batch.push(
          existingSha !== undefined
            ? { operation: "update", path: file.path, sha: existingSha, content }
            : { operation: "create", path: file.path, content },
        );
      }
      if (batch.length === 0) throw new Error("No repository file changes to commit");
      const response = await transport.parseBody(
        `${repositoryPath(input.repository)}/contents`,
        "POST",
        { branch: input.branch, message: input.message, files: batch },
        z.looseObject({ commit: z.looseObject({ sha }) }),
      );
      defaultBranchInvalidators.get(transport)?.(input.repository);
      return { commitSha: response.commit.sha };
    },
  };
}

export type ForgeFiles = ReturnType<typeof createForgeFiles>;

const branchResponse = z.looseObject({ name: nonEmpty, commit: z.looseObject({ id: sha }) });
const repositoryResponse = z.looseObject({ default_branch: nonEmpty });

export function createForgeBranches(transport: ForgeTransport) {
  const defaultBranchCache = new Map<string, { branch: BranchState; fetchedAt: number }>();
  const inFlightDefaultBranch = new Map<string, Promise<BranchState>>();
  let invalidationGeneration = 0;

  function invalidateDefaultBranch(repository: ForgeRepository) {
    const key = repositoryCacheKey(repository);
    invalidationGeneration += 1;
    defaultBranchCache.delete(key);
    inFlightDefaultBranch.delete(key);
  }

  defaultBranchInvalidators.set(transport, invalidateDefaultBranch);

  function cacheDefaultBranch(key: string, branch: BranchState, generation: number) {
    if (generation !== invalidationGeneration) return;
    if (defaultBranchCache.has(key)) defaultBranchCache.delete(key);
    else if (defaultBranchCache.size >= MAX_DEFAULT_BRANCH_CACHE_ENTRIES) {
      const oldest = defaultBranchCache.keys().next().value;
      if (oldest !== undefined) defaultBranchCache.delete(oldest);
    }
    defaultBranchCache.set(key, { branch, fetchedAt: Date.now() });
  }

  const getBranch = (repository: ForgeRepository, branch: string): Promise<BranchState | null> =>
    nullOnNotFound(async () => {
      const value = await transport.parse(
        `${repositoryPath(repository)}/branches/${segment(branch)}`,
        branchResponse,
      );
      return { name: value.name, headSha: value.commit.id };
    });

  async function readDefaultBranch(repository: ForgeRepository): Promise<BranchState> {
    const value = await transport.parse(repositoryPath(repository), repositoryResponse);
    const branch = await getBranch(repository, value.default_branch);
    if (!branch) throw new Error("Forge default branch does not exist");
    return branch;
  }

  async function getDefaultBranch(repository: ForgeRepository): Promise<BranchState> {
    const key = repositoryCacheKey(repository);
    const generation = invalidationGeneration;
    const branch = await readDefaultBranch(repository);
    cacheDefaultBranch(key, branch, generation);
    return branch;
  }

  function getDefaultBranchCached(
    repository: ForgeRepository,
    ttlMs: number = DEFAULT_BRANCH_CACHE_TTL_MS,
  ): Promise<BranchState> {
    const effectiveTtl =
      typeof ttlMs === "number" && Number.isFinite(ttlMs)
        ? Math.max(0, ttlMs)
        : DEFAULT_BRANCH_CACHE_TTL_MS;
    const key = repositoryCacheKey(repository);
    if (effectiveTtl > 0) {
      const cached = defaultBranchCache.get(key);
      if (cached && Date.now() - cached.fetchedAt < effectiveTtl) {
        defaultBranchCache.delete(key);
        defaultBranchCache.set(key, cached);
        return Promise.resolve(cached.branch);
      }
    }
    const pending = inFlightDefaultBranch.get(key);
    if (pending) return pending;
    const generation = invalidationGeneration;
    const request = readDefaultBranch(repository)
      .then((branch) => {
        cacheDefaultBranch(key, branch, generation);
        return branch;
      })
      .finally(() => {
        if (inFlightDefaultBranch.get(key) === request) inFlightDefaultBranch.delete(key);
      });
    inFlightDefaultBranch.set(key, request);
    return request;
  }

  return {
    getBranch,
    getDefaultBranch,
    getDefaultBranchCached,
    async ensureBranch(repository: ForgeRepository, branch: string, startSha: string) {
      const existing = await getBranch(repository, branch);
      if (existing) {
        if (existing.headSha !== startSha)
          throw new ForgeConflictError(
            `Branch ${branch} exists at ${existing.headSha}, expected ${startSha}`,
          );
        return existing;
      }
      try {
        const value = await transport.parseBody(
          `${repositoryPath(repository)}/branches`,
          "POST",
          { new_branch_name: branch, old_ref_name: startSha },
          branchResponse,
        );
        if (defaultBranchCache.get(repositoryCacheKey(repository))?.branch.name === branch) {
          invalidateDefaultBranch(repository);
        }
        return { name: value.name, headSha: value.commit.id };
      } catch (error) {
        if (error instanceof ForgeHttpError && (error.status === 409 || error.status === 422)) {
          const recovered = await getBranch(repository, branch);
          if (recovered?.headSha === startSha) return recovered;
          if (recovered)
            throw new ForgeConflictError(
              `Branch ${branch} exists at ${recovered.headSha}, expected ${startSha}`,
            );
        }
        if (isAmbiguousError(error))
          throw new ForgeAmbiguousWriteError(`Branch creation outcome for ${branch} is unknown`);
        throw error;
      }
    },
    async ensureDefaultBranchProtection(
      repository: ForgeRepository,
      branch: string,
      protectWorkflow = true,
    ) {
      const endpoint = branchProtectionPath(repository, branch);
      const existing = await nullOnNotFound(() => transport.json(endpoint));
      if (existing !== null) {
        const observed = z
          .looseObject({ enable_push: z.boolean(), protected_file_patterns: z.string().optional() })
          .safeParse(existing);
        if (
          !observed.success ||
          observed.data.enable_push ||
          (protectWorkflow &&
            !splitProtectedPatterns(observed.data.protected_file_patterns).includes(
              VERIFICATION_WORKFLOW_PATH,
            ))
        )
          throw new ForgeConflictError("Default branch protection was not confirmed");
        return existing;
      }
      try {
        return await transport.jsonBody(branchProtectionPath(repository), "POST", {
          rule_name: branch,
          enable_push: false,
          enable_status_check: false,
          protected_file_patterns: protectWorkflow ? VERIFICATION_WORKFLOW_PATH : "",
        });
      } catch (error) {
        if (isAmbiguousError(error))
          throw new ForgeAmbiguousWriteError("Branch protection outcome is unknown");
        throw error;
      }
    },
    async protectSetupWorkflow(repository: ForgeRepository, branch: string) {
      const endpoint = branchProtectionPath(repository, branch);
      const value = await transport.parse(
        endpoint,
        z.looseObject({ enable_push: z.boolean(), protected_file_patterns: z.string().optional() }),
      );
      if (value.enable_push)
        throw new ForgeConflictError("Main branch protection permits direct pushes");
      if (
        splitProtectedPatterns(value.protected_file_patterns).includes(VERIFICATION_WORKFLOW_PATH)
      )
        return;
      return transport.jsonBody(endpoint, "PATCH", {
        protected_file_patterns: [value.protected_file_patterns, VERIFICATION_WORKFLOW_PATH]
          .filter(Boolean)
          .join(";"),
      });
    },
  };
}

export type ForgeBranches = ReturnType<typeof createForgeBranches>;
