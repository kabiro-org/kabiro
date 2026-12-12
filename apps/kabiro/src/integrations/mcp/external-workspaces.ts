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
import type { ExternalCallContext, ExternalToolContext } from "./external";

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

const shaRegex = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export function registerWorkspaceControlTools(
  { services, tool }: ExternalToolContext,
  lifecycle: ReturnType<typeof createWorkspaceLifecycle>,
) {
  const { database, kabiroOrigin, runtimeHub } = services;

  const listWorkspaces = async (userID: string, projectID: string, limit: number) => {
    const db = drizzleTransaction(database.client);
    await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));
    const rows = await db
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

  const openWorkspace = async (
    call: ExternalCallContext,
    input: {
      workspaceID?: string | undefined;
      changeID?: string | undefined;
      projectID?: string | undefined;
    },
  ) => {
    if (!services.workspaceSources) {
      throw new CommandError("unavailable", "Workspace source service is unavailable");
    }
    const opened = input.workspaceID
      ? await services.workspaceSources.ensure(input.workspaceID, call.userID)
      : input.changeID
        ? await services.workspaceSources.ensureChange(input.changeID, call.userID)
        : input.projectID
          ? await services.workspaceSources.ensurePersonal(input.projectID, call.userID)
          : null;
    if (!opened) throw new CommandError("invalid", "Provide workspaceID, changeID, or projectID");
    const db = drizzleTransaction(database.client);
    const [attempt] = await db
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.workspaceId, opened.workspaceID),
          ne(runtimeAttempt.state, "provisioning"),
        ),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    const previews =
      attempt?.id && runtimeHub.ready(attempt.id)
        ? runtimeHub.appChannels(attempt.id).map((channel) => ({
            name: channel,
            url: appRuntimeOrigin(kabiroOrigin, attempt.id, channel),
          }))
        : [];
    return { ...opened, previews };
  };

  const getWorkspaceSsh = async (userID: string, workspaceID: string) => {
    const access = await database.client.begin((sql) =>
      workspaceAuthorityIn(sql, workspaceID, userID),
    );
    const [attempt] = await drizzleTransaction(database.client)
      .select({ meta: runtimeAttempt.meta })
      .from(runtimeAttempt)
      .where(
        and(eq(runtimeAttempt.workspaceId, workspaceID), ne(runtimeAttempt.state, "provisioning")),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    const intent =
      attempt?.meta &&
      typeof attempt.meta === "object" &&
      attempt.meta["bindingIntent"] &&
      typeof attempt.meta["bindingIntent"] === "object"
        ? (attempt.meta["bindingIntent"] as Record<string, unknown>)
        : undefined;
    const remoteFolder =
      typeof intent?.["workspaceFolder"] === "string" && intent["workspaceFolder"].startsWith("/")
        ? intent["workspaceFolder"]
        : DEFAULT_NATIVE_WORKSPACE_FOLDER;
    const ssh = resolvePublicSSHConfig(kabiroOrigin);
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
      sshCommand: workspaceSSHCommand({ host: ssh.host, port: ssh.port, workspaceID }),
      sshConfigSnippet: workspaceSSHConfigBlock({ host: ssh.host, port: ssh.port, workspaceID }),
      ideUrls: {
        vscode: workspaceLocalIDEURL("vscode", {
          host: ssh.host,
          port: ssh.port,
          workspaceID,
          remoteFolder,
        }),
        cursor: workspaceLocalIDEURL("cursor", {
          host: ssh.host,
          port: ssh.port,
          workspaceID,
          remoteFolder,
        }),
        zed: workspaceLocalIDEURL("zed", {
          host: ssh.host,
          port: ssh.port,
          workspaceID,
          remoteFolder,
        }),
      },
    };
  };

  const handleExecAction = async (
    userID: string,
    input: {
      action: "exec" | "execRead" | "execCancel";
      workspaceID?: string | undefined;
      requestID?: string | undefined;
      commandID?: string | undefined;
      command?: string | undefined;
      cwd?: string | undefined;
      stdoutOffset?: number | undefined;
      stderrOffset?: number | undefined;
    },
  ) => {
    if (!services.workspaceCommands) {
      throw new CommandError("unavailable", "Workspace command execution is unavailable");
    }
    if (input.action === "execRead") {
      if (!input.commandID) throw new CommandError("invalid", "commandID is required for execRead");
      return services.workspaceCommands.read(userID, {
        commandID: input.commandID,
        stdout: input.stdoutOffset ?? 0,
        stderr: input.stderrOffset ?? 0,
      });
    }
    if (input.action === "execCancel") {
      if (!input.commandID) {
        throw new CommandError("invalid", "commandID is required for execCancel");
      }
      return services.workspaceCommands.cancel(userID, input.commandID);
    }
    if (!input.workspaceID || !input.command) {
      throw new CommandError("invalid", "workspaceID and command are required for exec");
    }
    return services.workspaceCommands.start(userID, {
      requestID: input.requestID ?? crypto.randomUUID(),
      workspaceID: input.workspaceID,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: {},
    });
  };

  const handleMutatingWorkspace = async (
    call: ExternalCallContext,
    input: {
      action: "start" | "pause" | "resume" | "exec" | "execRead" | "execCancel";
      projectID?: string | undefined;
      workspaceID?: string | undefined;
      requestID?: string | undefined;
      commandID?: string | undefined;
      command?: string | undefined;
      cwd?: string | undefined;
      stdoutOffset?: number | undefined;
      stderrOffset?: number | undefined;
    },
  ) => {
    call.requireWorkScope();
    if (input.action === "exec" || input.action === "execRead" || input.action === "execCancel") {
      return handleExecAction(call.userID, { ...input, action: input.action });
    }
    const requestID = input.requestID ?? crypto.randomUUID();
    if (input.action === "start" || input.action === "resume") {
      if (Boolean(input.workspaceID) === Boolean(input.projectID)) {
        throw new CommandError("invalid", "Provide exactly one of workspaceID or projectID");
      }
      return lifecycle.start(
        call.userID,
        input.workspaceID
          ? { workspaceID: input.workspaceID, requestID }
          : { projectID: input.projectID as string, requestID },
      );
    }
    if (!input.workspaceID) throw new CommandError("invalid", "workspaceID is required");
    return lifecycle.pause(call.userID, { workspaceID: input.workspaceID, requestID });
  };

  // 10. workspace (list | open | start | pause | resume | ssh | exec | execRead | execCancel)
  tool(
    "workspace",
    "Manage Substrate Workspaces (list, open, start/resume, pause, get native OpenSSH coordinates, or run/read/cancel bounded headless commands).",
    z.strictObject({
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
    }),
    { readOnlyHint: false },
    async (input, call) => {
      if (input.action === "list") {
        if (!input.projectID) throw new CommandError("invalid", "projectID is required");
        return listWorkspaces(call.userID, input.projectID, input.limit);
      }
      if (input.action === "open") return openWorkspace(call, input);
      if (input.action === "ssh") {
        if (!input.workspaceID) throw new CommandError("invalid", "workspaceID is required");
        return getWorkspaceSsh(call.userID, input.workspaceID);
      }
      return handleMutatingWorkspace(call, { ...input, action: input.action });
    },
  );

  const formatPullRequest = (
    pullRequest: { number?: number | null; url?: string | null } | null,
  ) =>
    pullRequest && (pullRequest.number != null || pullRequest.url != null)
      ? { number: pullRequest.number ?? null, url: pullRequest.url ?? null }
      : null;

  // 11. delivery (status | submit)
  async function readChangeStatus(changeID: string, userID: string) {
    const db = drizzleTransaction(database.client);
    const [row] = await db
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
        deliveryApprovals: change.deliveryApprovals,
        pullRequest: query<{
          number?: number | null;
          url?: string | null;
        } | null>`${change.meta}->'pullRequest'`,
      })
      .from(change)
      .where(eq(change.id, changeID))
      .limit(1);
    if (!row) throw new CommandError("not-found", "Change not found");
    await database.client.begin((sql) => projectAccessIn(sql, userID, row.projectId));

    const [verifications, reviews, openThreads] = await Promise.all([
      db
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
        .limit(3),
      db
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
        .limit(3),
      db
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

    const {
      deliveryApprovals,
      pullRequest,
      commitSource,
      headSha,
      integrationBaseSha,
      commitError,
      ...changeRow
    } = row;
    const latestCommit = headSha
      ? {
          id: row.id,
          source: commitSource ?? "agent",
          state: commitError ? "failed" : "succeeded",
          commitSha: headSha,
        }
      : null;
    const approvals = [...deliveryApprovals]
      .sort((a, b) => Date.parse(b.approvedAt) - Date.parse(a.approvedAt))
      .slice(0, 5)
      .map((a) => ({ id: a.id, commitSha: a.commitSha, approvedAt: iso(a.approvedAt) }));
    const latestVerification = verifications[0];
    const latestReview = reviews[0];

    return {
      change: {
        ...changeRow,
        headSha,
        integrationBaseSha,
        commitError,
        createdAt: iso(changeRow.createdAt),
      },
      latestCommit,
      verification: latestVerification
        ? { ...latestVerification, completedAt: iso(latestVerification.completedAt) }
        : null,
      review: latestReview ? { ...latestReview, completedAt: iso(latestReview.completedAt) } : null,
      openReviewThreads: openThreads.map((t) => ({ ...t, createdAt: iso(t.createdAt) })),
      deliveryApprovals: approvals,
      recentCommits: latestCommit ? [latestCommit] : [],
      pullRequest: formatPullRequest(pullRequest),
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
        if (!services.workspaceSubmission) {
          throw new CommandError("unavailable", "Workspace submission service is unavailable");
        }
        if (
          !input.workspaceID ||
          !input.message ||
          !input.expectedHead ||
          !input.expectedRemoteHead
        ) {
          throw new CommandError(
            "invalid",
            "workspaceID, expectedHead, expectedRemoteHead, and message are required for submit",
          );
        }
        return services.workspaceSubmission.submit(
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

      if (!input.changeID) throw new CommandError("invalid", "changeID is required for status");
      return readChangeStatus(input.changeID, call.userID);
    },
  );
}
