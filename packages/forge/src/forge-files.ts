import { z } from "zod";
import type { BranchState, ForgeRepository } from "./contracts";
import {
  branchProtectionPath,
  encodeRepoFilePath,
  ensureBranchProtection,
  ForgeConflictError,
  type ForgeTransport,
  hasInvalidRelativePath,
  isNotFound,
  nonEmpty,
  nonNegInt,
  nullOnNotFound,
  ownerLoginSchema,
  recoverIdempotentCreate,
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
const MAXIMUM_TREE_ENTRIES = 100_000;

function isLastTreePage(
  result: Response,
  value: z.infer<typeof treeResponse>,
  entriesSize: number,
): boolean {
  const total = value.total_count;
  if (total !== undefined && entriesSize > total)
    throw new Error("Forge repository inventory is incomplete: inconsistent total");
  if (/rel="next"/.test(result.headers.get("link") ?? "")) return false;
  return total !== undefined ? entriesSize === total : value.tree.length < 1000;
}

const IMMUTABLE_SHA_RE = /^[0-9a-f]{40}$/;
const OPTIONAL_FILE_CACHE_MAX = 512;
const LIST_FILES_CACHE_MAX = 64;
const DEFAULT_BRANCH_CACHE_MAX = 64;

function lruGet<V>(cache: Map<string, V>, key: string): { hit: true; value: V } | { hit: false } {
  if (!cache.has(key)) return { hit: false };
  const value = cache.get(key) as V;
  cache.delete(key);
  cache.set(key, value);
  return { hit: true, value };
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function createForgeFiles(transport: ForgeTransport) {
  const fileContentCache = new Map<string, string | null>();
  const listFilesCache = new Map<string, readonly { path: string; sha: string; size: number }[]>();
  const fileCacheKey = (repository: ForgeRepository, path: string, ref: string) =>
    `${repository.owner}/${repository.name}@${ref}:${path}`;

  async function getFileInfo(repository: ForgeRepository, path: string, ref: string) {
    const value = await transport.parse(
      `${repositoryPath(repository)}/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
      contentResponse,
    );
    return { content: Buffer.from(value.content, "base64").toString(), sha: value.sha };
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
      for (const entry of value.tree) {
        if (entries.has(entry.path))
          throw new Error("Forge repository inventory is incomplete: repeated tree entry");
        entries.set(entry.path, entry);
      }
      if (entries.size > MAXIMUM_TREE_ENTRIES)
        throw new Error("Forge repository inventory exceeds its bound");
      if (isLastTreePage(result, value, entries.size))
        return { entries: [...entries.values()], truncated: false };
      if (before === entries.size)
        throw new Error("Forge repository inventory is incomplete: empty page");
    }
    throw new Error("Forge repository inventory is incomplete: pagination bound");
  }

  async function walkSubtrees(repository: ForgeRepository, commitSha: string) {
    const entries: TreeEntry[] = [];
    const queue = [{ ref: commitSha, prefix: "", ancestors: new Set<string>() }];
    for (const current of queue) {
      if (current.ancestors.has(current.ref)) throw new Error("Forge tree contains a cycle");
      const subtree = await readTreePage(repository, current.ref, false);
      if (subtree.truncated)
        throw new Error("Forge repository inventory is incomplete: truncated subtree");
      const ancestors = new Set([...current.ancestors, current.ref]);
      for (const entry of subtree.entries) {
        if (hasInvalidRelativePath(entry.path))
          throw new Error("Forge tree contains an invalid path");
        const path = `${current.prefix}${entry.path}`;
        if (entry.type === "tree") queue.push({ ref: entry.sha, prefix: `${path}/`, ancestors });
        else entries.push({ ...entry, path });
        if (entries.length + queue.length > MAXIMUM_TREE_ENTRIES)
          throw new Error("Forge repository inventory exceeds its bound");
      }
    }
    return entries;
  }

  return {
    getFileInfo,
    getFile: async (repository: ForgeRepository, path: string, ref: string) => {
      const cacheable = IMMUTABLE_SHA_RE.test(ref);
      const cacheKey = cacheable ? fileCacheKey(repository, path, ref) : "";
      if (cacheable) {
        const cached = lruGet(fileContentCache, cacheKey);
        if (cached.hit && cached.value !== null) return cached.value;
      }
      const content = (await getFileInfo(repository, path, ref)).content;
      if (cacheable) lruSet(fileContentCache, cacheKey, content, OPTIONAL_FILE_CACHE_MAX);
      return content;
    },
    getOptionalFile: async (repository: ForgeRepository, path: string, ref: string) => {
      const cacheable = IMMUTABLE_SHA_RE.test(ref);
      const cacheKey = cacheable ? fileCacheKey(repository, path, ref) : "";
      if (cacheable) {
        const cached = lruGet(fileContentCache, cacheKey);
        if (cached.hit) return cached.value;
      }
      const value = await nullOnNotFound(
        async () => (await getFileInfo(repository, path, ref)).content,
      );
      if (cacheable && value !== null) {
        lruSet(fileContentCache, cacheKey, value, OPTIONAL_FILE_CACHE_MAX);
      }
      return value;
    },
    async listFiles(repository: ForgeRepository, commitSha: string) {
      const cacheable = IMMUTABLE_SHA_RE.test(commitSha);
      const cacheKey = cacheable ? `${repository.owner}/${repository.name}@${commitSha}` : "";
      if (cacheable) {
        const cached = lruGet(listFilesCache, cacheKey);
        if (cached.hit) return cached.value.map((entry) => ({ ...entry }));
      }
      const recursive = await readTreePage(repository, commitSha, true);
      const entries = recursive.truncated
        ? await walkSubtrees(repository, commitSha)
        : recursive.entries;
      const result = entries
        .filter((entry) => entry.type === "blob")
        .map((entry) => ({ path: entry.path, sha: entry.sha, size: entry.size ?? 0 }));
      if (cacheable) lruSet(listFilesCache, cacheKey, result, LIST_FILES_CACHE_MAX);
      return result.map((entry) => ({ ...entry }));
    },
    async upsertFiles(input: {
      repository: ForgeRepository;
      branch: string;
      message: string;
      files: readonly { path: string; content: string }[];
    }): Promise<{ commitSha: string }> {
      if (!input.files.length || input.files.length > 50)
        throw new Error("Invalid file batch size");
      const batch: Array<
        | { operation: "create"; path: string; content: string }
        | { operation: "update"; path: string; sha: string; content: string }
      > = [];
      for (const file of input.files) {
        if (hasInvalidRelativePath(file.path)) throw new Error(`Invalid file path: ${file.path}`);
        const content = Buffer.from(file.content).toString("base64");
        try {
          const existing = await getFileInfo(input.repository, file.path, input.branch);
          batch.push({ operation: "update", path: file.path, sha: existing.sha, content });
        } catch (cause) {
          if (!isNotFound(cause)) throw cause;
          batch.push({ operation: "create", path: file.path, content });
        }
      }
      const response = await transport.parseBody(
        `${repositoryPath(input.repository)}/contents`,
        "POST",
        { branch: input.branch, message: input.message, files: batch },
        z.looseObject({ commit: z.looseObject({ sha }) }),
      );
      return { commitSha: response.commit.sha };
    },
  };
}

export type ForgeFiles = ReturnType<typeof createForgeFiles>;

const branchResponse = z.looseObject({ name: nonEmpty, commit: z.looseObject({ id: sha }) });
const repositoryResponse = z.looseObject({
  name: nonEmpty,
  default_branch: nonEmpty,
  owner: ownerLoginSchema,
});

export function createForgeBranches(transport: ForgeTransport) {
  const defaultBranchCache = new Map<string, { value: BranchState; expiresAt: number }>();
  const defaultBranchInflight = new Map<string, Promise<BranchState>>();

  const getBranch = (repository: ForgeRepository, branch: string): Promise<BranchState | null> =>
    nullOnNotFound(async () => {
      const value = await transport.parse(
        `${repositoryPath(repository)}/branches/${segment(branch)}`,
        branchResponse,
      );
      return { name: value.name, headSha: value.commit.id };
    });

  async function getDefaultBranch(repository: ForgeRepository) {
    const value = await transport.parse(repositoryPath(repository), repositoryResponse);
    if (value.owner.login !== repository.owner || value.name !== repository.name)
      throw new Error("Forge repository response does not match the request");
    const branch = await getBranch(repository, value.default_branch);
    if (!branch) throw new Error("Forge default branch does not exist");
    return branch;
  }

  return {
    getBranch,
    getDefaultBranch,
    async getDefaultBranchCached(
      repository: ForgeRepository,
      ttlMs = 15_000,
    ): Promise<BranchState> {
      const key = `${repository.owner}/${repository.name}`;
      const now = Date.now();
      const cached = lruGet(defaultBranchCache, key);
      if (cached.hit && cached.value.expiresAt > now) return { ...cached.value.value };
      const inflight = defaultBranchInflight.get(key);
      if (inflight) return inflight.then((b) => ({ ...b }));
      const promise = getDefaultBranch(repository)
        .then((branch) => {
          lruSet(
            defaultBranchCache,
            key,
            { value: { ...branch }, expiresAt: Date.now() + ttlMs },
            DEFAULT_BRANCH_CACHE_MAX,
          );
          return branch;
        })
        .finally(() => {
          defaultBranchInflight.delete(key);
        });
      defaultBranchInflight.set(key, promise);
      return promise.then((b) => ({ ...b }));
    },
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
        if (value.name !== branch || value.commit.id !== startSha)
          throw new ForgeConflictError("Forge created the branch with unexpected identity");
        return { name: value.name, headSha: value.commit.id };
      } catch (error) {
        return recoverIdempotentCreate(error, {
          read: () => getBranch(repository, branch),
          matches: (recovered) => recovered.headSha === startSha,
          unknownMessage: `Branch creation outcome for ${branch} is unknown`,
          conflictMessage: (recovered) =>
            `Branch ${branch} exists at ${recovered.headSha}, expected ${startSha}`,
        });
      }
    },
    async ensureDefaultBranchProtection(
      repository: ForgeRepository,
      branch: string,
      protectWorkflow = true,
    ) {
      const protection = z.object({
        rule_name: z.literal(branch),
        enable_push: z.literal(false),
        protected_file_patterns: z.string().optional(),
      });
      return ensureBranchProtection({
        repository,
        branch,
        updateExisting: false,
        ambiguousMessage: "Branch protection outcome is unknown",
        read: (endpoint) => nullOnNotFound(() => transport.json(endpoint)),
        write: (method, target) =>
          transport.jsonBody(target, method, {
            rule_name: branch,
            enable_push: false,
            enable_status_check: false,
            protected_file_patterns: protectWorkflow ? VERIFICATION_WORKFLOW_PATH : "",
          }),
        confirm(value) {
          const observed = protection.safeParse(value);
          if (
            !observed.success ||
            (protectWorkflow &&
              !splitProtectedPatterns(observed.data.protected_file_patterns).includes(
                VERIFICATION_WORKFLOW_PATH,
              ))
          )
            throw new ForgeConflictError("Default branch protection was not confirmed");
          return value;
        },
      });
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
