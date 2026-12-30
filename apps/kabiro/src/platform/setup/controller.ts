import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { type createDatabase, isUniqueViolation } from "#db/client";
import { notifyInvalidation, projectCreatedInvalidationEvents } from "#db/invalidation";
import { project } from "#db/schema";
import { desktopBackgroundKeys } from "#domain/interface";
import {
  isStarterProjectKind,
  type ProjectSetupView,
  projectImportURL,
  projectSetupCreate,
} from "#domain/project";
import {
  type createForgejoClient,
  ForgeConflictError,
  VERIFICATION_WORKFLOW_PATH,
} from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createEnvironmentController } from "../../coding/environments/controller";
import { CommandError } from "../../shared/command-error";
import {
  commitProjectRegistrationIn,
  projectDevelopmentAuthorityIn,
  requireSystemManagerIn,
} from "../access/authority";
import { logFailure, reportFailure } from "../server/failure-log";
import { starterFiles } from "./starter";

function formatSetupFailure(error: unknown, kind: "starter" | "import"): string {
  if (error instanceof CommandError) return error.message;
  if (error instanceof ForgeConflictError)
    return "A repository with that name already exists in Forge.";
  const msg = error instanceof Error ? error.message : "";
  const status = error instanceof Error ? (error as { status?: unknown }).status : null;
  if (status === 401 || status === 403)
    return "Repository authentication failed. Check your access token and repository permissions.";
  if (status === 404)
    return "The source repository could not be found. Check the Git URL and access token.";
  if (status === 422)
    return /authentication failed|could not read username/i.test(msg)
      ? "Repository authentication failed. Enter an access token for private repositories."
      : kind === "import"
        ? "The repository could not be imported. Check the Git URL, access token, and repository name."
        : "The repository could not be created. Check the repository name and try again.";
  if (/KABIRO_STARTER_IMAGES|Starter images|Starter creation requires/.test(msg))
    return "Starter project images are not configured for this installation. Contact an administrator.";
  return kind === "import"
    ? "Repository import could not finish. Check the Git URL and access token."
    : "Repository setup could not finish. Check repository access and try again.";
}

export function createProjectSetupController(options: {
  database: ReturnType<typeof createDatabase>;
  forge: ReturnType<typeof createForgejoClient>;
  forgeOwner: string;
  forgeOrigin: string;
  importOrigins: readonly string[];
  environments?: ReturnType<typeof createEnvironmentController>;
  signingKey?: string;
  ensureHook?: (projectID: string) => Promise<void>;
  ensurePreview?: (projectID: string, userID: string) => Promise<unknown>;
  onCreated?: (projectID: string, userID: string) => Promise<void>;
}) {
  const { db } = options.database;

  async function seedStarterEnv(
    projectID: string,
    userID: string,
    environment: "development" | "main-preview",
  ) {
    if (!options.environments || !options.signingKey) return;
    const current = await options.environments.get(projectID, userID, environment);
    if (current.version > 0) return;
    const derive = (f: string) =>
      createHmac("sha256", options.signingKey as string)
        .update(`starter:${projectID}:${environment}:${f}`)
        .digest("hex");
    const pw = derive("postgres");
    await options.environments.save(projectID, userID, environment, {
      version: 0,
      variables: (
        [
          ["POSTGRES_PASSWORD", pw],
          ["DATABASE_URL", `postgresql://app:${pw}@127.0.0.1:5432/app`],
          ["BETTER_AUTH_SECRET", derive("auth")],
        ] as const
      ).map(([name, value]) => ({ name, value, runtime: true, verification: true })),
    });
  }

  async function bootstrapProject(
    projectID: string,
    userID: string,
    slug: string,
    branch: string,
    starter: boolean,
  ) {
    if (starter) {
      await seedStarterEnv(projectID, userID, "development").catch(
        reportFailure("Development secrets need attention"),
      );
    }
    const repo = { owner: options.forgeOwner, name: slug };
    const work: Promise<unknown>[] = [
      options.forge
        .protectBranch({
          repository: repo,
          branch,
          protectedFiles: VERIFICATION_WORKFLOW_PATH,
        })
        .catch(reportFailure("Branch protection needs attention")),
      ...(options.ensureHook
        ? [options.ensureHook(projectID).catch(reportFailure("Repository hook needs attention"))]
        : []),
    ];
    if (starter) {
      work.push(
        seedStarterEnv(projectID, userID, "main-preview")
          .then(() => options.ensurePreview?.(projectID, userID))
          .catch(reportFailure("Main-Preview startup needs attention")),
      );
    }
    void Promise.allSettled(work);
  }

  async function createRepo(
    repository: { owner: string; name: string },
    input: { setupID: string; kind: "starter" | "import"; sourceURL: string },
    importToken?: string,
  ) {
    try {
      return await options.forge.createSetupRepository({
        repository,
        setupID: input.setupID,
        ...(input.kind === "import" ? { sourceURL: input.sourceURL } : {}),
        ...(importToken ? { importToken } : {}),
      });
    } catch (cause) {
      if (
        (await options.forge.setupRepository(repository).catch(() => null))?.description ===
        `Kabiro Project setup ${input.setupID}`
      )
        await options.forge.deleteRepository(repository).catch(() => undefined);
      throw cause;
    }
  }

  async function ensureRepository(
    input: { setupID: string; slug: string; kind: "starter" | "import"; sourceURL: string },
    importToken?: string,
  ) {
    const repository = { owner: options.forgeOwner, name: input.slug };
    let observed = await options.forge.setupRepository(repository);
    if (observed && observed.description !== `Kabiro Project setup ${input.setupID}`)
      throw new ForgeConflictError("A repository with that name already exists in Forge.");
    if (input.kind === "import" && observed?.empty) {
      await options.forge.deleteRepository(repository).catch(() => undefined);
      observed = null;
    }
    observed ??= await createRepo(repository, input, importToken);
    if (isStarterProjectKind(input.kind)) {
      if (!(await options.forge.getBranch(repository, observed.defaultBranch || "main")))
        await options.forge.createSetupFiles({
          repository,
          branch: "main",
          files: await starterFiles(),
          setupID: input.setupID,
        });
      return "main";
    }
    if (observed.empty)
      throw new CommandError(
        "invalid",
        "The imported repository is empty and has no default branch.",
      );
    if (!(await options.forge.getBranch(repository, observed.defaultBranch)))
      throw new CommandError(
        "unavailable",
        "The imported repository default branch is not available.",
      );
    return observed.defaultBranch;
  }

  async function assertSlugAvailable(slug: string) {
    const [taken] = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.slug, slug))
      .limit(1);
    if (taken) throw new CommandError("conflict", "A Project with that slug already exists.");
  }

  return {
    async create(userID: string, input: unknown): Promise<ProjectSetupView> {
      await requireSystemManagerIn(db, userID);
      const value = projectSetupCreate.parse(input);
      let sourceURL = "";
      if (value.kind === "import") {
        try {
          sourceURL = projectImportURL(value.sourceURL, options.importOrigins);
        } catch (cause) {
          throw new CommandError(
            "invalid",
            cause instanceof Error && cause.message.startsWith("Use ")
              ? cause.message
              : "Enter a valid HTTPS Git URL.",
          );
        }
      }
      if (value.importToken && value.kind !== "import")
        throw new CommandError(
          "invalid",
          "Access tokens are only used when importing a repository.",
        );

      const [setupID, projectID] = [crypto.randomUUID(), crypto.randomUUID()];
      await assertSlugAvailable(value.slug);

      try {
        const branch = await ensureRepository(
          { setupID, slug: value.slug, kind: value.kind, sourceURL },
          value.importToken,
        );
        await db.transaction(async (tx) => {
          await requireSystemManagerIn(tx, userID);
          const repositoryUrl = new URL(
            `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(value.slug)}`,
            `${options.forgeOrigin}/`,
          ).toString();
          await commitProjectRegistrationIn(
            tx,
            { id: projectID, createdBy: userID },
            {
              createProject: async () => {
                await tx.insert(project).values({
                  id: projectID,
                  slug: value.slug,
                  name: value.name,
                  repositoryUrl,
                  defaultBranch: branch,
                  createdBy: userID,
                  desktopBackgroundKey:
                    desktopBackgroundKeys[Math.floor(Math.random() * desktopBackgroundKeys.length)],
                });
                await notifyInvalidation(tx, projectCreatedInvalidationEvents(projectID, userID));
              },
            },
          );
        });
        await bootstrapProject(projectID, userID, value.slug, branch, value.kind === "starter");
        await options.onCreated?.(projectID, userID);
        return { projectID, name: value.name, slug: value.slug, kind: value.kind };
      } catch (error) {
        if (isUniqueViolation(error)) await assertSlugAvailable(value.slug);
        logFailure("Project setup failed", error, {
          userId: userID,
          projectId: projectID,
          component: "setup.controller",
          setupID,
          kind: value.kind,
        });
        if (error instanceof CommandError) throw error;
        throw new CommandError(
          error instanceof ForgeConflictError ? "conflict" : "unavailable",
          formatSetupFailure(error, value.kind),
        );
      }
    },
    async listRepoPaths(uid: string, projectID: string): Promise<string[]> {
      await projectDevelopmentAuthorityIn(db, uid, projectID);
      const [row] = await db
        .select({ url: project.repositoryUrl })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      const repository = row?.url ? forgeRepositoryFromURL(row.url) : null;
      if (!repository) return [];
      const branch = await options.forge.getDefaultBranch(repository);
      return (await options.forge.listFiles(repository, branch.headSha)).map((e) => e.path);
    },
  };
}
