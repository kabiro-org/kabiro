import type { PullRow } from "@rocicorp/zero";
import { z } from "zod";
import { desktopBackgroundKeys } from "#domain/interface/background";
import type { KabiroZeroSchema } from "#zero-schema";

export type Epic = Pick<
  PullRow<"epic", KabiroZeroSchema>,
  "id" | "projectId" | "parentId" | "title" | "description" | "version"
>;

export const projectSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  desktopBackgroundKey: z.enum(desktopBackgroundKeys),
  repositoryUrl: z.string(),
  defaultBranch: z.string(),
  actorTemplatePath: z.string(),
  createdAt: z.union([z.number(), z.string()]),
});

export type ProjectSummary = z.infer<typeof projectSchema>;
