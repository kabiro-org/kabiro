import { z } from "zod";
import type { ActionRunState, ForgeRepository, RunnerRegistration } from "./contracts";
import {
  ForgeAmbiguousWriteError,
  type ForgeTransport,
  isAmbiguousError,
  nonEmpty,
  posInt,
  readAfterWrite,
  repositoryPath,
  sha,
} from "./forge-http";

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
