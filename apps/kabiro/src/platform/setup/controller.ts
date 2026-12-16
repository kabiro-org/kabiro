import { createHash } from "node:crypto";
import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  isUniqueViolation,
} from "#db/client";
import { authUser, project } from "#db/schema";
import {
  isStarterProjectKind,
  type ProjectSetupView,
  projectImportURL,
  projectSetupCreate,
  projectSetupView,
} from "#domain/project";
import { formatUuidV5 } from "#domain/schema-primitives";
import { type createForgejoClient, ForgeConflictError } from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import { commitProjectRegistrationIn, createAccessController } from "../access/api";
import { logFailure } from "../server/failure-log";
import { starterFiles } from "./starter";

type Database = ReturnType<typeof createDatabase>;

export type SetupCreateProjectIn = (
  transaction: DatabaseTransaction,
  input: {
    id: string;
    slug: string;
    name: string;
    repositoryUrl: string;
    defaultBranch: string;
    actorTemplatePath: string;
    createdBy: string;
  },
) => Promise<unknown>;

const deterministicSetupUUID = (scope: string, userID: string, commandID: string) =>
  formatUuidV5(createHash("sha256").update(`${scope}:${userID}:${commandID}`).digest());

function formatSetupFailure(error: unknown, kind: "starter" | "import"): string {
  if (error instanceof CommandError) return error.message;
  if (error instanceof ForgeConflictError)
    return "A repository with that name already exists in Forge.";
  const status = error instanceof Error ? (error as { status?: unknown }).status : null;
  if (status === 401 || status === 403)
    return "Repository authentication failed. Check your access token and repository permissions.";
  if (status === 404)
    return "The source repository could not be found. Check the Git URL and access token.";
  if (status === 422)
    return kind === "import"
      ? "The repository could not be imported. Check the Git URL, access token, and repository name."
      : "The repository could not be created. Check the repository name and try again.";
  if (
    error instanceof Error &&
    /KABIRO_STARTER_IMAGES|Starter images|Starter creation requires/.test(error.message)
  )
    return "Starter project images are not configured for this installation. Contact an administrator.";
  return kind === "import"
    ? "Repository import could not finish. Check the Git URL and access token."
    : "Repository setup could not finish. Check repository access and try again.";
}

function resolveSourceURL(draft: { kind: string; sourceURL: string }, origins: readonly string[]) {
  if (draft.kind !== "import") return "";
  try {
    return projectImportURL(draft.sourceURL, origins);
  } catch (cause) {
    throw new CommandError(
      "invalid",
      cause instanceof Error && cause.message.startsWith("Use ")
        ? cause.message
        : "Enter a valid HTTPS Git URL.",
    );
  }
}

export function createProjectSetupController(options: {
  database: Database;
  forge: ReturnType<typeof createForgejoClient>;
  forgeOwner: string;
  forgeOrigin: string;
  importOrigins: readonly string[];
  access?: Pick<ReturnType<typeof createAccessController>, "requireSystemManager">;
  createProjectIn: SetupCreateProjectIn;
  onCreated(projectID: string, userID: string): Promise<void>;
}) {
  const { client: sql, db } = options.database;
  const access = options.access ?? createAccessController(options.database);

  async function ensureRepository(
    input: { setupID: string; slug: string; kind: "starter" | "import"; sourceURL: string },
    importToken?: string,
  ) {
    const repository = { owner: options.forgeOwner, name: input.slug };
    let observed = await options.forge.setupRepository(repository, input.setupID);
    if (!observed) {
      observed = await options.forge.createSetupRepository({
        repository,
        setupID: input.setupID,
        ...(input.kind === "import" ? { sourceURL: input.sourceURL } : {}),
        ...(importToken ? { importToken } : {}),
      });
    }
    if (isStarterProjectKind(input.kind)) {
      if (!(await options.forge.getBranch(repository, observed.defaultBranch || "main"))) {
        await options.forge.createSetupFiles({
          repository,
          branch: "main",
          files: await starterFiles(),
          setupID: input.setupID,
        });
      }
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

  const selectCommitted = (target: Pick<Database["db"], "select">, projectID: string) =>
    target
      .select({
        id: project.id,
        name: project.name,
        slug: project.slug,
        kind: expression<string | null>`${project.setupState}->'repositoryIntent'->>'kind'`,
      })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1);

  async function commitCreatedProject(input: {
    userID: string;
    setupID: string;
    projectID: string;
    name: string;
    slug: string;
    kind: "starter" | "import";
    branch: string;
  }) {
    let committedRow: { id: string; name: string; slug: string; kind: string | null } | undefined;
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const [manager] = await tx
        .select({ userID: authUser.id })
        .from(authUser)
        .where(and(eq(authUser.id, input.userID), isNotNull(authUser.administratorSince)));
      if (!manager) throw new CommandError("forbidden", "System Manager access required");

      const [existing] = await selectCommitted(tx, input.projectID);
      if (existing) {
        committedRow = existing;
        return;
      }

      const repositoryUrl = new URL(
        `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(input.slug)}`,
        `${options.forgeOrigin}/`,
      ).toString();
      const intent = {
        kind: input.kind,
        state: "committed" as const,
        userID: input.userID,
        setupID: input.setupID,
      };
      await commitProjectRegistrationIn(
        transaction,
        { id: input.projectID, createdBy: input.userID },
        {
          createProject: () =>
            options.createProjectIn(transaction, {
              id: input.projectID,
              slug: input.slug,
              name: input.name,
              repositoryUrl,
              defaultBranch: input.branch,
              actorTemplatePath: ".kabiro/actor-template.json",
              createdBy: input.userID,
            }),
          afterAccessEnqueued: async (commitTx) => {
            await commitTx
              .update(project)
              .set({
                setupState: expression`${project.setupState} || jsonb_build_object('repositoryIntent', ${JSON.stringify(intent)}::text::jsonb)`,
              })
              .where(eq(project.id, input.projectID));
          },
        },
      );
    });
    return committedRow;
  }

  const toView = (
    row: { id: string; name: string; slug: string; kind: string | null },
    fallbackKind: "starter" | "import",
  ) =>
    projectSetupView.parse({
      projectID: row.id,
      name: row.name,
      slug: row.slug,
      kind: row.kind === "import" || row.kind === "starter" ? row.kind : fallbackKind,
    });

  async function resolveUniqueConflict(
    projectID: string,
    slug: string,
    kind: "starter" | "import",
  ): Promise<ProjectSetupView | undefined> {
    const [existing] = await selectCommitted(db, projectID);
    if (existing) return toView(existing, kind);
    const [taken] = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.slug, slug))
      .limit(1);
    if (taken) throw new CommandError("conflict", "A Project with that slug already exists.");
    return undefined;
  }

  async function create(userID: string, input: unknown): Promise<ProjectSetupView> {
    await access.requireSystemManager(userID);
    const value = projectSetupCreate.parse(input);
    const sourceURL = resolveSourceURL(value, options.importOrigins);
    if (value.importToken && value.kind !== "import")
      throw new CommandError("invalid", "Access tokens are only used when importing a repository.");

    const setupID = deterministicSetupUUID("project-setup-id", userID, value.commandID);
    const projectID = deterministicSetupUUID("project-setup-project", userID, value.commandID);
    const [replayed] = await selectCommitted(db, projectID);
    if (replayed) return toView(replayed, value.kind);

    const [slugConflict] = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.slug, value.slug))
      .limit(1);
    if (slugConflict)
      throw new CommandError("conflict", "A Project with that slug already exists.");

    try {
      const branch = await ensureRepository(
        { setupID, slug: value.slug, kind: value.kind, sourceURL },
        value.importToken,
      );
      const committedRow = await commitCreatedProject({
        userID,
        setupID,
        projectID,
        name: value.name,
        slug: value.slug,
        kind: value.kind,
        branch,
      });
      if (committedRow) return toView(committedRow, value.kind);
      await options.onCreated(projectID, userID);
      return toView(
        { id: projectID, name: value.name, slug: value.slug, kind: value.kind },
        value.kind,
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        const recovered = await resolveUniqueConflict(projectID, value.slug, value.kind);
        if (recovered) return recovered;
      }
      logFailure("Project setup failed", error, {
        userId: userID,
        projectId: projectID,
        component: "setup.controller",
        setupID,
        kind: value.kind,
      });
      if (error instanceof CommandError) throw error;
      const code = error instanceof ForgeConflictError ? "conflict" : "unavailable";
      throw new CommandError(code, formatSetupFailure(error, value.kind));
    }
  }

  return { create };
}
