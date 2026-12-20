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
const MERGE_RETRY_DELAYS_MS = [100, 150, 250, 400, 500] as const;
const MERGE_RETRY_MAX_WAIT_MS = 10_000;
const FILE_STATUS: Record<string, PullRequestFileStatus> = {
  added: "added",
  deleted: "deleted",
  removed: "deleted",
  renamed: "renamed",
};

const toPullRequest = (p: PullRequestResponse): PullRequestState => ({
  number: p.number,
  url: p.html_url,
  state: p.state,
  merged: p.merged,
  baseBranch: p.base.ref,
  baseSha: p.base.sha,
  headBranch: p.head.ref,
  headSha: p.head.sha,
});

function toPullRequestFile(raw: PullRequestFileResponse): PullRequestFile {
  const rawPatch = typeof raw.patch === "string" ? raw.patch : "";
  const truncated = rawPatch.length > MAX_PATCH_BYTES;
  const additions = Math.max(0, Math.trunc(raw.additions ?? 0));
  const deletions = Math.max(0, Math.trunc(raw.deletions ?? 0));
  const previous = raw.previous_filename?.trim() || undefined;
  return {
    filename: raw.filename,
    ...(previous && previous !== raw.filename ? { previousFilename: previous } : {}),
    status: FILE_STATUS[(raw.status ?? "").toLowerCase()] ?? "modified",
    additions,
    deletions,
    changes: Math.max(additions + deletions, Math.trunc(raw.changes ?? 0)),
    patch: truncated ? rawPatch.slice(0, MAX_PATCH_BYTES) : rawPatch,
    truncated,
  };
}

export function createForgePullRequests(
  transport: ForgeTransport,
  branches: Pick<ForgeBranches, "getBranch">,
) {
  const getPullRequest = (
    repo: ForgeRepository,
    base: string,
    head: string,
  ): Promise<PullRequestState | null> =>
    nullOnNotFound(async () =>
      toPullRequest(
        await transport.json<PullRequestResponse>(
          `${repositoryPath(repo)}/pulls/${segment(base)}/${segment(head)}`,
        ),
      ),
    );

  async function postFastForwardMerge(
    repo: ForgeRepository,
    pullRequestNumber: number,
    expectedHeadSha: string,
  ) {
    // Forgejo answers 405 while it still computes whether the pull request can merge.
    for (let attempt = 0, waitedMs = 0; ; attempt += 1) {
      try {
        await transport.sendBody(
          `${repositoryPath(repo)}/pulls/${pullRequestNumber}/merge`,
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

  return {
    getPullRequest,
    listPullRequestFiles: (
      repo: ForgeRepository,
      pullRequestNumber: number,
    ): Promise<{ files: PullRequestFile[]; truncated: boolean } | null> =>
      nullOnNotFound(async () => {
        const pageSize = 50;
        const collected: PullRequestFileResponse[] = [];
        for (let page = 1; page <= 3; page++) {
          const items = await transport.json<PullRequestFileResponse[]>(
            `${repositoryPath(repo)}/pulls/${pullRequestNumber}/files?limit=${pageSize}&page=${page}`,
          );
          const list = Array.isArray(items) ? items : [];
          collected.push(...list);
          if (collected.length > MAX_PR_FILES || list.length < pageSize) break;
        }
        return {
          files: collected.slice(0, MAX_PR_FILES).map(toPullRequestFile),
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
      }),
    async mergeFastForward(
      repo: ForgeRepository,
      pullRequestNumber: number,
      expectedHeadSha: string,
      defaultBranch: string,
      knownBranch?: BranchState | null,
    ) {
      const current =
        knownBranch !== undefined ? knownBranch : await branches.getBranch(repo, defaultBranch);
      if (current?.headSha === expectedHeadSha) return current;
      await postFastForwardMerge(repo, pullRequestNumber, expectedHeadSha);
      return { name: defaultBranch, headSha: expectedHeadSha };
    },
  };
}
