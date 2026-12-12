import { and, desc, eq, exists, isNotNull, notExists, or, sql } from "drizzle-orm";
import { type createDatabase, drizzleTransaction, isUniqueViolation } from "#db/client";
import { membershipInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { accountAccess, installationSetting, project, projectMembership } from "#db/schema";
import { createRegisterProjectInput, type RegisterProjectInput } from "#domain/project";
import { enqueueAccessRevocationIn, enqueueProjectAccessIn } from "../../platform/access/api";
import { requireActiveAccountIn, requireSystemManagerIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { kabiroForgeSource } from "../knowledge/forge-source";
import { projectSchema } from "./contracts";
import { createProjectIn, projectFields } from "./creation";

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
            notExists(
              db
                .select({ key: installationSetting.key })
                .from(installationSetting)
                .where(
                  and(
                    eq(installationSetting.key, "project_setup_repository_intents"),
                    sql`EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements(COALESCE(${installationSetting.payload}->'intents', '[]'::jsonb)) AS intent
                      WHERE intent->>'projectID' = ${project.id}::text
                    )`,
                  ),
                ),
            ),
          ),
        );
      for (const project of projects)
        await dependencies.onRegistered(project.id, project.userID, true);
    },
    async list(userID: string) {
      await dependencies.database.client.begin((sql) => requireActiveAccountIn(sql, userID));
      const { db } = dependencies.database;
      const rows = await db
        .select(projectFields)
        .from(project)
        .where(
          or(
            exists(
              db
                .select({ userId: accountAccess.userId })
                .from(accountAccess)
                .where(
                  and(
                    eq(accountAccess.userId, userID),
                    isNotNull(accountAccess.administratorSince),
                  ),
                ),
            ),
            exists(
              db
                .select({ projectId: projectMembership.projectId })
                .from(projectMembership)
                .where(
                  and(
                    eq(projectMembership.projectId, project.id),
                    eq(projectMembership.userId, userID),
                  ),
                ),
            ),
          ),
        )
        .orderBy(desc(project.createdAt));
      return { projects: rows.map(dto) };
    },
    async register(userID: string, value: RegisterProjectInput) {
      try {
        const id = crypto.randomUUID();
        const admission = await dependencies.database.client.begin(async (client) => {
          await requireSystemManagerIn(client, userID);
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
          return { input, repository };
        });
        // Forge reads must not hold database transactions or row locks.
        // Recheck authority before interpreting the result or writing.
        let defaultBranch: string | undefined;
        try {
          defaultBranch = await dependencies.readDefaultBranch(admission.repository);
        } catch {
          // An unconfirmed remote read never admits Project or background work.
        }
        const { rows, skippedAdmins } = await dependencies.database.client.begin(async (client) => {
          const { systemManager } = await requireActiveAccountIn(client, userID, true);
          if (!systemManager) throw new CommandError("forbidden", "System Manager access required");
          if (!defaultBranch)
            throw new CommandError(
              "unavailable",
              "Kabiro could not confirm the repository default branch. Check Forgejo access and try again.",
            );
          const { input } = admission;
          if (defaultBranch !== input.defaultBranch)
            throw new CommandError(
              "invalid",
              "Project branch must match the repository default branch.",
            );
          const db = drizzleTransaction(client);
          const created = await createProjectIn(client, {
            id,
            ...input,
            createdBy: userID,
          });
          await db.insert(projectMembership).values({
            projectId: id,
            userId: userID,
            role: "developer",
            manageProject: true,
            updatedBy: userID,
          });
          const deferredAdmins = await enqueueProjectAccessIn(client, id, userID);
          const now = new Date().toISOString();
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
          await notifyInvalidation(client, [
            ...membershipInvalidationEvents(id, userID),
            { projectId: id, scope: "lifecycle" },
          ]);
          return { rows: created, skippedAdmins: deferredAdmins };
        });
        const registered = rows[0];
        if (!registered) throw new Error("Project insert returned no row");
        if (skippedAdmins.length > 0) {
          void dependencies.database.client
            .begin((sql) => enqueueAccessRevocationIn(sql, skippedAdmins, registered.id))
            .catch(reportFailure("Project access reconciliation remains pending"));
        }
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
