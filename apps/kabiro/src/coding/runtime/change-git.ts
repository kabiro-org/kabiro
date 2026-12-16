import { z } from "zod";
import { personalGitStatus } from "#domain/workspace";
import type { RuntimeHub } from "./hub";

export const NO_CHANGES_TO_COMMIT = "workspace has no changes to commit";

const commitShaSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);

export type ChangeGitTransport = (
  attemptID: string,
  operation: Record<string, string> & {
    operationId: string;
    action: "git-prepare-commit" | "git-prepare-integration" | "git-push";
    expectedSha: string;
  },
) => Promise<{ commitSHA?: string | undefined; remoteSHA?: string | undefined }>;

export async function readWorkspaceGitStatus(
  hub: Pick<RuntimeHub, "parentOperation">,
  attemptID: string,
  branch: string,
) {
  const status = await hub.parentOperation(attemptID, {
    operationId: crypto.randomUUID(),
    action: "workspace-git",
    data: JSON.stringify({ action: "status", branch }),
  });
  return personalGitStatus.parse(JSON.parse(status.data ?? "null"));
}

export async function prepareAndPushChangeCommit(
  transport: ChangeGitTransport,
  input: {
    attemptID: string;
    operationId: string;
    prepareAction: "git-prepare-commit" | "git-prepare-integration";
    expectedPrepareSha: string;
    expectedPushSha?: string | undefined;
    mergeParentSha?: string | undefined;
    commitMessage: string;
    authorName: string;
    authorEmail: string;
    branch: string;
    repositoryURL: string;
    username: string;
    password: string;
    missingCommitError?: string | undefined;
    unconfirmedPushError?: string | undefined;
    beforePush?: ((commitSHA: string) => Promise<"push" | "already-pushed">) | undefined;
    confirmRemote?:
      | ((commitSHA: string, remoteSHA: string | undefined) => Promise<boolean>)
      | undefined;
  },
): Promise<string> {
  const prepareOp: Record<string, string> & {
    operationId: string;
    action: "git-prepare-commit" | "git-prepare-integration";
    expectedSha: string;
  } = {
    operationId: input.operationId,
    action: input.prepareAction,
    expectedSha: input.expectedPrepareSha,
    commitMessage: input.commitMessage,
    authorName: input.authorName,
    authorEmail: input.authorEmail,
    ...(input.mergeParentSha !== undefined ? { mergeParentSha: input.mergeParentSha } : {}),
    ...(input.prepareAction === "git-prepare-integration"
      ? {
          commitSha: "",
          repositoryURL: input.repositoryURL,
          branch: input.branch,
          username: input.username,
          password: input.password,
        }
      : {}),
  };
  const prepared = await transport(input.attemptID, prepareOp);
  if (!prepared.commitSHA) {
    throw new Error(input.missingCommitError ?? "Runtime returned no commit identity");
  }
  const commitSHA = commitShaSchema.parse(prepared.commitSHA);
  if (input.beforePush && (await input.beforePush(commitSHA)) === "already-pushed") {
    return commitSHA;
  }
  const pushed = await transport(input.attemptID, {
    operationId: input.operationId,
    action: "git-push",
    branch: input.branch,
    expectedSha: input.expectedPushSha ?? input.expectedPrepareSha,
    commitSha: commitSHA,
    repositoryURL: input.repositoryURL,
    username: input.username,
    password: input.password,
    commitMessage: input.commitMessage,
    authorName: input.authorName,
    authorEmail: input.authorEmail,
    ...(input.mergeParentSha !== undefined ? { mergeParentSha: input.mergeParentSha } : {}),
  });
  const confirmed = input.confirmRemote
    ? await input.confirmRemote(commitSHA, pushed.remoteSHA)
    : pushed.remoteSHA === commitSHA;
  if (!confirmed) {
    throw new Error(input.unconfirmedPushError ?? "Remote commit was not confirmed");
  }
  return commitSHA;
}
