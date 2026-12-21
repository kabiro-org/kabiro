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
  coalesce,
  collectPages,
  createForgeTransport,
  encodeRepoFilePath,
  ensureIdempotent,
  type ForgeClientOptions,
  ForgeConflictError,
  ForgeHttpError,
  type ForgeTransport,
  hasInvalidRelativePath,
  isTransientForgeError,
  nullOnNotFound,
  repositoryPath,
  segment,
  VERIFICATION_WORKFLOW_PATH,
} from "./forge-http";

export { ForgeConflictError, ForgeHttpError, isTransientForgeError, VERIFICATION_WORKFLOW_PATH };

type ContentRes = { content: string; encoding: string; sha: string };
type TreeEntry = { path: string; type: string; size?: number; sha: string };
type TreeRes = { truncated?: boolean; total_count?: number; tree: TreeEntry[] };
type BranchRes = { name: string; commit: { id: string } };
type ListedFile = { path: string; sha: string; size: number };
type SetupRepoRes = { default_branch: string; empty?: boolean; description?: string };
type HookRes = {
  id: number;
  active: boolean;
  events: string[];
  config?: Record<string, string>;
  url?: string;
  branch_filter?: string;
};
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
  previous_filename?: string | null | undefined;
  status?: string | null | undefined;
  additions?: number | null | undefined;
  deletions?: number | null | undefined;
  changes?: number | null | undefined;
  patch?: string | null | undefined;
};

const MAX_TREE = 100_000;
const MAX_PR_FILES = 100;
const MAX_PATCH_BYTES = 64 * 1024;
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const RETRY_DELAYS = [100, 150, 250, 400, 500] as const;
const FILE_STATUS: Record<string, PullRequestFileStatus> = {
  added: "added",
  deleted: "deleted",
  removed: "deleted",
  renamed: "renamed",
};

const repoKey = (r: ForgeRepository) => `${r.owner}\0${r.name}`;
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
  // Forgejo stores the native remote's credentials. Strip userinfo, query, and native Git errors.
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

function decodeDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  return trimmed;
}

function splitUnifiedDiff(diff: string): Map<string, string> {
  const patches = new Map<string, string>();
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const hunkStart = section.indexOf("\n@@ ");
    if (hunkStart === -1) continue;
    const header = section.slice(0, hunkStart);
    const plusMatch = /^\+\+\+ (?:b\/)?(.+)$/m.exec(header);
    const minusMatch = /^--- (?:a\/)?(.+)$/m.exec(header);
    const rawPath =
      plusMatch?.[1] && plusMatch[1].trim() !== "/dev/null"
        ? plusMatch[1]
        : minusMatch?.[1] && minusMatch[1].trim() !== "/dev/null"
          ? minusMatch[1]
          : "";
    if (!rawPath) continue;
    const patch = section.slice(hunkStart + 1).replace(/\n$/, "");
    if (patch) patches.set(decodeDiffPath(rawPath), patch);
  }
  return patches;
}

function toPrFile(raw: PrFileRes, fallbackPatch?: string): PullRequestFile {
  const patch =
    typeof raw.patch === "string" && raw.patch.length > 0 ? raw.patch : (fallbackPatch ?? "");
  const truncated = patch.length > MAX_PATCH_BYTES;
  const additions = Math.max(0, Math.trunc(raw.additions ?? 0));
  const deletions = Math.max(0, Math.trunc(raw.deletions ?? 0));
  const prev = raw.previous_filename?.trim() || undefined;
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

function createCommitCache<T>(max: number) {
  const cache = new Map<string, T>();
  const inFlight = new Map<string, Promise<T>>();
  return (ref: string, key: string, load: () => Promise<T>): Promise<T> => {
    if (!SHA_RE.test(ref)) return load();
    const hit = cache.get(key);
    if (hit !== undefined) return Promise.resolve(hit);
    return coalesce(inFlight, key, async () => {
      const value = await load();
      if (cache.size >= max) cache.delete(cache.keys().next().value as string);
      cache.set(key, value);
      return value;
    });
  };
}

export function createForgejoClient(
  options: ForgeClientOptions & { readonly transport?: ForgeTransport },
) {
  const transport = options.transport ?? createForgeTransport(options);
  const fileCache = createCommitCache<{ content: string; sha: string }>(256);
  const treeCache = createCommitCache<ListedFile[]>(32);
  const branchInFlight = new Map<string, Promise<BranchState>>();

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

  const getFileInfo = (repo: ForgeRepository, path: string, ref: string) =>
    fileCache(ref, `${repoKey(repo)}\0${ref}\0${path}`, async () => {
      const v = await transport.json<ContentRes>(
        `${repositoryPath(repo)}/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
      );
      return { content: Buffer.from(v.content, "base64").toString(), sha: v.sha };
    });
  const getFile = async (repo: ForgeRepository, path: string, ref: string) =>
    (await getFileInfo(repo, path, ref)).content;

  const isLastTreePage = (res: Response, value: TreeRes, size: number) =>
    !/rel="next"/.test(res.headers.get("link") ?? "") &&
    (value.total_count !== undefined ? size >= value.total_count : value.tree.length < 1000);

  const listFiles = (repo: ForgeRepository, commitSha: string): Promise<ListedFile[]> =>
    treeCache(commitSha, `${repoKey(repo)}\0${commitSha}`, async () => {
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

  const getPullRequest = (repo: ForgeRepository, base: string, head: string) =>
    nullOnNotFound(async () =>
      toPR(
        await transport.json<PrRes>(
          `${repositoryPath(repo)}/pulls/${segment(base)}/${segment(head)}`,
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
      await transport.jsonBody<HookRes>(
        `${repositoryPath(repo)}/hooks${id === null ? "" : `/${id}`}`,
        id === null ? "POST" : "PATCH",
        {
          ...(id === null ? { type: "forgejo" } : {}),
          active: true,
          events,
          branch_filter: branch,
          config: { url, content_type: "json", secret },
        },
      )
    ).id;

  const mirrorPath = (repo: ForgeRepository) => `${repositoryPath(repo)}/push_mirrors`;
  const mirrorWriteInit = () => ({ signal: AbortSignal.timeout(180_000) });

  return {
    ...createForgejoDiagnostics(transport, options.token),
    pushMirrors: {
      list: (repo: ForgeRepository): Promise<RepositoryMirror[]> =>
        collectPages({
          overflowMessage: "Forgejo mirror listing is incomplete",
          fetchPage: async (page) =>
            (await transport.json<MirrorRes[]>(`${mirrorPath(repo)}?limit=50&page=${page}`)).map(
              toMirror,
            ),
        }),
      create: async (
        repo: ForgeRepository,
        input: { targetURL: string; username: string; token: string },
      ) =>
        toMirror(
          await transport.jsonBody<MirrorRes>(
            mirrorPath(repo),
            "POST",
            {
              remote_address: input.targetURL,
              remote_username: input.username,
              remote_password: input.token,
              interval: "1h",
              sync_on_commit: true,
              branch_filter: "",
              use_ssh: false,
            },
            mirrorWriteInit(),
          ),
        ),
      async remove(repo: ForgeRepository, name: string) {
        if (!/^[a-zA-Z0-9_-]{1,200}$/.test(name)) throw new Error("Invalid mirror identity");
        const res = await nullOnNotFound(() =>
          transport.response(`${mirrorPath(repo)}/${segment(name)}`, {
            method: "DELETE",
            ...mirrorWriteInit(),
          }),
        );
        await res?.body?.cancel();
      },
      async sync(repo: ForgeRepository) {
        await (
          await transport.sendBody(`${mirrorPath(repo)}-sync`, "POST", undefined, mirrorWriteInit())
        ).body?.cancel();
      },
    },
    setupRepository: (repo: ForgeRepository) =>
      nullOnNotFound(async () =>
        toSetupRepo(await transport.json<SetupRepoRes>(repositoryPath(repo))),
      ),
    deleteRepository: (repo: ForgeRepository) => transport.deleteOptional(repositoryPath(repo)),
    async createSetupRepository(input: {
      repository: ForgeRepository;
      setupID: string;
      sourceURL?: string;
      importToken?: string;
    }) {
      const description = `Kabiro Project setup ${input.setupID}`;
      const payload = input.sourceURL
        ? {
            clone_addr: input.sourceURL,
            repo_name: input.repository.name,
            repo_owner: input.repository.owner,
            service: "git",
            mirror: false,
            private: true,
            description,
            issues: false,
            labels: false,
            milestones: false,
            pull_requests: false,
            releases: false,
            wiki: false,
            lfs: false,
            ...(input.importToken ? { auth_token: input.importToken } : {}),
          }
        : {
            name: input.repository.name,
            description,
            default_branch: "main",
            private: true,
            auto_init: false,
          };
      return toSetupRepo(
        await transport.jsonBody<SetupRepoRes>(
          input.sourceURL ? "repos/migrate" : "user/repos",
          "POST",
          payload,
          { signal: AbortSignal.timeout(input.sourceURL ? 300_000 : 10_000) },
        ),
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
      await transport.jsonBody(`${repositoryPath(input.repository)}/contents`, "POST", {
        branch: input.branch,
        message: `Initialize Kabiro Starter (${input.setupID})`,
        files: input.files.map((f) => ({
          operation: "create",
          path: f.path,
          content: Buffer.from(f.content).toString("base64"),
        })),
      });
    },
    listPushHooks: (repo: ForgeRepository) =>
      collectPages({
        maxPages: 20,
        overflowMessage: "Repository hook inventory exceeds the supported limit",
        fetchPage: async (page) =>
          (
            await transport.json<HookRes[]>(`${repositoryPath(repo)}/hooks?limit=50&page=${page}`)
          ).map((v) => ({
            id: v.id,
            active: v.active,
            events: v.events,
            targetURL: v.config?.["url"] ?? v.url ?? "",
            branchFilter: v.branch_filter ?? "",
          })),
      }),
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
    getDefaultBranchCached: (repo: ForgeRepository) =>
      coalesce(branchInFlight, repoKey(repo), () => getDefaultBranch(repo)),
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
    async protectBranch(input: {
      readonly repository: ForgeRepository;
      readonly branch: string;
      readonly writers?: readonly string[] | undefined;
      readonly merger?: string | undefined;
      readonly protectedFiles?: string | undefined;
    }) {
      const base = `${repositoryPath(input.repository)}/branch_protections`;
      const endpoint = `${base}/${segment(input.branch)}`;
      const existing = await nullOnNotFound(() => transport.json(endpoint, { method: "GET" }));
      const writers = input.writers ?? [];
      return transport.jsonBody(
        existing === null ? base : endpoint,
        existing === null ? "POST" : "PATCH",
        {
          rule_name: input.branch,
          enable_push: writers.length > 0,
          enable_push_whitelist: writers.length > 0,
          push_whitelist_usernames: [...writers].sort(),
          push_whitelist_teams: [],
          push_whitelist_deploy_keys: false,
          ...(input.merger !== undefined
            ? {
                enable_merge_whitelist: true,
                merge_whitelist_usernames: [input.merger],
                merge_whitelist_teams: [],
                apply_to_admins: true,
              }
            : {}),
          ...(input.protectedFiles !== undefined
            ? { protected_file_patterns: input.protectedFiles }
            : {}),
        },
      );
    },
    getPullRequest,
    listPullRequestFiles: (repo: ForgeRepository, prNum: number) =>
      nullOnNotFound(async () => {
        const collected: PrFileRes[] = [];
        for (let page = 1; page <= 3; page++) {
          const items = await transport.json<PrFileRes[]>(
            `${repositoryPath(repo)}/pulls/${prNum}/files?limit=50&page=${page}`,
          );
          const list = Array.isArray(items) ? items : [];
          collected.push(...list);
          if (collected.length > MAX_PR_FILES || list.length < 50) break;
        }
        const bounded = collected.slice(0, MAX_PR_FILES);
        let fallbackPatches: Map<string, string> | undefined;
        if (
          bounded.some(
            (f) =>
              (!f.patch || f.patch.length === 0) &&
              Math.max(0, Math.trunc(f.additions ?? 0)) +
                Math.max(0, Math.trunc(f.deletions ?? 0)) >
                0,
          )
        ) {
          const diffRes = await nullOnNotFound(() =>
            transport.response(`${repositoryPath(repo)}/pulls/${prNum}.diff`, {
              headers: { accept: "text/plain" },
            }),
          ).catch(() => null);
          if (diffRes) {
            const rawDiff = await diffRes.text();
            if (rawDiff.length > 0 && rawDiff.length <= MAX_DIFF_BYTES)
              fallbackPatches = splitUnifiedDiff(rawDiff);
          }
        }
        return {
          files: bounded.map((f) => toPrFile(f, fallbackPatches?.get(f.filename))),
          truncated: collected.length > MAX_PR_FILES,
        };
      }),
    ensurePullRequest: (input: {
      repository: ForgeRepository;
      baseBranch: string;
      headBranch: string;
      expectedHeadSha: string;
      title: string;
      body: string;
    }) =>
      ensureIdempotent({
        find: () => getPullRequest(input.repository, input.baseBranch, input.headBranch),
        matches: (existing) => existing.headSha === input.expectedHeadSha,
        create: async () =>
          toPR(
            await transport.jsonBody<PrRes>(`${repositoryPath(input.repository)}/pulls`, "POST", {
              base: input.baseBranch,
              head: input.headBranch,
              title: input.title,
              body: input.body,
            }),
          ),
        conflictMessage: (_v, recovered) =>
          recovered
            ? "Recovered pull request has an unexpected head commit"
            : "Existing pull request does not match the Change commit",
      }),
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
      for (let attempt = 0, waitedMs = 0; ; attempt += 1) {
        try {
          await transport.sendBody(`${repositoryPath(repo)}/pulls/${prNum}/merge`, "POST", {
            Do: "fast-forward-only",
            head_commit_id: expectedHeadSha,
            delete_branch_after_merge: false,
          });
          return { name: defaultBranch, headSha: expectedHeadSha };
        } catch (error) {
          const delayMs = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)] ?? 500;
          if (
            !(error instanceof ForgeHttpError && error.status === 405) ||
            waitedMs + delayMs > 10_000
          )
            throw error;
          waitedMs += delayMs;
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    },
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
        } else {
          const content = Buffer.from(file.content).toString("base64");
          batch.push(
            sha !== undefined
              ? { operation: "update", path: file.path, sha, content }
              : { operation: "create", path: file.path, content },
          );
        }
      }
      if (!batch.length) throw new Error("No repository file changes to commit");
      const res = await transport.jsonBody<{ commit: { sha: string } }>(
        `${repositoryPath(input.repository)}/contents`,
        "POST",
        { branch: input.branch, message: input.message, files: batch },
      );
      return { commitSha: res.commit.sha };
    },
    async listActionRuns(repo: ForgeRepository, commitSha: string) {
      const { workflow_runs } = await transport.json<{
        workflow_runs: Array<{
          id: number;
          html_url: string;
          commit_sha: string;
          workflow_id: string;
          event: string;
          status: string;
        }>;
      }>(`${repositoryPath(repo)}/actions/runs?head_sha=${encodeURIComponent(commitSha)}&limit=20`);
      return workflow_runs
        .filter((r) => r.commit_sha === commitSha && r.event === "pull_request")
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
    async verificationJobHandle(repo: ForgeRepository, runID: number, commitSha: string) {
      const base = `${repositoryPath(repo)}/actions/runs/${runID}`;
      const run = await transport.json<{
        id: number;
        commit_sha: string;
        workflow_id: string;
        event: string;
      }>(base);
      if (
        run.id !== runID ||
        run.commit_sha !== commitSha ||
        run.workflow_id !== "kabiro-verification.yml" ||
        run.event !== "pull_request"
      )
        throw new Error("Verification run context does not match");
      const jobs = await transport.json<
        Array<{ run_id: number; handle: string; runs_on: string[]; status: string }>
      >(`${base}/jobs`);
      const eligible = jobs.filter(
        (j) =>
          j.run_id === runID &&
          /^[A-Za-z0-9_-]{1,200}$/.test(j.handle) &&
          j.runs_on.includes("kabiro-verification") &&
          ["waiting", "running"].includes(j.status),
      );
      if (eligible.length !== 1 || !eligible[0])
        throw new Error("Verification requires one exact native job handle before runner creation");
      return eligible[0].handle;
    },
    registerEphemeralRunner: (repo: ForgeRepository, name: string): Promise<RunnerRegistration> =>
      transport.jsonBody<RunnerRegistration>(`${repositoryPath(repo)}/actions/runners`, "POST", {
        name,
        description: "Kabiro Verification Sandbox",
        ephemeral: true,
      }),
    deleteRunner: (repo: ForgeRepository, runnerID: number) =>
      transport.deleteOptional(`${repositoryPath(repo)}/actions/runners/${runnerID}`),
  };
}
