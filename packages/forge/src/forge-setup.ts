import { createHash } from "node:crypto";
import { z } from "zod";
import { setupFile } from "#domain/project";
import type { ActionRunState, ForgeRepository, RunnerRegistration } from "./contracts";
import type { ForgeBranches, ForgeFiles } from "./forge-files";
import {
  collectPages,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
  ForgeHttpError,
  type ForgeTransport,
  hasInvalidRelativePath,
  isAmbiguousError,
  nonEmpty,
  nullOnNotFound,
  ownerLoginSchema,
  posInt,
  readAfterWrite,
  repositoryPath,
  segment,
  sha,
} from "./forge-http";

const setupRepositoryResponse = z.looseObject({
  name: nonEmpty,
  default_branch: nonEmpty,
  owner: ownerLoginSchema,
  description: z.string(),
  private: z.boolean(),
  mirror: z.boolean(),
  empty: z.boolean().optional(),
});

function verifySetupRepositoryIdentity(
  value: z.infer<typeof setupRepositoryResponse>,
  repository: ForgeRepository,
  setupID: string,
  conflictMessage: string,
) {
  if (
    value.owner.login !== repository.owner ||
    value.name !== repository.name ||
    value.description !== `Kabiro Project setup ${setupID}` ||
    !value.private ||
    value.mirror
  )
    throw new ForgeConflictError(conflictMessage);
  return { defaultBranch: value.default_branch, empty: value.empty === true };
}

const setupFilesBatchPayload = (
  branch: string,
  message: string,
  files: readonly { path: string; content: string }[],
) => ({
  branch,
  message,
  files: files.map((file) => ({
    operation: "create",
    path: file.path,
    content: Buffer.from(file.content).toString("base64"),
  })),
});

export function gitBlobSha1(content: string | Uint8Array): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return createHash("sha1").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
}

export function createForgeSetup(
  transport: ForgeTransport,
  branches: Pick<ForgeBranches, "getBranch" | "ensureBranch">,
  files: Pick<ForgeFiles, "listFiles">,
) {
  return {
    setupRepository: (repository: ForgeRepository, setupID: string) =>
      nullOnNotFound(async () =>
        verifySetupRepositoryIdentity(
          await transport.parse(repositoryPath(repository), setupRepositoryResponse),
          repository,
          setupID,
          "Repository identity does not match this Project setup",
        ),
      ),
    async createSetupRepository(input: {
      repository: ForgeRepository;
      setupID: string;
      sourceURL?: string;
      importToken?: string;
    }) {
      // The caller must persist this exact identity before invoking this write.
      try {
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
        const value = await transport.parseBody(
          input.sourceURL ? "repos/migrate" : "user/repos",
          "POST",
          payload,
          setupRepositoryResponse,
          { signal: AbortSignal.timeout(input.sourceURL ? 120_000 : 10_000) },
        );
        return verifySetupRepositoryIdentity(
          value,
          input.repository,
          input.setupID,
          "Created repository has an unexpected identity",
        );
      } catch (error) {
        if (isAmbiguousError(error) || (error instanceof ForgeHttpError && error.status === 409))
          throw new ForgeAmbiguousWriteError(
            "Repository creation needs an identity check before continuing",
          );
        throw error;
      }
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
        input.files.some((file) => hasInvalidRelativePath(file.path))
      )
        throw new ForgeConflictError("Invalid setup file set");
      try {
        await transport.jsonBody(
          `${repositoryPath(input.repository)}/contents`,
          "POST",
          setupFilesBatchPayload(
            input.branch,
            `Initialize Kabiro Starter (${input.setupID})`,
            input.files,
          ),
        );
      } catch (error) {
        if (isAmbiguousError(error))
          throw new ForgeAmbiguousWriteError("Starter initialization needs a source check");
        throw error;
      }
    },
    async applySetupFiles(input: {
      repository: ForgeRepository;
      branch: string;
      baseCommit: string;
      files: readonly { path: string; content: string }[];
      proposalID: string;
    }) {
      const paths = new Set(input.files.map((file) => file.path));
      if (
        !input.files.length ||
        input.files.length > 6 ||
        paths.size !== input.files.length ||
        input.files.some((file) => !setupFile.safeParse(file).success)
      )
        throw new ForgeConflictError("Invalid confirmed setup file set");
      const branch =
        (await branches.getBranch(input.repository, input.branch)) ??
        (await branches.ensureBranch(input.repository, input.branch, input.baseCommit));
      const verify = async (commit: string) => {
        const value = await transport.parse(
          `${repositoryPath(input.repository)}/git/commits/${segment(commit)}`,
          z.looseObject({ parents: z.array(z.object({ sha })) }),
        );
        if (value.parents.length !== 1 || value.parents[0]?.sha !== input.baseCommit)
          throw new ForgeConflictError("Setup commit has an unexpected parent");
        const [before, after] = await Promise.all([
          files.listFiles(input.repository, input.baseCommit),
          files.listFiles(input.repository, commit),
        ]);
        if (
          before.some((file) => paths.has(file.path)) ||
          after.length !== before.length + paths.size
        )
          throw new ForgeConflictError("Setup would overwrite existing source");
        const afterByPath = new Map(after.map((file) => [file.path, file.sha]));
        for (const file of before)
          if (afterByPath.get(file.path) !== file.sha)
            throw new ForgeConflictError("Setup changed source outside its confirmed file set");
        for (const file of input.files)
          if (afterByPath.get(file.path) !== gitBlobSha1(file.content))
            throw new ForgeConflictError("Setup commit differs from the confirmed proposal");
        return commit;
      };
      if (branch.headSha !== input.baseCommit) return verify(branch.headSha);
      try {
        await transport.jsonBody(
          `${repositoryPath(input.repository)}/contents`,
          "POST",
          setupFilesBatchPayload(
            input.branch,
            `Configure Kabiro Project (${input.proposalID})`,
            input.files,
          ),
        );
      } catch (error) {
        const observed = await readAfterWrite(
          error,
          () => branches.getBranch(input.repository, input.branch),
          "Confirmed setup commit needs another source check",
        );
        if (observed && observed.headSha !== input.baseCommit) return verify(observed.headSha);
        if (isAmbiguousError(error))
          throw new ForgeAmbiguousWriteError("Confirmed setup commit needs another source check");
        throw error;
      }
      const observed = await branches.getBranch(input.repository, input.branch);
      if (!observed || observed.headSha === input.baseCommit)
        throw new ForgeAmbiguousWriteError("Confirmed setup commit is not visible yet");
      return verify(observed.headSha);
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

export type RepositoryPushHook = {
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
    async createPushHook(
      repository: ForgeRepository,
      targetURL: string,
      secret: string,
      branch: string,
      events: string[] = ["push"],
    ) {
      try {
        return (
          await transport.parseBody(
            `${repositoryPath(repository)}/hooks`,
            "POST",
            { type: "forgejo", ...pushHookConfig(targetURL, secret, branch, events) },
            hookResponse,
          )
        ).id;
      } catch (cause) {
        if (isAmbiguousError(cause))
          throw new ForgeAmbiguousWriteError("Push hook create outcome is unknown");
        throw cause;
      }
    },
    async configurePushHook(
      repository: ForgeRepository,
      id: number,
      targetURL: string,
      secret: string,
      branch: string,
      events: string[] = ["push"],
    ) {
      return (
        await transport.parseBody(
          `${repositoryPath(repository)}/hooks/${id}`,
          "PATCH",
          pushHookConfig(targetURL, secret, branch, events),
          hookResponse,
        )
      ).id;
    },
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
const runnerResponse = z.looseObject({
  id: posInt,
  uuid: z.uuid(),
  name: nonEmpty,
  ephemeral: z.boolean(),
  status: z.string(),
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
      const run = await transport.parse(
        `${repositoryPath(repository)}/actions/runs/${runID}`,
        z.object({
          id: z.literal(runID),
          commit_sha: z.literal(commitSha),
          workflow_id: z.literal("kabiro-verification.yml"),
          event: z.literal("pull_request"),
        }),
      );
      const jobs = await transport.parse(
        `${repositoryPath(repository)}/actions/runs/${runID}/jobs`,
        z.array(
          z.object({
            run_id: z.literal(run.id),
            handle: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
            runs_on: z.array(z.string()),
            status: z.string(),
          }),
        ),
      );
      const eligible = jobs.filter(
        (job) =>
          job.runs_on.includes("kabiro-verification") &&
          ["waiting", "running"].includes(job.status),
      );
      const selected = eligible.at(0);
      if (eligible.length !== 1 || !selected)
        throw new Error("Verification requires one exact native job handle before runner creation");
      return selected.handle;
    },
    async registerEphemeralRunner(
      repository: ForgeRepository,
      name: string,
    ): Promise<RunnerRegistration> {
      const runnersPath = `${repositoryPath(repository)}/actions/runners`;
      const register = () =>
        transport.parseBody(
          runnersPath,
          "POST",
          { name, description: "Kabiro Verification Sandbox", ephemeral: true },
          runnerRegistrationResponse,
        );
      try {
        return await register();
      } catch (error) {
        if (!isAmbiguousError(error)) throw error;
        const existing = await readAfterWrite(
          error,
          async () =>
            (await transport.parse(`${runnersPath}?limit=100`, z.array(runnerResponse))).filter(
              (runner) => runner.name === name,
            ),
          "Runner registration outcome is unknown",
        );
        for (const runner of existing)
          await transport.response(`${runnersPath}/${runner.id}`, { method: "DELETE" });
        try {
          return await register();
        } catch (retryError) {
          if (isAmbiguousError(retryError))
            throw new ForgeAmbiguousWriteError("Runner registration outcome is unknown");
          throw retryError;
        }
      }
    },
    async deleteRunner(repository: ForgeRepository, runnerID: number) {
      await transport.deleteOptional(`${repositoryPath(repository)}/actions/runners/${runnerID}`);
    },
  };
}
