import { and, eq } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  change,
  developmentWorkspace,
  project as projectTable,
  ticket,
  ticketRevision,
} from "#db/schema";
import { requirementDigest } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import { CommandError } from "../../shared/command-error";
import { resolveRepositoryRevision } from "../runtime/api";
import type { PersonalCodingSpace } from "./contracts";
import { readPersonalGitStatus } from "./personal-coding-sessions";
import type { createPersonalGit } from "./personal-git";

type Database = ReturnType<typeof createDatabase>;
type PersonalGit = ReturnType<typeof createPersonalGit>;

const SPACE_LABEL: Record<PersonalCodingSpace, string> = {
  system: "System Studio",
  agents: "Agents Studio",
  ide: "Workspace",
};

export type ShippedWorkspaceRecord = {
  projectID: string;
  userID: string;
  spaceLabel: string;
  title: string;
  branch: string;
  baseSha: string;
  ticketId: string;
  revisionId: string;
  changeId: string;
  canonicalSpec: string;
  contentDigest: string;
};

function resolveShipBranch(_currentBranch: string): { branch: string; needsCreate: boolean } {
  return {
    branch: `kabiro/change-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    needsCreate: true,
  };
}

function buildShippedRequirementSpec(input: {
  title: string;
  spaceLabel: string;
  branch: string;
  files: ReadonlyArray<{ path: string }>;
}): { canonicalSpec: string; contentDigest: string } {
  const changed = input.files.slice(0, 30).map((c) => c.path);
  const summary = [
    `${input.title} — shipped directly from ${input.spaceLabel} live workspace on branch \`${input.branch}\`.`,
    ...(changed.length > 0 ? ["", "Changed files:", ...changed.map((f) => `- \`${f}\``)] : []),
  ].join("\n");
  const firstCriterion =
    changed.length > 0
      ? `All ${input.files.length} workspace file change(s) (${changed.slice(0, 3).join(", ")}${input.files.length > 3 ? ", …" : ""}) are committed on branch ${input.branch} and pass Verification checks.`
      : `All commits on branch ${input.branch} pass Verification checks and Candidate Review.`;
  const canonicalSpec = canonicalRequirementContent({
    summary,
    acceptanceCriteria: [
      firstCriterion,
      "Candidate Review confirms the changes match the intended workspace update without unintended regressions.",
    ],
    nonGoals: [],
  });
  return { canonicalSpec, contentDigest: requirementDigest(canonicalSpec) };
}

async function persistShippedWorkspace(database: Database, r: ShippedWorkspaceRecord) {
  await database.client.begin(async (tx) => {
    const db = drizzleTransaction(tx);
    const [proj] = await db
      .select({ slug: projectTable.slug })
      .from(projectTable)
      .where(eq(projectTable.id, r.projectID))
      .limit(1);
    const now = new Date();
    const description = `Live ${r.spaceLabel} change on branch \`${r.branch}\` (${proj?.slug ?? "project"}).`;
    const baseRow = { projectId: r.projectID, createdBy: r.userID, createdAt: now };
    const bindRef = (kind: "ticket" | "requirement", referenceId: string, content: string) =>
      bindAttachmentReferencesIn(db, {
        projectId: r.projectID,
        actorId: r.userID,
        kind,
        referenceId,
        content,
        shared: true,
      });
    await db.insert(ticket).values({
      ...baseRow,
      id: r.ticketId,
      title: r.title,
      description,
      state: "ready",
      updatedAt: now,
    });
    await bindRef("ticket", r.ticketId, description);
    await db.insert(ticketRevision).values({
      id: r.revisionId,
      ticketId: r.ticketId,
      kind: "requirement",
      ordinal: 1,
      canonicalContent: r.canonicalSpec,
      contentDigest: r.contentDigest,
      createdBy: r.userID,
      createdAt: now,
    });
    await bindRef("requirement", r.revisionId, r.canonicalSpec);
    await db
      .update(ticket)
      .set({
        approvedRequirementRevisionId: r.revisionId,
        requirementApprovedBy: r.userID,
        requirementApprovedAt: now,
      })
      .where(eq(ticket.id, r.ticketId));
    await db.insert(change).values({
      ...baseRow,
      id: r.changeId,
      ticketId: r.ticketId,
      approvedRequirementRevisionId: r.revisionId,
      branchName: r.branch,
      baseSha: r.baseSha,
      state: "active",
    });
    await notifyInvalidation(tx, [
      ...ticketInvalidationEvents({
        projectId: r.projectID,
        ticketId: r.ticketId,
        planning: true,
        conversation: true,
      }),
      ...changeInvalidationEvents({
        projectId: r.projectID,
        changeId: r.changeId,
        ticketId: r.ticketId,
      }),
      { projectId: r.projectID, scope: "review", resourceId: r.ticketId },
    ]);
  });
}

async function resolveRecordedBranchBaseSha(
  database: Database,
  workspaceID: string,
  projectID: string,
  commitSha: string,
): Promise<string | null> {
  if (!database?.db || typeof database.db.select !== "function") return null;
  try {
    const [row] = await database.db
      .select({
        sourceRevision: developmentWorkspace.sourceRevision,
        repositoryUrl: projectTable.repositoryUrl,
        defaultBranch: projectTable.defaultBranch,
      })
      .from(developmentWorkspace)
      .innerJoin(projectTable, eq(projectTable.id, developmentWorkspace.projectId))
      .where(
        and(
          eq(developmentWorkspace.id, workspaceID),
          eq(developmentWorkspace.projectId, projectID),
        ),
      )
      .limit(1);
    if (!row) return null;
    const originHead = await resolveRepositoryRevision(row.repositoryUrl, row.defaultBranch).catch(
      () => null,
    );
    if (originHead && originHead !== commitSha) return originHead;
    return row.sourceRevision && row.sourceRevision !== commitSha ? row.sourceRevision : null;
  } catch {
    return null;
  }
}

async function resolveShipBaseSha(
  database: Database,
  params: {
    workspaceID: string;
    projectID: string;
    status: NonNullable<Awaited<ReturnType<typeof readPersonalGitStatus>>>;
    commitSha: string;
    onDefaultBranch: boolean;
  },
): Promise<string> {
  const { status, commitSha, onDefaultBranch } = params;
  if (status.files.length > 0 && status.head && status.head !== commitSha) return status.head;
  if (status.baseSha && status.baseSha !== commitSha) return status.baseSha;
  if (status.files.length === 0 && !onDefaultBranch && (status.commits?.length ?? 0) > 0) {
    const recorded = await resolveRecordedBranchBaseSha(
      database,
      params.workspaceID,
      params.projectID,
      commitSha,
    );
    if (recorded) return recorded;
    const ancestor = [...(status.commits ?? [])]
      .reverse()
      .find((c) => c.sha && c.sha !== commitSha);
    if (ancestor) return ancestor.sha;
  }
  return status.head || commitSha;
}

export async function shipWorkspaceToReview(
  database: Database,
  git: PersonalGit,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    space: PersonalCodingSpace;
    requestedTitle?: string | undefined;
  },
  persist: (record: ShippedWorkspaceRecord) => Promise<void> = (record) =>
    persistShippedWorkspace(database, record),
): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
  const status = await readPersonalGitStatus(git, params.workspaceID, params.userID);
  if (!status) throw new CommandError("unavailable", "Could not read Git status from workspace.");
  const onDefaultBranch =
    !status.branch ||
    status.branch === status.defaultBranch ||
    status.branch === "main" ||
    status.branch === "master";
  if (status.files.length === 0 && (onDefaultBranch || (status.commits?.length ?? 0) === 0))
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  const spaceLabel = SPACE_LABEL[params.space];
  const fileSummary =
    status.files
      .slice(0, 2)
      .map((c) => c.path)
      .join(", ") || status.branch;
  const title =
    params.requestedTitle?.trim() || `${spaceLabel}: update ${fileSummary}`.slice(0, 180);
  const headOpt = status.head ? { expectedHead: status.head } : {};
  const mutateGit = (
    action: Parameters<PersonalGit["mutate"]>[2],
    payload: Record<string, unknown>,
  ) =>
    git.mutate(params.workspaceID, params.userID, action, {
      commandID: crypto.randomUUID(),
      ...payload,
    });
  const { branch, needsCreate } = resolveShipBranch(status.branch);
  if (needsCreate)
    await mutateGit("branch-create", { targetBranch: branch, skipEnrich: true, ...headOpt });
  let committedStatus: { head?: string } | undefined;
  if (status.files.length > 0) {
    await mutateGit("stage", { skipEnrich: true, ...headOpt });
    committedStatus = (await mutateGit("commit", {
      message: title,
      skipEnrich: true,
      ...headOpt,
    })) as { head?: string } | undefined;
  }
  const postCommitHead =
    status.files.length > 0
      ? committedStatus?.head ||
        (await readPersonalGitStatus(git, params.workspaceID, params.userID))?.head ||
        status.head
      : status.head;
  const commitSha = postCommitHead || "0".repeat(40);
  await mutateGit("push", {
    skipEnrich: true,
    ...(postCommitHead ? { expectedHead: postCommitHead } : {}),
  });
  const baseSha = await resolveShipBaseSha(database, {
    workspaceID: params.workspaceID,
    projectID: params.projectID,
    status,
    commitSha,
    onDefaultBranch,
  });
  const ticketId = crypto.randomUUID();
  const changeId = crypto.randomUUID();
  const spec = buildShippedRequirementSpec({ title, spaceLabel, branch, files: status.files });
  await persist({
    projectID: params.projectID,
    userID: params.userID,
    spaceLabel,
    title,
    branch,
    baseSha,
    ticketId,
    revisionId: crypto.randomUUID(),
    changeId,
    ...spec,
  });
  return { ticketId, changeId, branch, commitSha };
}
