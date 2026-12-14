import { and, desc, eq, sql } from "drizzle-orm";
import { type createDatabase, isUniqueViolation } from "#db/client";
import { project } from "#db/schema";
import { createRegisterProjectInput, type RegisterProjectInput } from "#domain/project";
import { requireActiveAccountIn, requireSystemManagerIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { kabiroForgeSource } from "../knowledge/forge-source";
import { projectSchema } from "./contracts";
import { commitRegisteredProjectIn, projectFields, visibleProjectsWhere } from "./creation";

type Database = ReturnType<typeof createDatabase>;

export type ProjectServiceDependencies = {
  database: Database;
  localRepositoryOrigin: string;
  publicRepositoryOrigin?: string;
  onRegistered(projectID: string, userID: string, recovering: boolean): Promise<void>;
  forgeOwner: string;
  readDefaultBranch(repository: { owner: string; name: string }): Promise<string>;
};

type ProjectRow = Pick<typeof project.$inferSelect, keyof typeof projectFields>;

export function createProjectService(dependencies: ProjectServiceDependencies) {
  const registerProjectInput = createRegisterProjectInput(dependencies.localRepositoryOrigin);
  const dto = (row: ProjectRow) =>
    projectSchema.parse({
      ...row,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    });
  return {
    async recover() {
      const { db } = dependencies.database;
      const projects = await db
        .select({ id: project.id, userID: project.createdBy })
        .from(project)
        .where(
          and(
            sql`${project.setupReadiness}->'configuration'->>'state' = 'pending'`,
            sql`(${project.setupState}->'repositoryIntent') IS NULL`,
          ),
        );
      for (const project of projects)
        await dependencies.onRegistered(project.id, project.userID, true);
    },
    async list(userID: string) {
      const { db } = dependencies.database;
      await requireActiveAccountIn(db, userID);
      const rows = await db
        .select(projectFields)
        .from(project)
        .where(visibleProjectsWhere(db, userID))
        .orderBy(desc(project.createdAt));
      return { projects: rows.map(dto) };
    },
    async register(userID: string, value: RegisterProjectInput) {
      try {
        await requireSystemManagerIn(dependencies.database.db, userID);
        const input = registerProjectInput.parse(value);
        let repository: ReturnType<typeof kabiroForgeSource>;
        try {
          repository = kabiroForgeSource(
            input.repositoryUrl,
            dependencies.localRepositoryOrigin,
            dependencies.forgeOwner,
            dependencies.publicRepositoryOrigin,
          );
        } catch {
          throw new CommandError(
            "invalid",
            "Project source must belong to the configured Kabiro Forgejo.",
          );
        }
        if (repository.name !== input.slug)
          throw new CommandError("invalid", "Project repository name must match its slug.");
        let defaultBranch: string | undefined;
        try {
          defaultBranch = await dependencies.readDefaultBranch(repository);
        } catch {
          // An unconfirmed remote read never admits Project or background work.
        }
        if (!defaultBranch)
          throw new CommandError(
            "unavailable",
            "Kabiro could not confirm the repository default branch. Check Forgejo access and try again.",
          );
        if (defaultBranch !== input.defaultBranch)
          throw new CommandError(
            "invalid",
            "Project branch must match the repository default branch.",
          );
        const id = crypto.randomUUID();
        const rows = await dependencies.database.client.begin(async (client) => {
          const now = new Date().toISOString();
          const { created } = await commitRegisteredProjectIn(
            client,
            {
              id,
              ...input,
              createdBy: userID,
            },
            {
              afterAccessEnqueued: async (db) => {
                await db
                  .update(project)
                  .set({
                    setupReadiness: {
                      configuration: {
                        id: crypto.randomUUID(),
                        state: "pending",
                        payload: { task: "configuration", commandId: crypto.randomUUID() },
                        result: null,
                        error: null,
                        createdBy: userID,
                        createdAt: now,
                        updatedAt: now,
                        completedAt: null,
                      },
                    },
                  })
                  .where(eq(project.id, id));
              },
            },
          );
          return created;
        });
        const registered = rows[0];
        if (!registered) throw new Error("Project insert returned no row");
        void dependencies
          .onRegistered(registered.id, userID, false)
          .catch(reportFailure("Registered Project preparation needs attention"));
        return dto(registered);
      } catch (cause) {
        if (isUniqueViolation(cause)) {
          throw new CommandError("conflict", "A Project with that slug already exists");
        }
        throw cause;
      }
    },
  };
}
