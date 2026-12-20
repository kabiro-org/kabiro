import type { ActionRunState, ForgeRepository, RunnerRegistration } from "./contracts";
import {
  collectPages,
  ForgeConflictError,
  type ForgeTransport,
  hasInvalidRelativePath,
  nullOnNotFound,
  repositoryPath,
} from "./forge-http";

type SetupRepoRes = { default_branch: string; empty?: boolean; description?: string };
const toSetupRepo = (v: SetupRepoRes) => ({
  defaultBranch: v.default_branch,
  empty: v.empty === true,
  description: v.description ?? "",
});

export function createForgeSetup(transport: ForgeTransport) {
  return {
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
          {
            signal: AbortSignal.timeout(input.sourceURL ? 300_000 : 10_000),
          },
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
  };
}

type HookRes = {
  id: number;
  active: boolean;
  events: string[];
  config?: Record<string, string>;
  url?: string;
  branch_filter?: string;
};

export function createForgeHooks(transport: ForgeTransport) {
  const save = async (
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

  return {
    listPushHooks: (repo: ForgeRepository) =>
      collectPages({
        maxPages: 20,
        overflowMessage: "Repository hook inventory exceeds the supported limit",
        async fetchPage(page) {
          const vals = await transport.json<HookRes[]>(
            `${repositoryPath(repo)}/hooks?limit=50&page=${page}`,
          );
          return vals.map((v) => ({
            id: v.id,
            active: v.active,
            events: v.events,
            targetURL: v.config?.["url"] ?? v.url ?? "",
            branchFilter: v.branch_filter ?? "",
          }));
        },
      }),
    createPushHook: (
      repo: ForgeRepository,
      url: string,
      secret: string,
      branch: string,
      events = ["push"],
    ) => save(repo, null, url, secret, branch, events),
    configurePushHook: (
      repo: ForgeRepository,
      id: number,
      url: string,
      secret: string,
      branch: string,
      events = ["push"],
    ) => save(repo, id, url, secret, branch, events),
  };
}

export function createForgeActions(transport: ForgeTransport) {
  return {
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
