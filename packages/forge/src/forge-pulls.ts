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
  readAfterWrite,
  recoverIdempotentCreate,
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
    // Forgejo answers 405 while it still computes whether the pull request can merge. That
    // check ends within seconds, so ask again with progressive backoff before treating it as a refusal.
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

  async function runMergeFastForward(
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
      const observed = await readAfterWrite(
        error,
        () => branches.getBranch(repository, defaultBranch),
        "Pull request merge outcome is unknown",
      );
      if (observed?.headSha === expectedHeadSha) return observed;
      if (isAmbiguousError(error))
        throw new ForgeAmbiguousWriteError("Pull request merge outcome is unknown");
      throw error;
    }
    const observed = await branches.getBranch(repository, defaultBranch);
    if (observed?.headSha !== expectedHeadSha)
      throw new ForgeConflictError("Default branch did not advance to the approved commit");
    return observed;
  }

  function mergeFastForward(
    repository: ForgeRepository,
    pullRequestNumber: number,
    expectedHeadSha: string,
    defaultBranch: string,
  ) {
    return runMergeFastForward(repository, pullRequestNumber, expectedHeadSha, defaultBranch);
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
        if (
          existing.baseBranch !== input.baseBranch ||
          existing.headBranch !== input.headBranch ||
          existing.headSha !== input.expectedHeadSha
        )
          throw new ForgeConflictError("Existing pull request does not match the Change commit");
        return existing;
      }
      try {
        const created = parsePullRequest(
          await transport.jsonBody(`${repositoryPath(input.repository)}/pulls`, "POST", {
            base: input.baseBranch,
            head: input.headBranch,
            title: input.title,
            body: input.body,
          }),
        );
        if (created.headSha !== input.expectedHeadSha)
          throw new ForgeConflictError("Pull request was created for an unexpected commit");
        return created;
      } catch (error) {
        return recoverIdempotentCreate(error, {
          read: () => getPullRequest(input.repository, input.baseBranch, input.headBranch),
          matches: (recovered) => recovered.headSha === input.expectedHeadSha,
          unknownMessage: "Pull request creation outcome is unknown",
          conflictMessage: () => "Recovered pull request has an unexpected head commit",
        });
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
      const protection = z.object({
        rule_name: z.literal(defaultBranch),
        enable_push: z.literal(false),
        protected_file_patterns: z.string(),
      });
      const before = await transport.parse(endpoint, protection);
      const patterns = splitProtectedPatterns(before.protected_file_patterns)
        .filter((pattern) => pattern !== VERIFICATION_WORKFLOW_PATH)
        .join(";");
      let merged: Awaited<ReturnType<typeof mergeFastForward>> | undefined;
      let primaryError: unknown;
      try {
        // The workflow is proven absent at the exact confirmed source commit.
        // Keep push/merge authority and every other protected path unchanged.
        if (patterns !== before.protected_file_patterns) {
          await transport.jsonBody(endpoint, "PATCH", { protected_file_patterns: patterns });
          const observed = await transport.parse(endpoint, protection);
          if (observed.protected_file_patterns !== patterns)
            throw new ForgeConflictError("Initial setup protection change is unconfirmed");
        }
        merged = await runMergeFastForward(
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
      if (merged === undefined) throw new ForgeConflictError("Initial setup merge is unconfirmed");
      return merged;
    },
    mergeFastForward,
  };
}
