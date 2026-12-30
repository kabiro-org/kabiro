import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { ticket } from "#db/schema";
import { deterministicUuid } from "#domain/digests";
import { canonicalRequirementContent, countAcceptanceCriteria } from "#domain/requirement";
import { personalExecutionReceipt } from "../../agents/agent/git-handover";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { sha256Hex } from "../delivery/provenance";
import type { createPersonalGit } from "./personal-git";

type PersonalGit = ReturnType<typeof createPersonalGit>;
const shipping = createKeyedQueue();
export const personalCodingShipInput = z.strictObject({
  title: z.string().trim().min(1).max(180).optional(),
});
async function readStatus(git: PersonalGit, workspaceID: string, userID: string) {
  const status = await git.read(workspaceID, userID);
  if (!("files" in status))
    throw new CommandError("unavailable", "Could not read Git status from workspace.");
  return status;
}
function resolveBaseSha(
  status: Awaited<ReturnType<typeof readStatus>>,
  retainedBase: string,
  previous: { head: string | null; base: string | null } | undefined,
) {
  const ownBranch = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(retainedBase);
  const onDefault =
    !status.branch || [status.defaultBranch, "main", "master"].includes(status.branch);
  if (!status.files.length && (onDefault || (!ownBranch && !status.commits?.length)))
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  // A retry keeps the pre-commit base; subsequent work starts at the last shipped head.
  const retry = previous?.head === status.head && !status.files.length;
  const base = retry
    ? previous?.base
    : (previous?.head ??
      (ownBranch
        ? retainedBase
        : status.files.length
          ? status.head
          : (status.baseSha ??
            status.commits?.find((commit) => commit.sha !== status.head)?.sha ??
            status.head)));
  if (!base) throw new CommandError("conflict", "Workspace branch base is unavailable");
  return base;
}

export function shipWorkspaceToReview(
  database: ReturnType<typeof createDatabase>,
  git: PersonalGit,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    requestedTitle?: string | undefined;
  },
) {
  return shipping.run(params.workspaceID, async () => {
    const { userID, workspaceID, projectID } = params;
    const status = await readStatus(git, workspaceID, userID);
    const prefix = `kabiro/workspace-${workspaceID.replaceAll("-", "")}-`;
    const retainedBase = status.branch?.startsWith(prefix)
      ? (status.branch.slice(prefix.length).split("-")[0] ?? "")
      : "";
    const ownBranch = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(retainedBase);
    const [previous] = ownBranch
      ? await database.db
          .select({ id: ticket.id, head: ticket.headSha, base: ticket.baseSha })
          .from(ticket)
          .where(
            and(eq(ticket.projectId, projectID), eq(ticket.branchName, status.branch as string)),
          )
          .limit(1)
      : [];
    const baseSha = resolveBaseSha(status, retainedBase, previous);
    // Ticket identity is deterministic by workspace+commit; a fresh branch also
    // distinguishes different candidates authored from the same base.
    const retry = previous?.head === status.head && !status.files.length;
    const branch =
      ownBranch && (!previous || retry)
        ? (status.branch as string)
        : `${prefix}${baseSha}-${crypto.randomUUID().replaceAll("-", "")}`;
    const names = status.files
      .slice(0, 2)
      .map((file) => file.path)
      .join(", ");
    const title =
      params.requestedTitle?.trim() || `Workspace: update ${names || status.branch}`.slice(0, 180);
    const gitOp = (action: string, payload: Record<string, unknown> = {}) =>
      git.mutate(workspaceID, userID, action, {
        commandID: crypto.randomUUID(),
        skipEnrich: true,
        ...payload,
      });
    const expected = status.head ? { expectedHead: status.head } : {};
    if (status.branch !== branch)
      await gitOp("branch-create", { targetBranch: branch, ...expected });
    let commitSha = status.head;
    if (status.files.length) {
      await gitOp("stage", expected);
      commitSha = (await gitOp("commit", { message: title, ...expected })).head;
    }
    if (!commitSha) throw new CommandError("conflict", "Workspace commit could not be confirmed");
    const ticketId = deterministicUuid(`workspace-review:${workspaceID}:${commitSha}`);
    const changed = status.files.slice(0, 30).map((file) => file.path);
    const canonicalSpec = canonicalRequirementContent({
      summary: [
        `${title} — shipped from the live Workspace on branch \`${branch}\`.`,
        ...changed.map((file) => `- \`${file}\``),
      ].join("\n"),
      acceptanceCriteria: [
        `All workspace changes on branch ${branch} pass Verification checks.`,
        "Candidate Review confirms the changes match the intended workspace update without unintended regressions.",
      ],
      nonGoals: [],
    });
    // Persist the durable Ticket BEFORE any push. DB failure cannot orphan a remote
    // branch; retry validates this same workspace+commit identity without overwriting.
    await database.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ head: ticket.headSha, branch: ticket.branchName })
        .from(ticket)
        .where(and(eq(ticket.id, ticketId), eq(ticket.projectId, projectID)))
        .limit(1);
      if (existing) {
        if (existing.head !== commitSha || existing.branch !== branch)
          throw new CommandError(
            "conflict",
            "The shipped Ticket has changed; do not overwrite its branch",
          );
        return;
      }
      const now = new Date();
      await tx.insert(ticket).values({
        id: ticketId,
        projectId: projectID,
        title,
        description: `Live Workspace change on branch \`${branch}\`.`,
        currentContent: canonicalSpec,
        criteriaCount: countAcceptanceCriteria(canonicalSpec),
        state: "in-progress",
        requirementApprovedAt: now,
        requirementApprovedBy: userID,
        requirementDigest: sha256Hex(canonicalSpec),
        lastExecutionReceipt: personalExecutionReceipt(ticketId, commitSha, userID),
        branchName: branch,
        baseSha,
        headSha: commitSha,
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
      });
      await notifyInvalidation(tx, [
        ...ticketInvalidationEvents({
          projectId: projectID,
          ticketId,
          planning: true,
          conversation: true,
        }),
        ...changeInvalidationEvents({ projectId: projectID, changeId: ticketId, ticketId }),
        { projectId: projectID, scope: "review", resourceId: ticketId },
        { projectId: projectID, scope: "system" },
      ]);
    });
    const current = await readStatus(git, workspaceID, userID);
    if (current.head !== commitSha || current.branch !== branch)
      throw new CommandError(
        "conflict",
        "Workspace changed while shipping; the reserved Ticket was not pushed",
      );
    await gitOp("push", { expectedHead: commitSha });
    return { ticketId, changeId: ticketId, branch, commitSha };
  });
}
