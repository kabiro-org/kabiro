import type { DbExecutor } from "#db/client";
import {
  type InvalidationEvent,
  notifyInvalidation,
  projectCreatedInvalidationEvents,
} from "#db/invalidation";
import { project } from "#db/schema";
import { desktopBackgroundKeys } from "#domain/interface";
import { commitProjectRegistrationIn } from "../../platform/access/authority";

const projectFields = {
  id: project.id,
  slug: project.slug,
  name: project.name,
  desktopBackgroundKey: project.desktopBackgroundKey,
  repositoryUrl: project.repositoryUrl,
  defaultBranch: project.defaultBranch,
  actorTemplatePath: project.actorTemplatePath,
  createdAt: project.createdAt,
};

export type CreateProjectInInput = Pick<
  typeof project.$inferInsert,
  "id" | "slug" | "name" | "repositoryUrl" | "defaultBranch" | "actorTemplatePath" | "createdBy"
>;

export async function createProjectIn(db: DbExecutor, input: CreateProjectInInput) {
  const background =
    desktopBackgroundKeys[Math.floor(Math.random() * desktopBackgroundKeys.length)];
  if (!background) throw new Error("Project background catalogue is empty");
  const rows = await db
    .insert(project)
    .values({ ...input, desktopBackgroundKey: background })
    .returning(projectFields);
  if (!rows[0]) throw new Error("Project insert returned no row");
  await notifyInvalidation(db, projectCreatedInvalidationEvents(rows[0].id, input.createdBy));
  return rows;
}

export function commitRegisteredProjectIn<TCreated = Awaited<ReturnType<typeof createProjectIn>>>(
  db: DbExecutor,
  input: CreateProjectInInput,
  options?: {
    createProject?: (db: DbExecutor, input: CreateProjectInInput) => Promise<TCreated>;
    afterAccessEnqueued?: (db: DbExecutor, projectId: string) => Promise<void>;
    extraInvalidations?: InvalidationEvent[];
  },
): Promise<{ created: TCreated }> {
  const create =
    options?.createProject ??
    (createProjectIn as (db: DbExecutor, input: CreateProjectInInput) => Promise<TCreated>);
  return commitProjectRegistrationIn(db, input, {
    createProject: () => create(db, input),
    ...(options?.afterAccessEnqueued ? { afterAccessEnqueued: options.afterAccessEnqueued } : {}),
    ...(options?.extraInvalidations ? { extraInvalidations: options.extraInvalidations } : {}),
  });
}
