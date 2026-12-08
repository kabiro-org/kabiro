import { boolean, enumeration, number, string } from "@rocicorp/zero";
import { drizzleZeroConfig } from "drizzle-zero";
import {
  epic,
  knowledgePage,
  type knowledgePageState,
  knowledgeRevision,
  project,
  projectMembership,
  ticket,
  ticketDependency,
  type ticketState,
} from "#db/schema";
import type { DesktopBackgroundKey } from "#domain/interface/background";

// Build-time allowlist. Only the seven UI-rendered planning and Wiki tables replicate through Zero.
// Provenance, credentials, secrets, lifecycle blobs and generated bodies never enter Zero or its WAL publication.
const tables = drizzleZeroConfig(
  {
    project,
    projectMembership,
    ticket,
    epic,
    ticketDependency,
    knowledgePage,
    knowledgeRevision,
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
        state: enumeration<(typeof ticketState.enumValues)[number]>(),
        version: number(),
        createdBy: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
        trashedAt: true,
        convertedToEpicId: true,
        responsibleUserId: true,
        trashStopPending: boolean().from("trash_stop_pending").optional(),
        trashError: true,
        requirementApprovalId: true,
        approvedRequirementRevisionId: true,
        approvedTechnicalDesignRevisionId: true,
        requirementApprovedBy: true,
        requirementApprovedAt: number().from("requirement_approved_at").optional(),
        approvedMonitoringIncidentId: true,
        approvedMonitoringPolicyId: true,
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
        state: enumeration<(typeof knowledgePageState.enumValues)[number]>(),
        version: number(),
        currentRevisionId: true,
        createdAt: number().from("created_at"),
        updatedAt: number().from("updated_at"),
      },
      knowledgeRevision: {
        id: true,
        pageId: true,
        ordinal: number(),
        title: true,
        body: true,
        createdAt: number().from("created_at"),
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
    knowledgePage: {
      members,
      currentRevision: [
        {
          sourceField: ["currentRevisionId"],
          destField: ["id"],
          destSchema: "knowledgeRevision",
          cardinality: "one",
        },
      ],
    },
    knowledgeRevision: {
      page: [
        {
          sourceField: ["pageId"],
          destField: ["id"],
          destSchema: "knowledgePage",
          cardinality: "one",
        },
      ],
    },
  },
} as const;
