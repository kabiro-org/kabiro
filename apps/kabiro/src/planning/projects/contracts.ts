import { z } from "zod";
import { desktopBackgroundKeys } from "#domain/interface/background";
import type { PlanningEpic } from "../board/contracts";

export type Epic = Pick<
  PlanningEpic,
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
