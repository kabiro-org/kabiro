import { gunzipSync } from "node:zlib";
import type { RepositoryMirror } from "#domain/project";
import type {
  ActionRunState,
  BranchState,
  ForgeRepository,
  PullRequestFile,
  PullRequestFileStatus,
  PullRequestState,
  RunnerRegistration,
} from "./contracts";
import { createForgejoDiagnostics } from "./diagnostics";
import {
  actionsPath,
  collectPages,
  createForgeTransport,
  encodeRepoFilePath,
  type ForgeClientOptions,
  ForgeConflictError,
  ForgeHttpError,
  hasInvalidRelativePath,
  isTransientForgeError,
  nullOnNotFound,
  repositoryPath,
  segment,
  VERIFICATION_WORKFLOW_PATH,
} from "./forge-http";

export { ForgeConflictError, ForgeHttpError, isTransientForgeError, VERIFICATION_WORKFLOW_PATH };

async function boundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function boundedDiff(response: Response): Promise<string | undefined> {
  const raw = await boundedBytes(response, 4 * 1024 * 1024);
  return raw ? Buffer.from(raw).toString("utf8") : undefined;
}

const readTarString = (buf: Uint8Array, start: number, len: number) => {
  let end = start;
  const stop = Math.min(buf.byteLength, start + len);
  while (end < stop && buf[end] !== 0) end++;
  return Buffer.from(buf.subarray(start, end)).toString("utf8");
};

function parsePaxPath(data: Uint8Array): string | null {
  for (const line of Buffer.from(data).toString("utf8").split("\n")) {
    const sp = line.indexOf(" ");
    if (sp >= 0 && line.slice(sp + 1).startsWith("path=")) return line.slice(sp + 6);
  }
  return null;
}

function normalizeArchiveRelPath(rawName: string): string | null {
  const slash = rawName.indexOf("/");
  const rel = (slash >= 0 ? rawName.slice(slash + 1) : rawName).replace(/^\/+/, "");
  return !rel || hasInvalidRelativePath(rel) ? null : rel;
}

function readTarEntryName(hdr: Uint8Array, override: string | null): string {
  if (override !== null) return override;
  const prefix = readTarString(hdr, 345, 155);
  const name = readTarString(hdr, 0, 100);
  return prefix ? `${prefix}/${name}` : name;
}

function parseTarGzFiles(
  gz: Uint8Array,
  maxFileBytes: number,
  maxExtractedBytes: number,
): Map<string, string> | null {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(gz, { maxOutputLength: maxExtractedBytes * 2 });
  } catch {
    return null;
  }
  const files = new Map<string, string>();
  let offset = 0;
  let extractedBytes = 0;
  let nextPath: string | null = null;
  while (offset + 512 <= tar.byteLength) {
    const hdr = tar.subarray(offset, offset + 512);
    if (hdr.every((b) => b === 0)) break;
    const sizeText = readTarString(hdr, 124, 12).trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (!Number.isFinite(size) || size < 0 || dataEnd > tar.byteLength) return null;
    offset = dataStart + Math.ceil(size / 512) * 512;
    const typeFlag = hdr[156] ?? 0;
    if (typeFlag === 76 || typeFlag === 120) {
      nextPath =
        typeFlag === 76
          ? readTarString(tar, dataStart, size).replace(/\0+$/, "")
          : parsePaxPath(tar.subarray(dataStart, dataEnd));
      continue;
    }
    const rawName = readTarEntryName(hdr, nextPath);
    nextPath = null;
    if ((typeFlag !== 0 && typeFlag !== 48) || size > maxFileBytes) continue;
    const rel = normalizeArchiveRelPath(rawName);
    const slice = tar.subarray(dataStart, dataEnd);
    if (!rel || slice.includes(0)) continue;
    extractedBytes += slice.byteLength;
    if (extractedBytes > maxExtractedBytes) return null;
    files.set(rel, Buffer.from(slice).toString("utf8"));
  }
  return files;
}

type BranchRes = { name: string; commit: { id: string } };
type SetupRepoRes = { default_branch: string; empty?: boolean; description?: string };
type MirrorRes = {
  remote_name: string;
  remote_address: string;
  sync_on_commit: boolean;
  interval: string;
  branch_filter?: string;
  last_update: string;
  last_error: string;
};
type PrRes = {
  number: number;
  html_url: string;
  state: string;
  merged: boolean;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
};
type PrFileRes = {
  filename: string;
  previous_filename?: string | null;
  status?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changes?: number | null;
  patch?: string | null;
};
type TreeEntry = { path: string; type: string; size?: number; sha: string };

const [MAX_TREE, MAX_PR_FILES, MAX_PATCH_BYTES] = [100_000, 100, 64 * 1024];
const MIGRATE_DISABLED = Object.fromEntries(
  ["mirror", "issues", "labels", "milestones", "pull_requests", "releases", "wiki", "lfs"].map(
    (k) => [k, false],
  ),
);
const FILE_STATUS: Record<string, PullRequestFileStatus> = {
  added: "added",
  deleted: "deleted",
  removed: "deleted",
  renamed: "renamed",
};

const toBranch = (v: BranchRes): BranchState => ({ name: v.name, headSha: v.commit.id });
const toSetupRepo = (v: SetupRepoRes) => ({
  defaultBranch: v.default_branch,
  empty: v.empty === true,
  description: v.description ?? "",
});
const toPR = (p: PrRes): PullRequestState => ({
  number: p.number,
  url: p.html_url,
  state: p.state,
  merged: p.merged,
  baseBranch: p.base.ref,
  baseSha: p.base.sha,
  headBranch: p.head.ref,
  headSha: p.head.sha,
});

function toMirror(v: MirrorRes): RepositoryMirror {
  const url = new URL(v.remote_address);
  url.username = url.password = url.search = url.hash = "";
  const ts = Date.parse(v.last_update);
  return {
    remoteName: v.remote_name,
    targetURL: url.toString(),
    syncOnCommit: v.sync_on_commit,
    interval: v.interval,
    branchFilter: v.branch_filter ?? "",
    lastAttempt: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null,
    failed: v.last_error.length > 0,
  };
}

function splitUnifiedDiff(diff: string): Map<string, string> {
  const patches = new Map<string, string>();
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const hunkStart = section.indexOf("\n@@ ");
    if (hunkStart === -1) continue;
    const header = section.slice(0, hunkStart);
    const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(header)?.[1]?.trim();
    const minus = /^--- (?:a\/)?(.+)$/m.exec(header)?.[1]?.trim();
    let path = plus && plus !== "/dev/null" ? plus : minus && minus !== "/dev/null" ? minus : "";
    if (path.startsWith('"') && path.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(path);
        if (typeof parsed === "string") path = parsed;
      } catch {}
    }
    const patch = path ? section.slice(hunkStart + 1).replace(/\n$/, "") : "";
    if (path && patch) patches.set(path, patch);
  }
  return patches;
}

function toPrFile(raw: PrFileRes, fallbackPatch?: string): PullRequestFile {
  const patch =
    typeof raw.patch === "string" && raw.patch.length > 0 ? raw.patch : (fallbackPatch ?? "");
  const [additions, deletions] = [
    Math.max(0, Math.trunc(raw.additions ?? 0)),
    Math.max(0, Math.trunc(raw.deletions ?? 0)),
  ];
  const prev = raw.previous_filename?.trim() || undefined;
  const truncated = patch.length > MAX_PATCH_BYTES;
  return {
    filename: raw.filename,
    ...(prev && prev !== raw.filename ? { previousFilename: prev } : {}),
    status: FILE_STATUS[(raw.status ?? "").toLowerCase()] ?? "modified",
    additions,
    deletions,
    changes: Math.max(additions + deletions, Math.trunc(raw.changes ?? 0)),
    patch: truncated ? patch.slice(0, MAX_PATCH_BYTES) : patch,
    truncated,
  };
}

const isConflict = (e: unknown) =>
  e instanceof ForgeHttpError && (e.status === 409 || e.status === 422);

const isLastTreePage = (
  res: Response,
  totalCount: number | undefined,
  pageLen: number,
  size: number,
) =>
  !/rel="next"/.test(res.headers.get("link") ?? "") &&
  (totalCount !== undefined ? size >= totalCount : pageLen < 1000);

const exceedsTreeBound = (totalCount: number | undefined, size: number) =>
  size > MAX_TREE || (totalCount !== undefined && totalCount > MAX_TREE);

const isTruncatedFinalTree = (
  truncated: boolean | undefined,
  totalCount: number | undefined,
  size: number,
) => Boolean(truncated && (totalCount === undefined || size < totalCount));

export function createForgejoClient(options: ForgeClientOptions) {
  const transport = createForgeTransport(options);

  const getBranch = (repo: ForgeRepository, branch: string) =>
    nullOnNotFound(async () =>
      toBranch(
        await transport.json<BranchRes>(repositoryPath(repo, `/branches/${segment(branch)}`)),
      ),
    );
  const getDefaultBranch = async (repo: ForgeRepository): Promise<BranchState> => {
    const { default_branch } = await transport.json<{ default_branch: string }>(
      repositoryPath(repo),
    );
    const branch = await getBranch(repo, default_branch);
    if (!branch) throw new Error("Forge default branch does not exist");
    return branch;
  };

  const getFileInfo = async (repo: ForgeRepository, path: string, ref: string) => {
    const v = await transport.json<{ content: string; sha: string }>(
      repositoryPath(repo, `/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`),
    );
    return { content: Buffer.from(v.content, "base64").toString(), sha: v.sha };
  };
  const getFile = async (repo: ForgeRepository, path: string, ref: string) =>
    (await getFileInfo(repo, path, ref)).content;

  async function listFiles(repo: ForgeRepository, commitSha: string) {
    const entries = new Map<string, TreeEntry>();
    for (let page = 1; page <= 1000; page++) {
      const res = await transport.response(
        repositoryPath(
          repo,
          `/git/trees/${segment(commitSha)}?recursive=true&page=${page}&per_page=1000`,
        ),
      );
      const value = (await res.json()) as {
        truncated?: boolean;
        total_count?: number;
        tree?: TreeEntry[] | null;
      };
      const pageEntries = Array.isArray(value.tree) ? value.tree : [];
      const before = entries.size;
      for (const e of pageEntries) entries.set(e.path, e);
      if (exceedsTreeBound(value.total_count, entries.size))
        throw new Error("Forge repository inventory exceeds its bound");
      if (isLastTreePage(res, value.total_count, pageEntries.length, entries.size)) {
        if (isTruncatedFinalTree(value.truncated, value.total_count, entries.size))
          throw new Error("Forge repository inventory exceeds its bound");
        return [...entries.values()]
          .filter((e) => e.type === "blob")
          .map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
      }
      if (before === entries.size)
        throw new Error("Forge repository inventory is incomplete: empty page");
    }
    throw new Error("Forge repository inventory is incomplete: pagination bound");
  }

  const getPullRequest = (repo: ForgeRepository, base: string, head: string) =>
    nullOnNotFound(async () =>
      toPR(
        await transport.json<PrRes>(
          repositoryPath(repo, `/pulls/${segment(base)}/${segment(head)}`),
        ),
      ),
    );

  const saveHook = async (
    repo: ForgeRepository,
    id: number | null,
    url: string,
    secret: string,
    branch: string,
    events: string[],
  ) =>
    (
      await transport.json<{ id: number }>(
        repositoryPath(repo, `/hooks${id === null ? "" : `/${id}`}`),
        {
          method: id === null ? "POST" : "PATCH",
          body: {
            ...(id === null ? { type: "forgejo" } : {}),
            active: true,
            events,
            branch_filter: branch,
            config: { url, content_type: "json", secret },
          },
        },
      )
    ).id;

  const mirrorInit = () => ({ signal: AbortSignal.timeout(180_000) });

  const needsUnifiedDiffFallback = (files: readonly PrFileRes[]) =>
    files.some(
      (f) =>
        (f.changes == null || Math.max((f.additions ?? 0) + (f.deletions ?? 0), f.changes) > 0) &&
        !(typeof f.patch === "string" && f.patch.length > 0),
    );

  const loadPullRequestFiles = async (
    repo: ForgeRepository,
    prNum: number,
    includePatches: boolean,
  ): Promise<CachedPrFiles> => {
    const collected: PrFileRes[] = [];
    for (let page = 1; page <= 3; page++) {
      const items = await transport.json<PrFileRes[]>(
        repositoryPath(repo, `/pulls/${prNum}/files?limit=50&page=${page}`),
      );
      const list = Array.isArray(items) ? items : [];
      collected.push(...list);
      if (collected.length > MAX_PR_FILES || list.length < 50) break;
    }
    const trimmed = collected.slice(0, MAX_PR_FILES);
    let fallback = new Map<string, string>();
    if (includePatches && needsUnifiedDiffFallback(trimmed)) {
      const res = await nullOnNotFound(() =>
        transport.response(repositoryPath(repo, `/pulls/${prNum}.diff`), {
          headers: { accept: "text/plain" },
        }),
      ).catch(() => null);
      const raw = res ? await boundedDiff(res) : undefined;
      if (raw !== undefined) fallback = splitUnifiedDiff(raw);
    }
    return {
      files: trimmed.map((f) => {
        const item = toPrFile(f, includePatches ? fallback.get(f.filename) : undefined);
        return includePatches ? item : { ...item, patch: "" };
      }),
      truncated: collected.length > MAX_PR_FILES,
    };
  };

  type CachedPrFiles = { files: PullRequestFile[]; truncated: boolean };
  const MAX_DIFF_CACHE_BYTES = 16 << 20;
  const MAX_DIFF_CACHE_ENTRIES = 32;
  const prDiffCache = new Map<string, { value: CachedPrFiles; bytes: number }>();
  const prDiffInflight = new Map<string, Promise<CachedPrFiles | null>>();
  let prDiffCacheBytes = 0;

  const touchDiffCache = (key: string): CachedPrFiles | undefined => {
    const hit = prDiffCache.get(key);
    if (!hit) return undefined;
    prDiffCache.delete(key);
    prDiffCache.set(key, hit);
    return hit.value;
  };
  const putDiffCache = (key: string, value: CachedPrFiles) => {
    let bytes = 0;
    for (const f of value.files) bytes += f.filename.length + f.patch.length + 128;
    if (bytes > MAX_DIFF_CACHE_BYTES) return;
    const prev = prDiffCache.get(key);
    if (prev) {
      prDiffCacheBytes -= prev.bytes;
      prDiffCache.delete(key);
    }
    prDiffCache.set(key, { value, bytes });
    prDiffCacheBytes += bytes;
    while (prDiffCache.size > MAX_DIFF_CACHE_ENTRIES || prDiffCacheBytes > MAX_DIFF_CACHE_BYTES) {
      const oldest = prDiffCache.keys().next().value;
      if (oldest === undefined) break;
      const entry = prDiffCache.get(oldest);
      prDiffCache.delete(oldest);
      if (entry) prDiffCacheBytes -= entry.bytes;
    }
  };

  return {
    ...createForgejoDiagnostics(transport, options.token),
    pushMirrors: {
      list: (repo: ForgeRepository): Promise<RepositoryMirror[]> =>
        collectPages(
          async (page) =>
            (
              await transport.json<MirrorRes[]>(
                repositoryPath(repo, `/push_mirrors?limit=50&page=${page}`),
              )
            ).map(toMirror),
          "Forgejo mirror listing is incomplete",
        ),
      create: async (
        repo: ForgeRepository,
        input: { targetURL: string; username: string; token: string },
      ) =>
        toMirror(
          await transport.json<MirrorRes>(repositoryPath(repo, "/push_mirrors"), {
            method: "POST",
            ...mirrorInit(),
            body: {
              remote_address: input.targetURL,
              remote_username: input.username,
              remote_password: input.token,
              interval: "1h",
              sync_on_commit: true,
              branch_filter: "",
              use_ssh: false,
            },
          }),
        ),
      remove: (repo: ForgeRepository, name: string) =>
        transport.del(repositoryPath(repo, `/push_mirrors/${segment(name)}`), mirrorInit()),
      sync: async (repo: ForgeRepository) =>
        void (await (
          await transport.response(repositoryPath(repo, "/push_mirrors-sync"), {
            method: "POST",
            ...mirrorInit(),
          })
        ).body?.cancel()),
    },
    setupRepository: (repo: ForgeRepository) =>
      nullOnNotFound(async () =>
        toSetupRepo(await transport.json<SetupRepoRes>(repositoryPath(repo))),
      ),
    deleteRepository: (repo: ForgeRepository) => transport.del(repositoryPath(repo)),
    async createSetupRepository(input: {
      repository: ForgeRepository;
      setupID: string;
      sourceURL?: string;
      importToken?: string;
      importUsername?: string;
    }) {
      const base = { description: `Kabiro Project setup ${input.setupID}`, private: true };
      const authFields = input.importToken
        ? input.importUsername
          ? { auth_username: input.importUsername, auth_password: input.importToken }
          : { auth_token: input.importToken }
        : {};
      return toSetupRepo(
        await transport.json<SetupRepoRes>(input.sourceURL ? "repos/migrate" : "user/repos", {
          method: "POST",
          signal: AbortSignal.timeout(input.sourceURL ? 300_000 : 10_000),
          body: input.sourceURL
            ? {
                ...base,
                ...MIGRATE_DISABLED,
                clone_addr: input.sourceURL,
                repo_name: input.repository.name,
                repo_owner: input.repository.owner,
                service: "git",
                ...authFields,
              }
            : { ...base, name: input.repository.name, default_branch: "main", auto_init: false },
        }),
      );
    },
    async createSetupFiles(input: {
      repository: ForgeRepository;
      branch: string;
      files: readonly { path: string; content: string }[];
      setupID: string;
    }) {
      if (
        !input.files.length ||
        input.files.length > 100 ||
        input.files.some((f) => hasInvalidRelativePath(f.path))
      )
        throw new ForgeConflictError("Invalid setup file set");
      await transport.json(repositoryPath(input.repository, "/contents"), {
        method: "POST",
        body: {
          branch: input.branch,
          message: `Initialize Kabiro Starter (${input.setupID})`,
          files: input.files.map((f) => ({
            operation: "create",
            path: f.path,
            content: Buffer.from(f.content).toString("base64"),
          })),
        },
      });
    },
    async upsertFile(input: {
      repository: ForgeRepository;
      branch: string;
      path: string;
      content: string;
      message: string;
    }): Promise<{ commitSha: string }> {
      if (hasInvalidRelativePath(input.path)) throw new ForgeConflictError("Invalid file path");
      const existing = await nullOnNotFound(() =>
        getFileInfo(input.repository, input.path, input.branch),
      );
      const res = await transport.json<{ commit?: { sha?: string } }>(
        repositoryPath(input.repository, "/contents"),
        {
          method: "POST",
          body: {
            branch: input.branch,
            message: input.message,
            files: [
              {
                operation: existing ? "update" : "create",
                path: input.path,
                content: Buffer.from(input.content).toString("base64"),
                ...(existing ? { sha: existing.sha } : {}),
              },
            ],
          },
        },
      );
      return { commitSha: res.commit?.sha ?? "" };
    },
    listPushHooks: (repo: ForgeRepository) =>
      collectPages(
        async (page) =>
          (
            await transport.json<
              Array<{
                id: number;
                active: boolean;
                events: string[];
                config?: Record<string, string>;
                url?: string;
                branch_filter?: string;
              }>
            >(repositoryPath(repo, `/hooks?limit=50&page=${page}`))
          ).map((v) => ({
            id: v.id,
            active: v.active,
            events: v.events,
            targetURL: v.config?.["url"] ?? v.url ?? "",
            branchFilter: v.branch_filter ?? "",
          })),
        "Repository hook inventory exceeds the supported limit",
        20,
      ),
    createPushHook: (
      repo: ForgeRepository,
      url: string,
      secret: string,
      branch: string,
      events = ["push"],
    ) => saveHook(repo, null, url, secret, branch, events),
    configurePushHook: (
      repo: ForgeRepository,
      id: number,
      url: string,
      secret: string,
      branch: string,
      events = ["push"],
    ) => saveHook(repo, id, url, secret, branch, events),
    getBranch,
    getDefaultBranch,
    async containsCommit(repo: ForgeRepository, branch: string, commit: string) {
      const compared = await transport.json<{ merge_base_commit: { sha: string } | null }>(
        repositoryPath(repo, `/compare/${segment(commit)}...${segment(branch)}`),
      );
      return compared.merge_base_commit?.sha === commit;
    },
    async commitRange(repo: ForgeRepository, baseSha: string, headSha: string) {
      const compared = await transport.json<{ commits?: Array<{ sha: string }> | null }>(
        repositoryPath(repo, `/compare/${segment(baseSha)}...${segment(headSha)}`),
      );
      return (compared.commits ?? []).map((c) => c.sha).filter(Boolean);
    },
    async ensureBranch(repo: ForgeRepository, branch: string, startSha: string) {
      try {
        const created = toBranch(
          await transport.json<BranchRes>(repositoryPath(repo, "/branches"), {
            method: "POST",
            body: { new_branch_name: branch, old_ref_name: startSha },
          }),
        );
        if (created.headSha !== startSha)
          throw new ForgeConflictError(
            `Branch ${branch} exists at ${created.headSha}, expected ${startSha}`,
          );
        return created;
      } catch (e) {
        if (!isConflict(e)) throw e;
        const existing = await getBranch(repo, branch);
        if (existing?.headSha === startSha) return existing;
        throw new ForgeConflictError(
          `Branch ${branch} exists at ${existing?.headSha ?? "unknown"}, expected ${startSha}`,
        );
      }
    },
    async protectBranch(input: {
      readonly repository: ForgeRepository;
      readonly branch: string;
      readonly writers?: readonly string[] | undefined;
      readonly merger?: string | undefined;
      readonly protectedFiles?: string | undefined;
    }) {
      const base = repositoryPath(input.repository, "/branch_protections");
      const endpoint = `${base}/${segment(input.branch)}`;
      const existing = await nullOnNotFound(() => transport.json(endpoint, { method: "GET" }));
      const writers = input.writers ?? [];
      return transport.json(existing === null ? base : endpoint, {
        method: existing === null ? "POST" : "PATCH",
        body: {
          rule_name: input.branch,
          enable_push: writers.length > 0,
          enable_push_whitelist: writers.length > 0,
          push_whitelist_usernames: [...writers].sort(),
          push_whitelist_teams: [],
          push_whitelist_deploy_keys: false,
          apply_to_admins: true,
          ...(input.merger !== undefined
            ? {
                enable_merge_whitelist: true,
                merge_whitelist_usernames: [input.merger],
                merge_whitelist_teams: [],
              }
            : {}),
          ...(input.protectedFiles !== undefined
            ? { protected_file_patterns: input.protectedFiles }
            : {}),
        },
      });
    },
    getPullRequest,
    listPullRequestFiles: (
      repo: ForgeRepository,
      prNum: number,
      options?: { includePatches?: boolean | undefined; cacheKey?: string | undefined },
    ) => {
      const includePatches = options?.includePatches !== false;
      const cacheKey =
        includePatches && options?.cacheKey
          ? `${repo.owner}/${repo.name}#${prNum}@${options.cacheKey}`
          : null;
      if (cacheKey) {
        const hit = touchDiffCache(cacheKey);
        if (hit) return Promise.resolve(hit);
        const pending = prDiffInflight.get(cacheKey);
        if (pending) return pending;
      }
      const load = nullOnNotFound(async () => {
        const result = await loadPullRequestFiles(repo, prNum, includePatches);
        if (cacheKey) putDiffCache(cacheKey, result);
        return result;
      });
      if (!cacheKey) return load;
      const tracked = load.finally(() => {
        if (prDiffInflight.get(cacheKey) === tracked) prDiffInflight.delete(cacheKey);
      });
      prDiffInflight.set(cacheKey, tracked);
      return tracked;
    },
    async getArchiveFiles(
      repo: ForgeRepository,
      ref: string,
      options?: {
        maxArchiveBytes?: number | undefined;
        maxFileBytes?: number | undefined;
        maxExtractedBytes?: number | undefined;
      },
    ): Promise<Map<string, string> | null> {
      const res = await nullOnNotFound(() =>
        transport.response(repositoryPath(repo, `/archive/${segment(ref)}.tar.gz`)),
      ).catch(() => null);
      if (!res?.ok) {
        await res?.body?.cancel().catch(() => {});
        return null;
      }
      const gz = await boundedBytes(res, options?.maxArchiveBytes ?? 16 << 20);
      if (!gz) return null;
      return parseTarGzFiles(
        gz,
        options?.maxFileBytes ?? 250_000,
        options?.maxExtractedBytes ?? 32 << 20,
      );
    },
    async ensurePullRequest(input: {
      repository: ForgeRepository;
      baseBranch: string;
      headBranch: string;
      expectedHeadSha: string;
      title: string;
      body: string;
    }) {
      try {
        return toPR(
          await transport.json<PrRes>(repositoryPath(input.repository, "/pulls"), {
            method: "POST",
            body: {
              base: input.baseBranch,
              head: input.headBranch,
              title: input.title,
              body: input.body,
            },
          }),
        );
      } catch (e) {
        if (!isConflict(e)) throw e;
        const existing = await getPullRequest(input.repository, input.baseBranch, input.headBranch);
        if (existing?.headSha === input.expectedHeadSha) return existing;
        throw new ForgeConflictError("Existing pull request does not match the Change commit");
      }
    },
    async mergeFastForward(
      repo: ForgeRepository,
      prNum: number,
      expectedHeadSha: string,
      defaultBranch: string,
      knownBranch?: BranchState | null,
    ) {
      const current =
        knownBranch !== undefined ? knownBranch : await getBranch(repo, defaultBranch);
      if (current?.headSha === expectedHeadSha) return current;
      await transport.response(repositoryPath(repo, `/pulls/${prNum}/merge`), {
        method: "POST",
        body: {
          Do: "fast-forward-only",
          head_commit_id: expectedHeadSha,
          delete_branch_after_merge: false,
        },
      });
      return { name: defaultBranch, headSha: expectedHeadSha };
    },
    getFileInfo,
    getFile,
    getOptionalFile: (repo: ForgeRepository, path: string, ref: string) =>
      nullOnNotFound(() => getFile(repo, path, ref)),
    listFiles,
    async getActionRun(repo: ForgeRepository, runID: number) {
      return nullOnNotFound(async () => {
        const r = await transport.json<{
          id: number;
          html_url: string;
          commit_sha: string;
          workflow_id: string;
          event: string;
          status: string;
        }>(actionsPath(repo, `/runs/${runID}`));
        return {
          id: r.id,
          url: r.html_url,
          commitSha: r.commit_sha,
          workflowID: r.workflow_id,
          event: r.event,
          status: r.status,
        } satisfies ActionRunState;
      });
    },
    async listActionRuns(repo: ForgeRepository, commitSha?: string) {
      const { workflow_runs } = await transport.json<{
        workflow_runs: Array<{
          id: number;
          html_url: string;
          commit_sha: string;
          workflow_id: string;
          event: string;
          status: string;
        }>;
      }>(
        actionsPath(
          repo,
          commitSha
            ? `/runs?head_sha=${encodeURIComponent(commitSha)}&limit=20`
            : "/runs?limit=200",
        ),
      );
      return workflow_runs
        .filter((r) => r.event === "pull_request")
        .map(
          (r): ActionRunState => ({
            id: r.id,
            url: r.html_url,
            commitSha: r.commit_sha,
            workflowID: r.workflow_id,
            event: r.event,
            status: r.status,
          }),
        );
    },
    async verificationJobHandle(repo: ForgeRepository, runID: number) {
      const jobs = await transport.json<
        Array<{ handle: string; runs_on: string[]; status: string }>
      >(actionsPath(repo, `/runs/${runID}/jobs`));
      const eligible = jobs.filter(
        (j) =>
          j.handle &&
          j.runs_on.includes("kabiro-verification") &&
          ["waiting", "running"].includes(j.status),
      );
      if (eligible.length !== 1 || !eligible[0])
        throw new Error("Verification requires one exact native job handle before runner creation");
      return eligible[0].handle;
    },
    registerEphemeralRunner: (repo: ForgeRepository, name: string): Promise<RunnerRegistration> =>
      transport.json<RunnerRegistration>(actionsPath(repo, "/runners"), {
        method: "POST",
        body: { name, description: "Kabiro Verification Sandbox", ephemeral: true },
      }),
    deleteRunner: (repo: ForgeRepository, runnerID: number) =>
      transport.del(actionsPath(repo, `/runners/${runnerID}`)),
  };
}
