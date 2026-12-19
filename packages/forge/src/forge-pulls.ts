import type {
  BranchState,
  ForgeRepository,
  PullRequestFile,
  PullRequestFileStatus,
  PullRequestState,
} from "./contracts";
import type { ForgeBranches } from "./forge-files";
import {
  ensureIdempotent,
  ForgeHttpError,
  type ForgeTransport,
  nullOnNotFound,
  repositoryPath,
  segment,
  withAmbiguousWrite,
} from "./forge-http";

type RefSha = { ref: string; sha: string };
type PullRequestResponse = {
  number: number;
  html_url: string;
  state: string;
  merged: boolean;
  base: RefSha;
  head: RefSha;
};

function toPullRequest(parsed: PullRequestResponse): PullRequestState {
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

type PullRequestFileResponse = {
  filename: string;
  previous_filename?: string | null | undefined;
  status?: string | null | undefined;
  additions?: number | null | undefined;
  deletions?: number | null | undefined;
  changes?: number | null | undefined;
  patch?: string | null | undefined;
};

const MAX_PR_FILES = 100;
const MAX_PATCH_BYTES = 64 * 1024;

function normalizeFileStatus(status: string | null | undefined): PullRequestFileStatus {
  const normalized = (status ?? "").toLowerCase();
  if (normalized === "added") return "added";
  if (normalized === "deleted" || normalized === "removed") return "deleted";
  if (normalized === "renamed") return "renamed";
  return "modified";
}

function toPullRequestFile(raw: PullRequestFileResponse): PullRequestFile {
  const rawPatch = typeof raw.patch === "string" ? raw.patch : "";
  const truncated = rawPatch.length > MAX_PATCH_BYTES;
  const patch = truncated ? rawPatch.slice(0, MAX_PATCH_BYTES) : rawPatch;
  const additions = Math.max(0, Math.trunc(raw.additions ?? 0));
  const deletions = Math.max(0, Math.trunc(raw.deletions ?? 0));
  const changes = Math.max(additions + deletions, Math.trunc(raw.changes ?? 0));
  const previous = raw.previous_filename?.trim() || undefined;
  return {
    filename: raw.filename,
    ...(previous && previous !== raw.filename ? { previousFilename: previous } : {}),
    status: normalizeFileStatus(raw.status),
    additions,
    deletions,
    changes,
    patch,
    truncated,
  };
}

const MERGE_RETRY_DELAYS_MS = [100, 150, 250, 400, 500] as const;
const MERGE_RETRY_MAX_WAIT_MS = 10_000;

export function createForgePullRequests(
  transport: ForgeTransport,
  branches: Pick<ForgeBranches, "getBranch">,
) {
  const getPullRequest = (
    repository: ForgeRepository,
    base: string,
    head: string,
  ): Promise<PullRequestState | null> =>
    nullOnNotFound(async () =>
      toPullRequest(
        await transport.json<PullRequestResponse>(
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
        await transport.sendBody(
          `${repositoryPath(repository)}/pulls/${pullRequestNumber}/merge`,
          "POST",
          {
            Do: "fast-forward-only",
            head_commit_id: expectedHeadSha,
            delete_branch_after_merge: false,
          },
        );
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

  const listPullRequestFiles = async (
    repository: ForgeRepository,
    pullRequestNumber: number,
  ): Promise<{ files: PullRequestFile[]; truncated: boolean } | null> =>
    nullOnNotFound(async () => {
      const items = await transport.json<PullRequestFileResponse[]>(
        `${repositoryPath(repository)}/pulls/${pullRequestNumber}/files?limit=${MAX_PR_FILES + 1}`,
      );
      const list = Array.isArray(items) ? items : [];
      const truncated = list.length > MAX_PR_FILES;
      return {
        files: list.slice(0, MAX_PR_FILES).map(toPullRequestFile),
        truncated,
      };
    });

  return {
    getPullRequest,
    listPullRequestFiles,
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
          toPullRequest(
            await transport.jsonBody<PullRequestResponse>(
              `${repositoryPath(input.repository)}/pulls`,
              "POST",
              {
                base: input.baseBranch,
                head: input.headBranch,
                title: input.title,
                body: input.body,
              },
            ),
          ),
        conflictMessage: (_value, recovered) =>
          recovered
            ? "Recovered pull request has an unexpected head commit"
            : "Existing pull request does not match the Change commit",
        ambiguousMessage: "Pull request creation outcome is unknown",
      }),
    async mergeFastForward(
      repository: ForgeRepository,
      pullRequestNumber: number,
      expectedHeadSha: string,
      defaultBranch: string,
      knownBranch?: BranchState | null,
    ) {
      const current =
        knownBranch !== undefined
          ? knownBranch
          : await branches.getBranch(repository, defaultBranch);
      if (current?.headSha === expectedHeadSha) return current;
      await withAmbiguousWrite("Pull request merge outcome is unknown", () =>
        postFastForwardMerge(repository, pullRequestNumber, expectedHeadSha),
      );
      return { name: defaultBranch, headSha: expectedHeadSha };
    },
  };
}
