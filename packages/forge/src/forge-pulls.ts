import { z } from "zod";
import type { BranchState, ForgeRepository, PullRequestState } from "./contracts";
import type { ForgeBranches, ForgeFiles } from "./forge-files";
import {
  branchProtectionPath,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
  ForgeHttpError,
  type ForgeTransport,
  isAmbiguousError,
  nonEmpty,
  nullOnNotFound,
  posInt,
  repositoryPath,
  segment,
  sha,
  splitProtectedPatterns,
  VERIFICATION_WORKFLOW_PATH,
} from "./forge-http";

const refSha = z.looseObject({ ref: nonEmpty, sha });
const pullRequestResponse = z.looseObject({
  number: posInt,
  html_url: z.url(),
  state: z.string(),
  merged: z.boolean(),
  base: refSha,
  head: refSha,
});

function parsePullRequest(value: unknown): PullRequestState {
  const parsed = pullRequestResponse.parse(value);
  return {
    number: parsed.number,
    url: parsed.html_url,
    state: parsed.state,
    merged: parsed.merged,
    baseBranch: parsed.base.ref,
    baseSha: parsed.base.sha,
    headBranch: parsed.head.ref,
    headSha: parsed.head.sha,
  };
}

const MERGE_RETRY_DELAYS_MS = [100, 150, 250, 400, 500] as const;
const MERGE_RETRY_MAX_WAIT_MS = 10_000;

export function createForgePullRequests(
  transport: ForgeTransport,
  branches: Pick<ForgeBranches, "getBranch" | "protectSetupWorkflow">,
  files: Pick<ForgeFiles, "getOptionalFile">,
) {
  const getPullRequest = (
    repository: ForgeRepository,
    base: string,
    head: string,
  ): Promise<PullRequestState | null> =>
    nullOnNotFound(async () =>
      parsePullRequest(
        await transport.json(
          `${repositoryPath(repository)}/pulls/${segment(base)}/${segment(head)}`,
        ),
      ),
    );

  async function postFastForwardMerge(
    repository: ForgeRepository,
    pullRequestNumber: number,
    expectedHeadSha: string,
  ) {
    // Forgejo answers 405 while it still computes whether the pull request can merge.
    for (let attempt = 0, waitedMs = 0; ; attempt += 1) {
      try {
        await transport.response(`${repositoryPath(repository)}/pulls/${pullRequestNumber}/merge`, {
          method: "POST",
          body: JSON.stringify({
            Do: "fast-forward-only",
            head_commit_id: expectedHeadSha,
            delete_branch_after_merge: false,
          }),
        });
        return;
      } catch (error) {
        const delayMs =
          MERGE_RETRY_DELAYS_MS[Math.min(attempt, MERGE_RETRY_DELAYS_MS.length - 1)] ?? 500;
        if (
          !(error instanceof ForgeHttpError && error.status === 405) ||
          waitedMs + delayMs > MERGE_RETRY_MAX_WAIT_MS
        )
          throw error;
        waitedMs += delayMs;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async function mergeFastForward(
    repository: ForgeRepository,
    pullRequestNumber: number,
    expectedHeadSha: string,
    defaultBranch: string,
    knownBranch?: BranchState | null,
  ) {
    const current =
      knownBranch !== undefined ? knownBranch : await branches.getBranch(repository, defaultBranch);
    if (current?.headSha === expectedHeadSha) return current;
    try {
      await postFastForwardMerge(repository, pullRequestNumber, expectedHeadSha);
    } catch (error) {
      if (isAmbiguousError(error))
        throw new ForgeAmbiguousWriteError("Pull request merge outcome is unknown");
      throw error;
    }
    return { name: defaultBranch, headSha: expectedHeadSha };
  }

  return {
    getPullRequest,
    async ensurePullRequest(input: {
      repository: ForgeRepository;
      baseBranch: string;
      headBranch: string;
      expectedHeadSha: string;
      title: string;
      body: string;
    }) {
      const existing = await getPullRequest(input.repository, input.baseBranch, input.headBranch);
      if (existing) {
        if (existing.headSha !== input.expectedHeadSha)
          throw new ForgeConflictError("Existing pull request does not match the Change commit");
        return existing;
      }
      try {
        return parsePullRequest(
          await transport.jsonBody(`${repositoryPath(input.repository)}/pulls`, "POST", {
            base: input.baseBranch,
            head: input.headBranch,
            title: input.title,
            body: input.body,
          }),
        );
      } catch (error) {
        if (error instanceof ForgeHttpError && (error.status === 409 || error.status === 422)) {
          const recovered = await getPullRequest(
            input.repository,
            input.baseBranch,
            input.headBranch,
          );
          if (recovered?.headSha === input.expectedHeadSha) return recovered;
          if (recovered)
            throw new ForgeConflictError("Recovered pull request has an unexpected head commit");
        }
        if (isAmbiguousError(error))
          throw new ForgeAmbiguousWriteError("Pull request creation outcome is unknown");
        throw error;
      }
    },
    async mergeInitialSetupWorkflow(
      repository: ForgeRepository,
      pullRequestNumber: number,
      expectedHeadSha: string,
      defaultBranch: string,
      baseCommit: string,
    ) {
      const current = await branches.getBranch(repository, defaultBranch);
      if (current?.headSha === expectedHeadSha) {
        await branches.protectSetupWorkflow(repository, defaultBranch);
        return current;
      }
      if (current?.headSha !== baseCommit)
        throw new ForgeConflictError("Main branch changed before initial setup merge");
      if (
        (await files.getOptionalFile(repository, VERIFICATION_WORKFLOW_PATH, baseCommit)) !== null
      )
        throw new ForgeConflictError(
          "Initial setup cannot replace an existing Verification workflow",
        );
      const endpoint = branchProtectionPath(repository, defaultBranch);
      const before = await transport.parse(
        endpoint,
        z.looseObject({ enable_push: z.boolean(), protected_file_patterns: z.string().optional() }),
      );
      if (before.enable_push)
        throw new ForgeConflictError("Main branch protection permits direct pushes");
      const patterns = splitProtectedPatterns(before.protected_file_patterns)
        .filter((pattern) => pattern !== VERIFICATION_WORKFLOW_PATH)
        .join(";");
      if (patterns !== (before.protected_file_patterns ?? "")) {
        await transport.jsonBody(endpoint, "PATCH", { protected_file_patterns: patterns });
      }
      let merged: BranchState | undefined;
      let primaryError: unknown;
      try {
        merged = await mergeFastForward(
          repository,
          pullRequestNumber,
          expectedHeadSha,
          defaultBranch,
          current,
        );
      } catch (cause) {
        primaryError = cause;
      }
      try {
        await branches.protectSetupWorkflow(repository, defaultBranch);
      } catch (restoreCause) {
        if (primaryError === undefined) throw restoreCause;
      }
      if (primaryError !== undefined) throw primaryError;
      return merged as BranchState;
    },
    mergeFastForward,
  };
}
