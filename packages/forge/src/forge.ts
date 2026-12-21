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
  coalesce,
  collectPages,
  createForgeTransport,
  encodeRepoFilePath,
  ensureIdempotent,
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

const [MAX_TREE, MAX_PR_FILES, MAX_PATCH_BYTES, MAX_DIFF_BYTES] = [
  100_000,
  100,
  64 * 1024,
  4 * 1024 * 1024,
];
const SHA_RE = /^[0-9a-f]{40}$/;
const MIGRATE_DISABLED = Object.fromEntries(
  ["mirror", "issues", "labels", "milestones", "pull_requests", "releases", "wiki", "lfs"].map(
    (k) => [k, false],
  ),
);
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

function createCommitCache<T>(max: number) {
  const [cache, inFlight] = [new Map<string, T>(), new Map<string, Promise<T>>()];
  return (ref: string, key: string, load: () => Promise<T>): Promise<T> => {
    if (!SHA_RE.test(ref)) return load();
    const hit = cache.get(key);
    return hit !== undefined
      ? Promise.resolve(hit)
      : coalesce(inFlight, key, async () => {
          const value = await load();
          if (cache.size >= max) cache.delete(cache.keys().next().value as string);
          cache.set(key, value);
          return value;
        });
  };
}

const isLastTreePage = (
  res: Response,
  totalCount: number | undefined,
  pageLen: number,
  size: number,
) =>
  !/rel="next"/.test(res.headers.get("link") ?? "") &&
  (totalCount !== undefined ? size >= totalCount : pageLen < 1000);

export function createForgejoClient(options: ForgeClientOptions) {
  const transport = createForgeTransport(options);
  const fileCache = createCommitCache<{ content: string; sha: string }>(256);
  const treeCache = createCommitCache<Array<{ path: string; sha: string; size: number }>>(32);
  const branchInFlight = new Map<string, Promise<BranchState>>();

  const getBranch = (repo: ForgeRepository, branch: string) =>
    nullOnNotFound(async () =>
      toBranch(
        await transport.json<BranchRes>(repositoryPath(repo, `/branches/${segment(branch)}`)),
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
      const v = await transport.json<{ content: string; sha: string }>(
        repositoryPath(
          repo,
          `/contents/${encodeRepoFilePath(path)}?ref=${encodeURIComponent(ref)}`,
        ),
      );
      return { content: Buffer.from(v.content, "base64").toString(), sha: v.sha };
    });
  const getFile = async (repo: ForgeRepository, path: string, ref: string) =>
    (await getFileInfo(repo, path, ref)).content;

  async function fetchTree(repo: ForgeRepository, commitSha: string) {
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
        tree: TreeEntry[];
      };
      if (value.truncated) throw new Error("Forge repository inventory exceeds its bound");
      const before = entries.size;
      for (const e of value.tree) entries.set(e.path, e);
      if (entries.size > MAX_TREE) throw new Error("Forge repository inventory exceeds its bound");
      if (isLastTreePage(res, value.total_count, value.tree.length, entries.size))
        return [...entries.values()]
          .filter((e) => e.type === "blob")
          .map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
      if (before === entries.size)
        throw new Error("Forge repository inventory is incomplete: empty page");
    }
    throw new Error("Forge repository inventory is incomplete: pagination bound");
  }
  const listFiles = (repo: ForgeRepository, commitSha: string) =>
    treeCache(commitSha, `${repoKey(repo)}\0${commitSha}`, () => fetchTree(repo, commitSha));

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
    }) {
      const base = { description: `Kabiro Project setup ${input.setupID}`, private: true };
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
                ...(input.importToken ? { auth_token: input.importToken } : {}),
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
    getDefaultBranchCached: (repo: ForgeRepository) =>
      coalesce(branchInFlight, repoKey(repo), () => getDefaultBranch(repo)),
    ensureBranch: (repo: ForgeRepository, branch: string, startSha: string) =>
      ensureIdempotent(
        () => getBranch(repo, branch),
        (existing) => existing.headSha === startSha,
        async () =>
          toBranch(
            await transport.json<BranchRes>(repositoryPath(repo, "/branches"), {
              method: "POST",
              body: { new_branch_name: branch, old_ref_name: startSha },
            }),
          ),
        (existing) => `Branch ${branch} exists at ${existing.headSha}, expected ${startSha}`,
      ),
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
      });
    },
    getPullRequest,
    listPullRequestFiles: (repo: ForgeRepository, prNum: number) =>
      nullOnNotFound(async () => {
        const collected: PrFileRes[] = [];
        for (let page = 1; page <= 3; page++) {
          const items = await transport.json<PrFileRes[]>(
            repositoryPath(repo, `/pulls/${prNum}/files?limit=50&page=${page}`),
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
            transport.response(repositoryPath(repo, `/pulls/${prNum}.diff`), {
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
      ensureIdempotent(
        () => getPullRequest(input.repository, input.baseBranch, input.headBranch),
        (existing) => existing.headSha === input.expectedHeadSha,
        async () =>
          toPR(
            await transport.json<PrRes>(repositoryPath(input.repository, "/pulls"), {
              method: "POST",
              body: {
                base: input.baseBranch,
                head: input.headBranch,
                title: input.title,
                body: input.body,
              },
            }),
          ),
        (_v, recovered) =>
          recovered
            ? "Recovered pull request has an unexpected head commit"
            : "Existing pull request does not match the Change commit",
      ),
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
          await transport.response(repositoryPath(repo, `/pulls/${prNum}/merge`), {
            method: "POST",
            body: {
              Do: "fast-forward-only",
              head_commit_id: expectedHeadSha,
              delete_branch_after_merge: false,
            },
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
      const batch = input.files.flatMap(
        (file): Array<{ operation: string; path: string; sha?: string; content?: string }> => {
          const sha = shaByPath.get(file.path);
          if ("delete" in file)
            return sha !== undefined ? [{ operation: "delete", path: file.path, sha }] : [];
          const content = Buffer.from(file.content).toString("base64");
          return [
            sha !== undefined
              ? { operation: "update", path: file.path, sha, content }
              : { operation: "create", path: file.path, content },
          ];
        },
      );
      if (!batch.length) throw new Error("No repository file changes to commit");
      const res = await transport.json<{ commit: { sha: string } }>(
        repositoryPath(input.repository, "/contents"),
        {
          method: "POST",
          body: { branch: input.branch, message: input.message, files: batch },
        },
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
      }>(actionsPath(repo, `/runs?head_sha=${encodeURIComponent(commitSha)}&limit=20`));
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
