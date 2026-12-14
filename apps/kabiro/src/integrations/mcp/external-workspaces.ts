import { and, desc, eq, isNull, ne, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  candidateReview,
  change,
  developmentWorkspace,
  reviewFeedback,
  runtimeAttempt,
  ticket,
  verification,
} from "#db/schema";
import {
  DEFAULT_NATIVE_WORKSPACE_FOLDER,
  workspaceLocalIDEURL,
  workspaceSSHCommand,
  workspaceSSHConfigBlock,
  workspaceSSHHostAlias,
  workspaceSSHUsername,
} from "#domain/workspace";
import {
  type createWorkspaceLifecycle,
  resolvePublicSSHConfig,
  workspaceSubmissionInput,
} from "../../coding/workspace/api";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { ExternalToolContext } from "./external";
import { iso, requireArg, requireService } from "./external-factory";

const shaRegex = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

const workspaceToolInput = z.strictObject({
  action: z.enum([
    "list",
    "open",
    "start",
    "pause",
    "resume",
    "ssh",
    "exec",
    "execRead",
    "execCancel",
  ]),
  projectID: z.uuid().optional(),
  changeID: z.uuid().optional(),
  workspaceID: z.uuid().optional(),
  requestID: z.uuid().optional(),
  commandID: z.uuid().optional(),
  command: z.string().min(1).max(8_000).optional(),
  cwd: z.string().max(1_024).optional(),
  stdoutOffset: z.number().int().nonnegative().optional(),
  stderrOffset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(100).default(50),
});
type WorkspaceToolInput = z.output<typeof workspaceToolInput>;

export function registerWorkspaceControlTools(
  { services, tool }: ExternalToolContext,
  lifecycle: ReturnType<typeof createWorkspaceLifecycle>,
) {
  const { database, kabiroOrigin, runtimeHub } = services;
  const db = () => drizzleTransaction(database.client);
  const latestAttempt = (workspaceID: string) =>
    db()
      .select({ id: runtimeAttempt.id, meta: runtimeAttempt.meta })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.workspaceId, workspaceID))
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);

  const listWorkspaces = async (userID: string, projectID: string, limit: number) => {
    await projectDevelopmentAuthorityIn(database.client, userID, projectID);
    const rows = await db()
      .select({
        changeID: change.id,
        ticketID: ticket.id,
        title: ticket.title,
        state: change.state,
        workspaceID: developmentWorkspace.id,
      })
      .from(change)
      .innerJoin(ticket, eq(ticket.id, change.ticketId))
      .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
      .where(
        and(
          eq(change.projectId, projectID),
          isNull(change.cancelRequestedAt),
          isNull(ticket.trashedAt),
        ),
      )
      .orderBy(desc(change.createdAt))
      .limit(limit);
    return { workspaces: rows.map((row) => ({ ...row, prepared: Boolean(row.workspaceID) })) };
  };

  const openWorkspace = async (userID: string, input: WorkspaceToolInput) => {
    const sources = requireService(services.workspaceSources, "Workspace source");
    const opened = input.workspaceID
      ? await sources.ensure(input.workspaceID, userID)
      : input.changeID
        ? await sources.ensureChange(input.changeID, userID)
        : input.projectID
          ? await sources.ensurePersonal(input.projectID, userID)
          : null;
    if (!opened) throw new CommandError("invalid", "Provide workspaceID, changeID, or projectID");
    const [attempt] = await latestAttempt(opened.workspaceID);
    const previews =
      attempt?.id && runtimeHub.ready(attempt.id)
        ? runtimeHub.appChannels(attempt.id).map((name) => ({
            name,
            url: appRuntimeOrigin(kabiroOrigin, attempt.id, name),
          }))
        : [];
    return { ...opened, previews };
  };

  const getWorkspaceSsh = async (userID: string, workspaceID: string) => {
    const access = await database.client.begin((sql) =>
      workspaceAuthorityIn(sql, workspaceID, userID),
    );
    const [attempt] = await latestAttempt(workspaceID);
    const intent =
      attempt?.meta &&
      typeof attempt.meta === "object" &&
      typeof attempt.meta["bindingIntent"] === "object"
        ? (attempt.meta["bindingIntent"] as Record<string, unknown> | null)
        : null;
    const remoteFolder =
      typeof intent?.["workspaceFolder"] === "string" && intent["workspaceFolder"].startsWith("/")
        ? intent["workspaceFolder"]
        : DEFAULT_NATIVE_WORKSPACE_FOLDER;
    const ssh = resolvePublicSSHConfig(kabiroOrigin);
    const coords = { host: ssh.host, port: ssh.port, workspaceID, remoteFolder };
    return {
      workspaceID,
      kind: access.kind,
      canConnect: true,
      sshEnabled: ssh.enabled,
      sshHost: ssh.host,
      sshPort: ssh.port,
      sshUser: workspaceSSHUsername(workspaceID),
      workspaceFolder: remoteFolder,
      sshHostAlias: workspaceSSHHostAlias(workspaceID),
      sshCommand: workspaceSSHCommand(coords),
      sshConfigSnippet: workspaceSSHConfigBlock(coords),
      ideUrls: {
        vscode: workspaceLocalIDEURL("vscode", coords),
        cursor: workspaceLocalIDEURL("cursor", coords),
        zed: workspaceLocalIDEURL("zed", coords),
      },
    };
  };

  const handleExec = (userID: string, input: WorkspaceToolInput) => {
    const commands = requireService(services.workspaceCommands, "Workspace command execution");
    if (input.action === "execRead")
      return commands.read(userID, {
        commandID: requireArg(input.commandID, "commandID is required for execRead"),
        stdout: input.stdoutOffset ?? 0,
        stderr: input.stderrOffset ?? 0,
      });
    if (input.action === "execCancel")
      return commands.cancel(
        userID,
        requireArg(input.commandID, "commandID is required for execCancel"),
      );
    if (!input.workspaceID || !input.command)
      throw new CommandError("invalid", "workspaceID and command are required for exec");
    return commands.start(userID, {
      requestID: input.requestID ?? crypto.randomUUID(),
      workspaceID: input.workspaceID,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: {},
    });
  };

  tool(
    "workspace",
    "Manage Substrate Workspaces (list, open, start/resume, pause, get native OpenSSH coordinates, or run/read/cancel bounded headless commands).",
    workspaceToolInput,
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list")
        return listWorkspaces(
          call.userID,
          requireArg(input.projectID, "projectID is required"),
          input.limit,
        );
      if (input.action === "open") return openWorkspace(call.userID, input);
      if (input.action === "ssh")
        return getWorkspaceSsh(
          call.userID,
          requireArg(input.workspaceID, "workspaceID is required"),
        );
      call.requireWorkScope();
      if (input.action.startsWith("exec")) return handleExec(call.userID, input);
      const requestID = input.requestID ?? crypto.randomUUID();
      if (input.action === "pause")
        return lifecycle.pause(call.userID, {
          workspaceID: requireArg(input.workspaceID, "workspaceID is required"),
          requestID,
        });
      if (Boolean(input.workspaceID) === Boolean(input.projectID))
        throw new CommandError("invalid", "Provide exactly one of workspaceID or projectID");
      return lifecycle.start(
        call.userID,
        input.workspaceID
          ? { workspaceID: input.workspaceID, requestID }
          : { projectID: input.projectID as string, requestID },
      );
    },
  );

  async function readChangeStatus(changeID: string, userID: string) {
    const conn = db();
    const [row] = await conn
      .select({
        id: change.id,
        projectId: change.projectId,
        ticketId: change.ticketId,
        state: change.state,
        branchName: change.branchName,
        baseSha: change.baseSha,
        headSha: change.headSha,
        integrationBaseSha: change.integrationBaseSha,
        commitError: change.failure,
        commitSource: query<string | null>`${change.meta}->>'commitSource'`,
        createdAt: change.createdAt,
        deliveryApproval: change.deliveryApproval,
        pullRequest: query<{
          number?: number | null;
          url?: string | null;
        } | null>`${change.meta}->'pullRequest'`,
      })
      .from(change)
      .where(eq(change.id, changeID))
      .limit(1);
    if (!row) throw new CommandError("not-found", "Change not found");
    await projectAccessIn(conn, userID, row.projectId);

    const [[latestVerification], [latestReview], openThreads] = await Promise.all([
      conn
        .select({
          verificationID: verification.id,
          commitSha: verification.commitSha,
          state: verification.state,
          summary: verification.summary,
          completedAt: verification.completedAt,
        })
        .from(verification)
        .where(eq(verification.changeId, row.id))
        .orderBy(desc(verification.createdAt))
        .limit(1),
      conn
        .select({
          reviewID: candidateReview.id,
          commitSha: candidateReview.commitSha,
          state: candidateReview.state,
          result: candidateReview.result,
          completedAt: candidateReview.completedAt,
        })
        .from(candidateReview)
        .where(eq(candidateReview.changeId, row.id))
        .orderBy(desc(candidateReview.createdAt))
        .limit(1),
      conn
        .select({
          id: reviewFeedback.id,
          annotation: reviewFeedback.annotation,
          state: reviewFeedback.state,
          createdAt: reviewFeedback.createdAt,
        })
        .from(reviewFeedback)
        .where(and(eq(reviewFeedback.changeId, row.id), ne(reviewFeedback.state, "resolved")))
        .orderBy(desc(reviewFeedback.createdAt))
        .limit(20),
    ]);

    const { deliveryApproval, pullRequest, commitSource, ...changeRow } = row;
    const latestCommit = row.headSha
      ? {
          id: row.id,
          source: commitSource ?? "agent",
          state: row.commitError ? "failed" : "succeeded",
          commitSha: row.headSha,
        }
      : null;

    return {
      change: { ...changeRow, createdAt: iso(changeRow.createdAt) },
      latestCommit,
      verification: latestVerification
        ? { ...latestVerification, completedAt: iso(latestVerification.completedAt) }
        : null,
      review: latestReview ? { ...latestReview, completedAt: iso(latestReview.completedAt) } : null,
      openReviewThreads: openThreads.map((t) => ({ ...t, createdAt: iso(t.createdAt) })),
      deliveryApprovals: deliveryApproval
        ? [
            {
              id: deliveryApproval.id,
              commitSha: deliveryApproval.commitSha,
              approvedAt: iso(deliveryApproval.approvedAt),
            },
          ]
        : [],
      recentCommits: latestCommit ? [latestCommit] : [],
      pullRequest:
        pullRequest && (pullRequest.number != null || pullRequest.url != null)
          ? { number: pullRequest.number ?? null, url: pullRequest.url ?? null }
          : null,
    };
  }

  tool(
    "delivery",
    "Inspect exact-commit Verification, Review findings, and Delivery approvals for a Change, or submit a saved Workspace checkout.",
    z.strictObject({
      action: z.enum(["status", "submit"]),
      changeID: z.uuid().optional(),
      workspaceID: z.uuid().optional(),
      requestID: z.uuid().optional(),
      expectedHead: z.string().regex(shaRegex).optional(),
      expectedRemoteHead: z.string().regex(shaRegex).optional(),
      message: z.string().trim().min(1).max(240).optional(),
    }),
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "submit") {
        call.requireWorkScope();
        const submission = requireService(services.workspaceSubmission, "Workspace submission");
        if (
          !input.workspaceID ||
          !input.message ||
          !input.expectedHead ||
          !input.expectedRemoteHead
        )
          throw new CommandError(
            "invalid",
            "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit",
          );
        return submission.submit(
          call.userID,
          workspaceSubmissionInput.parse({
            workspaceID: input.workspaceID,
            requestID: input.requestID ?? crypto.randomUUID(),
            expectedHead: input.expectedHead,
            expectedRemoteHead: input.expectedRemoteHead,
            message: input.message,
          }),
        );
      }
      return readChangeStatus(
        requireArg(input.changeID, "changeID is required for status"),
        call.userID,
      );
    },
  );
}
