import { z } from "zod";
import type { ActionRunState, ForgeRepository, RunnerRegistration } from "./contracts";
import {
  collectPages,
  ForgeConflictError,
  type ForgeTransport,
  hasInvalidRelativePath,
  nonEmpty,
  nullOnNotFound,
  posInt,
  repositoryPath,
  sha,
  withAmbiguousWrite,
} from "./forge-http";

const setupRepositoryResponse = z.looseObject({
  default_branch: nonEmpty,
  empty: z.boolean().optional(),
});

const toSetupRepository = (value: z.infer<typeof setupRepositoryResponse>) => ({
  defaultBranch: value.default_branch,
  empty: value.empty === true,
});

export function createForgeSetup(transport: ForgeTransport) {
  return {
    setupRepository: (repository: ForgeRepository, _setupID: string) =>
      nullOnNotFound(async () =>
        toSetupRepository(
          await transport.parse(repositoryPath(repository), setupRepositoryResponse),
        ),
      ),
    createSetupRepository: (input: {
      repository: ForgeRepository;
      setupID: string;
      sourceURL?: string;
      importToken?: string;
    }) =>
      withAmbiguousWrite(
        "Repository creation needs an identity check before continuing",
        async () => {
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
          return toSetupRepository(
            await transport.parseBody(
              input.sourceURL ? "repos/migrate" : "user/repos",
              "POST",
              payload,
              setupRepositoryResponse,
              { signal: AbortSignal.timeout(input.sourceURL ? 300_000 : 10_000) },
            ),
          );
        },
        true,
      ),
    async createSetupFiles(input: {
      repository: ForgeRepository;
      branch: string;
      files: readonly { path: string; content: string }[];
      setupID: string;
    }) {
      if (
        !input.files.length ||
        input.files.length > 100 ||
        input.files.some((file) => hasInvalidRelativePath(file.path))
      )
        throw new ForgeConflictError("Invalid setup file set");
      const files = input.files.map((file) => ({
        operation: "create",
        path: file.path,
        content: Buffer.from(file.content).toString("base64"),
      }));
      await withAmbiguousWrite("Starter initialization needs a source check", () =>
        transport.jsonBody(`${repositoryPath(input.repository)}/contents`, "POST", {
          branch: input.branch,
          message: `Initialize Kabiro Starter (${input.setupID})`,
          files,
        }),
      );
    },
  };
}

const hookResponse = z.looseObject({
  id: posInt,
  active: z.boolean(),
  events: z.array(z.string()),
  config: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  branch_filter: z.string().optional(),
});

type RepositoryPushHook = {
  id: number;
  active: boolean;
  events: string[];
  targetURL: string;
  branchFilter: string;
};

const pushHookConfig = (
  targetURL: string,
  secret: string,
  branch: string,
  events: string[] = ["push"],
) => ({
  active: true,
  events,
  branch_filter: branch,
  config: { url: targetURL, content_type: "json", secret },
});

export function createForgeHooks(transport: ForgeTransport) {
  return {
    listPushHooks: (repository: ForgeRepository): Promise<RepositoryPushHook[]> =>
      collectPages({
        maxPages: 20,
        overflowMessage: "Repository hook inventory exceeds the supported limit",
        async fetchPage(page) {
          const values = await transport.parse(
            `${repositoryPath(repository)}/hooks?limit=50&page=${page}`,
            z.array(hookResponse),
          );
          return values.map((v) => ({
            id: v.id,
            active: v.active,
            events: v.events,
            targetURL: v.config?.["url"] ?? v.url ?? "",
            branchFilter: v.branch_filter ?? "",
          }));
        },
      }),
    createPushHook: (
      repository: ForgeRepository,
      targetURL: string,
      secret: string,
      branch: string,
      events: string[] = ["push"],
    ) =>
      withAmbiguousWrite(
        "Push hook create outcome is unknown",
        async () =>
          (
            await transport.parseBody(
              `${repositoryPath(repository)}/hooks`,
              "POST",
              { type: "forgejo", ...pushHookConfig(targetURL, secret, branch, events) },
              hookResponse,
            )
          ).id,
      ),
    configurePushHook: async (
      repository: ForgeRepository,
      id: number,
      targetURL: string,
      secret: string,
      branch: string,
      events: string[] = ["push"],
    ) =>
      (
        await transport.parseBody(
          `${repositoryPath(repository)}/hooks/${id}`,
          "PATCH",
          pushHookConfig(targetURL, secret, branch, events),
          hookResponse,
        )
      ).id,
  };
}

const actionRunsResponse = z.looseObject({
  workflow_runs: z.array(
    z.looseObject({
      id: posInt,
      html_url: z.url(),
      commit_sha: sha,
      workflow_id: nonEmpty,
      event: nonEmpty,
      status: nonEmpty,
    }),
  ),
});
const runnerRegistrationResponse = z.object({
  id: posInt,
  uuid: z.uuid(),
  token: z.string().min(20),
});

export function createForgeActions(transport: ForgeTransport) {
  return {
    async listActionRuns(repository: ForgeRepository, commitSha: string) {
      const value = await transport.parse(
        `${repositoryPath(repository)}/actions/runs?head_sha=${encodeURIComponent(commitSha)}&limit=20`,
        actionRunsResponse,
      );
      // Forgejo's event filter omits synchronized PR runs. Check the returned exact context here.
      return value.workflow_runs
        .filter((run) => run.commit_sha === commitSha && run.event === "pull_request")
        .map(
          (run): ActionRunState => ({
            id: run.id,
            url: run.html_url,
            commitSha: run.commit_sha,
            workflowID: run.workflow_id,
            event: run.event,
            status: run.status,
          }),
        );
    },
    async verificationJobHandle(repository: ForgeRepository, runID: number, commitSha: string) {
      const run = await transport.json<{
        id: number;
        commit_sha: string;
        workflow_id: string;
        event: string;
      }>(`${repositoryPath(repository)}/actions/runs/${runID}`);
      if (
        run.id !== runID ||
        run.commit_sha !== commitSha ||
        run.workflow_id !== "kabiro-verification.yml" ||
        run.event !== "pull_request"
      )
        throw new Error("Verification run context does not match");
      const jobs = await transport.json<
        Array<{ run_id: number; handle: string; runs_on: string[]; status: string }>
      >(`${repositoryPath(repository)}/actions/runs/${runID}/jobs`);
      const eligible = jobs.filter(
        (job) =>
          job.run_id === runID &&
          /^[A-Za-z0-9_-]{1,200}$/.test(job.handle) &&
          job.runs_on.includes("kabiro-verification") &&
          ["waiting", "running"].includes(job.status),
      );
      const selected = eligible.at(0);
      if (eligible.length !== 1 || !selected)
        throw new Error("Verification requires one exact native job handle before runner creation");
      return selected.handle;
    },
    registerEphemeralRunner: (
      repository: ForgeRepository,
      name: string,
    ): Promise<RunnerRegistration> =>
      withAmbiguousWrite("Runner registration outcome is unknown", () =>
        transport.parseBody(
          `${repositoryPath(repository)}/actions/runners`,
          "POST",
          { name, description: "Kabiro Verification Sandbox", ephemeral: true },
          runnerRegistrationResponse,
        ),
      ),
    deleteRunner: (repository: ForgeRepository, runnerID: number) =>
      transport.deleteOptional(`${repositoryPath(repository)}/actions/runners/${runnerID}`),
  };
}
