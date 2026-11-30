import { boolean, enumeration, json, number, string } from "@rocicorp/zero";
import { drizzleZeroConfig } from "drizzle-zero";
import {
  candidateReview,
  change,
  conversationEntry,
  deliveryApproval,
  developmentWorkspace,
  epic,
  knowledgePage,
  knowledgePageOutline,
  project,
  projectMembership,
  readVersion,
  requirementApproval,
  requirementRevision,
  runtimeAttempt,
  ticket,
  ticketConversation,
  ticketDependency,
  verification,
} from "#db/schema";
import type { DesktopBackgroundKey } from "#interface-domain/background";

// Build-time allowlist. Source provenance, credentials and secret/binding columns never enter Zero.
const tables = drizzleZeroConfig(
  {
    project,
    projectMembership,
    ticket,
    epic,
    ticketDependency,
    knowledgePage,
    knowledgePageOutline,
    readVersion,
    ticketConversation,
    conversationEntry,
    requirementRevision,
    requirementApproval,
    change,
    developmentWorkspace,
    runtimeAttempt,
    verification,
    candidateReview,
    deliveryApproval,
  },
  {
    suppressDefaultsWarning: true,
    tables: {
      project: {
        id: true,
        slug: true,
        name: true,
        desktopBackgroundKey: enumeration<DesktopBackgroundKey>().from("desktop_background_key"),
        repositoryUrl: true,
        defaultBranch: true,
        actorTemplatePath: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
      },
      projectMembership: {
        projectId: true,
        userId: true,
        role: enumeration<"developer" | "product-contributor">(),
        manageProject: boolean().from("manage_project"),
      },
      ticket: {
        id: true,
        projectId: true,
        epicId: true,
        title: true,
        description: string(),
        state: enumeration<"inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done">(),
        version: number(),
        createdBy: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
        trashedAt: true,
        convertedToEpicId: true,
        trashStopPending: boolean().from("trash_stop_pending").optional(),
        trashError: true,
      },
      epic: {
        id: true,
        projectId: true,
        parentId: true,
        title: true,
        description: string(),
        version: number(),
        createdBy: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
      },
      ticketDependency: {
        projectId: true,
        ticketId: true,
        prerequisiteId: true,
        createdBy: true,
        createdAt: number().from("created_at"),
      },
      knowledgePage: {
        id: true,
        projectId: true,
        slug: true,
        title: true,
        parentId: true,
        sortOrder: number().from("sort_order"),
        icon: enumeration<"knowledge" | "home" | "ticket" | "ide" | "preview" | "settings">(),
        metadataVersion: number().from("metadata_version"),
        state: enumeration<"active" | "archived">(),
        version: number(),
        currentBody: true,
        currentRevisionId: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
      },
      knowledgePageOutline: {
        id: true,
        projectId: true,
        slug: true,
        title: true,
        parentId: true,
        sortOrder: number().from("sort_order"),
        icon: enumeration<"knowledge" | "home" | "ticket" | "ide" | "preview" | "settings">(),
        metadataVersion: number().from("metadata_version"),
        state: enumeration<"active" | "archived">(),
        version: number(),
        currentRevisionId: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
      },
      readVersion: {
        projectId: true,
        audience: true,
        scope: enumeration<
          | "lifecycle"
          | "ticket"
          | "conversation"
          | "review"
          | "inbox"
          | "knowledge"
          | "inputs"
          | "sources"
          | "releases"
        >(),
        resourceId: true,
        revision: string(),
      },
      ticketConversation: {
        id: true,
        projectId: true,
        ticketId: true,
        mode: enumeration<"investigate" | "plan" | "build">(),
        version: number(),
        createdBy: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
        activeCodingContextId: true,
      },
      conversationEntry: {
        id: true,
        conversationId: true,
        ordinal: number(),
        kind: enumeration<
          "user-message" | "agent-message" | "question" | "answer" | "requirement" | "mode-change"
        >(),
        actor: enumeration<"user" | "project-agent" | "change-agent" | "system">(),
        mode: enumeration<"investigate" | "plan" | "build">(),
        body: true,
        visibility: enumeration<"all" | "developer">(),
        payload: json(),
        inReplyToEntryId: true,
        requirementRevisionId: true,
        createdBy: true,
        createdAt: number().from("created_at"),
      },
      requirementRevision: {
        id: true,
        ticketId: true,
        ordinal: number(),
        canonicalContent: true,
        contentDigest: true,
        createdBy: true,
        createdAt: number().from("created_at"),
      },
      requirementApproval: {
        id: true,
        ticketId: true,
        requirementRevisionId: true,
        technicalDesignRevisionId: true,
        approvedBy: true,
        approvedAt: number().from("approved_at"),
      },
      change: {
        id: true,
        projectId: true,
        ticketId: true,
        branchName: true,
        baseSha: true,
        runtimeAttemptId: true,
        state: enumeration<
          | "branch-pending"
          | "starting"
          | "active"
          | "cancelling"
          | "cancelled"
          | "failed"
          | "delivering"
          | "delivered"
        >(),
        version: number(),
        createdBy: true,
        createdAt: number().from("created_at"),
        cancelRequestedAt: true,
        cancelledAt: true,
        failure: true,
      },
      developmentWorkspace: {
        id: true,
        projectId: true,
        kind: enumeration<"personal" | "ticket">(),
        ownerUserId: true,
        ticketId: true,
        changeId: true,
        sourceBranch: true,
        sourceRevision: true,
        createdBy: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
        collaborationEnabled: boolean().from("collaboration_enabled"),
      },
      runtimeAttempt: {
        id: true,
        projectId: true,
        changeId: true,
        workspaceId: true,
        generation: number(),
        revision: true,
        state: enumeration<
          | "create-intended"
          | "starting"
          | "ready"
          | "pausing"
          | "paused"
          | "resuming"
          | "stop-intended"
          | "stopping"
          | "stopped"
          | "failed"
          | "cleanup-failed"
        >(),
        failure: true,
        declaredApps: json().from("declared_apps"),
        createdBy: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
        isolatedKind: enumeration<"staging" | "verification" | "publication">()
          .from("isolated_kind")
          .optional(),
        verificationId: true,
        readyAt: number().from("ready_at").optional(),
        appReadyAt: json().from("app_ready_at"),
      },
      verification: {
        id: true,
        changeId: true,
        commitSha: true,
        pullRequestNumber: number().from("pull_request_number"),
        workflowId: true,
        actionRunId: number().from("action_run_id").optional(),
        actionRunUrl: true,
        runtimeAttemptId: true,
        state: enumeration<"pending" | "runner-starting" | "running" | "passed" | "failed">(),
        summary: true,
        createdBy: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
        completedAt: number().from("completed_at").optional(),
      },
      candidateReview: {
        id: true,
        verificationId: true,
        ordinal: number(),
        changeId: true,
        commitSha: true,
        baseSha: true,
        createdBy: true,
        state: enumeration<"pending" | "running" | "passed" | "changes-requested" | "incomplete">(),
        uiRequired: boolean().from("ui_required"),
        createdAt: number().from("created_at"),
        completedAt: number().from("completed_at").optional(),
      },
      deliveryApproval: {
        id: true,
        changeId: true,
        verificationId: true,
        commitSha: true,
        approvedBy: true,
        approvedAt: number().from("approved_at"),
        candidateReviewId: true,
      },
    },
  },
);

const members = [
  {
    sourceField: ["projectId"],
    destField: ["projectId"],
    destSchema: "projectMembership",
    cardinality: "many",
  },
] as const;

// Authorization joins are deliberate product queries, not inferred foreign-key relationships.
export const schema = {
  ...tables,
  relationships: {
    project: { members: [{ ...members[0], sourceField: ["id"] }] },
    ticket: {
      members,
      dependents: [
        {
          sourceField: ["id"],
          destField: ["prerequisiteId"],
          destSchema: "ticketDependency",
          cardinality: "many",
        },
      ],
    },
    epic: { members },
    ticketDependency: { members },
    knowledgePage: { members },
    knowledgePageOutline: { members },
    readVersion: { members },
    ticketConversation: {
      members,
      entries: [
        {
          sourceField: ["id"],
          destField: ["conversationId"],
          destSchema: "conversationEntry",
          cardinality: "many",
        },
      ],
    },
    conversationEntry: {
      conversation: [
        {
          sourceField: ["conversationId"],
          destField: ["id"],
          destSchema: "ticketConversation",
          cardinality: "one",
        },
      ],
    },
    requirementRevision: {
      ticket: [
        {
          sourceField: ["ticketId"],
          destField: ["id"],
          destSchema: "ticket",
          cardinality: "one",
        },
      ],
    },
    requirementApproval: {
      ticket: [
        {
          sourceField: ["ticketId"],
          destField: ["id"],
          destSchema: "ticket",
          cardinality: "one",
        },
      ],
    },
    change: { members },
    developmentWorkspace: { members },
    runtimeAttempt: { members },
    verification: {
      change: [
        {
          sourceField: ["changeId"],
          destField: ["id"],
          destSchema: "change",
          cardinality: "one",
        },
      ],
    },
    candidateReview: {
      change: [
        {
          sourceField: ["changeId"],
          destField: ["id"],
          destSchema: "change",
          cardinality: "one",
        },
      ],
    },
    deliveryApproval: {
      change: [
        {
          sourceField: ["changeId"],
          destField: ["id"],
          destSchema: "change",
          cardinality: "one",
        },
      ],
    },
  },
} as const;
