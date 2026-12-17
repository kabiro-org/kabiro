import { z } from "zod";
import type { BranchState, ForgeRepository } from "./contracts";
import {
  branchProtectionPath,
  encodeRepoFilePath,
  ensureIdempotent,
  ForgeConflictError,
  type ForgeTransport,
  hasInvalidRelativePath,
  mapBounded,
  nonEmpty,
  nonNegInt,
  nullOnNotFound,
  repositoryPath,
  segment,
  sha,
  splitProtectedPatterns,
  VERIFICATION_WORKFLOW_PATH,
  withAmbiguousWrite,
} from "./forge-http";

const contentResponse = z.looseObject({ content: z.string(), encoding: z.literal("base64"), sha });
const treeResponse = z.looseObject({
  truncated: z.boolean().optional(),
  total_count: nonNegInt.optional(),
  tree: z.array(
    z.looseObject({ path: nonEmpty, type: z.string(), size: nonNegInt.optional(), sha }),
  ),
});
const branchResponse = z.looseObject({ name: nonEmpty, commit: z.looseObject({ id: sha }) });
const repositoryResponse = z.looseObject({ default_branch: nonEmpty });
const branchProtectionResponse = z.looseObject({
  enable_push: z.boolean(),
  protected_file_patterns: z.string().optional(),
});

type TreeEntry = z.infer<typeof treeResponse>["tree"][number];
type ListedFile = { path: string; sha: string; size: number };
const MAXIMUM_TREE_ENTRIES = 100_000;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

const repositoryCacheKey = (repository: ForgeRepository) =>
  `${repository.owner}\0${repository.name}`;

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
    let req = inFlight.get(key);
    if (!req) {
      req = load()
        .then((value) => {
          const weight = opts.weight(value);
          if (weight <= opts.maxItemWeight) {
            while (
              cache.size >= opts.maxEntries ||
              (opts.maxTotalWeight !== undefined &&
                cache.size > 0 &&
                totalWeight + weight > opts.maxTotalWeight)
            ) {
              const oldestKey = cache.keys().next().value;
              if (oldestKey === undefined) break;
              totalWeight -= cache.get(oldestKey)?.weight ?? 0;
              cache.delete(oldestKey);
            }
            cache.set(key, { value, weight });
            totalWeight += weight;
          }
          return value;
        })
        .finally(() => {
          if (inFlight.get(key) === req) inFlight.delete(key);
        });
      inFlight.set(key, req);
    }
    return opts.clone(await req);
  };
}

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
  const fileCache = createCoalescedLru<{ content: string; sha: string }>({
    maxEntries: 256,
    maxItemWeight: 64 * 1024,
    weight: (r) => Buffer.byteLength(r.content),
    clone: (r) => ({ content: r.content, sha: r.sha }),
  });
  const treeCache = createCoalescedLru<ListedFile[]>({
    maxEntries: 32,
    maxItemWeight: 100_000,
    maxTotalWeight: 100_000,
    weight: (r) => r.length,
    clone: (r) => r.slice(),
  });

  async function fetchFileInfo(repository: ForgeRepository, path: string, ref: string) {
    const value = await transport.parse(
      `${repositoryPath(repository)}/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
      contentResponse,
    );
    return { content: Buffer.from(value.content, "base64").toString(), sha: value.sha };
  }

  const getFileInfo = (repository: ForgeRepository, path: string, ref: string) =>
    COMMIT_SHA_PATTERN.test(ref)
      ? fileCache(`${repositoryCacheKey(repository)}\0${ref}\0${path}`, () =>
          fetchFileInfo(repository, path, ref),
        )
      : fetchFileInfo(repository, path, ref);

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
      const subtrees = await mapBounded(frontier, 16, (node) =>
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

  async function fetchListFiles(
    repository: ForgeRepository,
    commitSha: string,
  ): Promise<ListedFile[]> {
    const recursive = await readTreePage(repository, commitSha, true);
    const entries = recursive.truncated
      ? await walkSubtrees(repository, commitSha)
      : recursive.entries;
    return entries
      .filter((entry) => entry.type === "blob")
      .map((entry) => ({ path: entry.path, sha: entry.sha, size: entry.size ?? 0 }));
  }

  const listFiles = (repository: ForgeRepository, commitSha: string): Promise<ListedFile[]> =>
    COMMIT_SHA_PATTERN.test(commitSha)
      ? treeCache(`${repositoryCacheKey(repository)}\0${commitSha}`, () =>
          fetchListFiles(repository, commitSha),
        )
      : fetchListFiles(repository, commitSha);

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
          if (existingSha !== undefined)
            batch.push({ operation: "delete", path: file.path, sha: existingSha });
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
      return { commitSha: response.commit.sha };
    },
  };
}

export function createForgeBranches(transport: ForgeTransport) {
  const inFlightDefaultBranch = new Map<string, Promise<BranchState>>();

  const getBranch = (repository: ForgeRepository, branch: string): Promise<BranchState | null> =>
    nullOnNotFound(async () => {
      const value = await transport.parse(
        `${repositoryPath(repository)}/branches/${segment(branch)}`,
        branchResponse,
      );
      return { name: value.name, headSha: value.commit.id };
    });

  async function getDefaultBranch(repository: ForgeRepository): Promise<BranchState> {
    const value = await transport.parse(repositoryPath(repository), repositoryResponse);
    const branch = await getBranch(repository, value.default_branch);
    if (!branch) throw new Error("Forge default branch does not exist");
    return branch;
  }

  function getDefaultBranchCached(repository: ForgeRepository): Promise<BranchState> {
    const key = repositoryCacheKey(repository);
    let request = inFlightDefaultBranch.get(key);
    if (!request) {
      request = getDefaultBranch(repository).finally(() => {
        if (inFlightDefaultBranch.get(key) === request) inFlightDefaultBranch.delete(key);
      });
      inFlightDefaultBranch.set(key, request);
    }
    return request;
  }

  return {
    getBranch,
    getDefaultBranch,
    getDefaultBranchCached,
    ensureBranch: (repository: ForgeRepository, branch: string, startSha: string) =>
      ensureIdempotent({
        find: () => getBranch(repository, branch),
        matches: (existing) => existing.headSha === startSha,
        create: async () => {
          const value = await transport.parseBody(
            `${repositoryPath(repository)}/branches`,
            "POST",
            { new_branch_name: branch, old_ref_name: startSha },
            branchResponse,
          );
          return { name: value.name, headSha: value.commit.id };
        },
        conflictMessage: (existing) =>
          `Branch ${branch} exists at ${existing.headSha}, expected ${startSha}`,
        ambiguousMessage: `Branch creation outcome for ${branch} is unknown`,
      }),
    async ensureDefaultBranchProtection(
      repository: ForgeRepository,
      branch: string,
      protectWorkflow = true,
    ) {
      const existing = await nullOnNotFound(() =>
        transport.json(branchProtectionPath(repository, branch)),
      );
      if (existing !== null) {
        const observed = branchProtectionResponse.safeParse(existing);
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
      return withAmbiguousWrite("Branch protection outcome is unknown", () =>
        transport.jsonBody(branchProtectionPath(repository), "POST", {
          rule_name: branch,
          enable_push: false,
          enable_status_check: false,
          protected_file_patterns: protectWorkflow ? VERIFICATION_WORKFLOW_PATH : "",
        }),
      );
    },
    async protectSetupWorkflow(repository: ForgeRepository, branch: string) {
      const endpoint = branchProtectionPath(repository, branch);
      const value = await transport.parse(endpoint, branchProtectionResponse);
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
