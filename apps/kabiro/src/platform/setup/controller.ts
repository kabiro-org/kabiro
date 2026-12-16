import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  isUniqueViolation,
} from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { authUser, type ProjectSetupDraftRecord, project } from "#db/schema";
import {
  isStarterProjectKind,
  type ProjectSetupView,
  projectImportURL,
  projectSetupCreate,
  projectSetupRetry,
  projectSetupView,
} from "#domain/project";
import { type createForgejoClient, ForgeConflictError } from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import { commitProjectRegistrationIn, createAccessController } from "../access/api";
import { logFailure } from "../server/failure-log";
import { starterFiles } from "./starter";

type Database = ReturnType<typeof createDatabase>;
type SetupDb = Database["db"] | ReturnType<typeof drizzleTransaction>;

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

const conflictError = () =>
  new CommandError("conflict", "Project setup changed. Reload before continuing.");

const setupDraftInvalidationEvent = (userID: string) => ({
  projectId: SYSTEM_PROJECT_ID,
  scope: "projects" as const,
  resourceId: userID,
  audience: userID,
});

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

function parseDraftView(record: ProjectSetupDraftRecord | null | undefined) {
  if (!record || (record.completedAt !== null && record.state !== "created")) return null;
  const { version: _v, createdAt: _c, updatedAt: _u, completedAt: _d, ...view } = record;
  return projectSetupView.parse(view);
}

function parseRequiredDraftView(record: ProjectSetupDraftRecord): ProjectSetupView {
  const view = parseDraftView(record);
  if (!view) throw new Error("Expected active Project setup draft view");
  return view;
}

async function loadDraftRecord(db: SetupDb, userID: string) {
  const [row] = await db
    .select({ setupDraft: authUser.setupDraft })
    .from(authUser)
    .where(eq(authUser.id, userID))
    .limit(1);
  return row?.setupDraft ?? null;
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

  async function saveDraft(
    userID: string,
    record: ProjectSetupDraftRecord | null,
    onlyIfNotCreated = false,
  ) {
    const where = onlyIfNotCreated
      ? and(
          eq(authUser.id, userID),
          expression`COALESCE(${authUser.setupDraft}->>'state', '') <> 'created'`,
        )
      : eq(authUser.id, userID);
    const [updated] = await db
      .update(authUser)
      .set({ setupDraft: record, updatedAt: expression`now()` })
      .where(where)
      .returning({ id: authUser.id });
    if (updated) await notifyInvalidation(db, setupDraftInvalidationEvent(userID));
  }

  async function ensureRepository(record: ProjectSetupDraftRecord, importToken?: string) {
    const repository = { owner: options.forgeOwner, name: record.slug };
    let observed = await options.forge.setupRepository(repository, record.id);
    if (!observed) {
      observed = await options.forge.createSetupRepository({
        repository,
        setupID: record.id,
        ...(record.kind === "import" ? { sourceURL: record.sourceURL } : {}),
        ...(importToken ? { importToken } : {}),
      });
    }
    if (isStarterProjectKind(record.kind)) {
      if (!(await options.forge.getBranch(repository, observed.defaultBranch || "main"))) {
        await options.forge.createSetupFiles({
          repository,
          branch: "main",
          files: await starterFiles(),
          setupID: record.id,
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

  async function commitAndFinalize(
    userID: string,
    record: ProjectSetupDraftRecord,
    importToken?: string,
  ): Promise<ProjectSetupView> {
    const projectID = record.projectID;
    if (!projectID) throw conflictError();
    try {
      const branch = await ensureRepository(record, importToken);
      const now = new Date().toISOString();
      const createdRecord: ProjectSetupDraftRecord = {
        ...record,
        state: "created",
        failure: null,
        updatedAt: now,
        completedAt: now,
      };
      let alreadyCommitted = false;

      await sql.begin(async (transaction) => {
        const tx = drizzleTransaction(transaction);
        const [manager] = await tx
          .select({ userID: authUser.id })
          .from(authUser)
          .where(and(eq(authUser.id, userID), isNotNull(authUser.administratorSince)));
        if (!manager) throw new CommandError("forbidden", "System Manager access required");

        const [existing] = await tx
          .select({ id: project.id })
          .from(project)
          .where(eq(project.id, projectID));
        if (existing) {
          alreadyCommitted = true;
          await tx
            .update(authUser)
            .set({ setupDraft: createdRecord, updatedAt: expression`now()` })
            .where(eq(authUser.id, userID));
          await notifyInvalidation(transaction, setupDraftInvalidationEvent(userID));
          return;
        }

        const repositoryUrl = new URL(
          `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(record.slug)}`,
          `${options.forgeOrigin}/`,
        ).toString();
        const intent = {
          kind: record.kind,
          state: "committed" as const,
          userID,
          setupID: record.id,
        };
        await commitProjectRegistrationIn(
          transaction,
          { id: projectID, createdBy: userID },
          {
            createProject: () =>
              options.createProjectIn(transaction, {
                id: projectID,
                slug: record.slug,
                name: record.name,
                repositoryUrl,
                defaultBranch: branch,
                actorTemplatePath: ".kabiro/actor-template.json",
                createdBy: userID,
              }),
            afterAccessEnqueued: async (commitTx) => {
              await commitTx
                .update(project)
                .set({
                  setupState: expression`${project.setupState} || jsonb_build_object('repositoryIntent', ${JSON.stringify(intent)}::jsonb)`,
                })
                .where(eq(project.id, projectID));
              await commitTx
                .update(authUser)
                .set({ setupDraft: createdRecord, updatedAt: expression`now()` })
                .where(eq(authUser.id, userID));
            },
            extraInvalidations: [setupDraftInvalidationEvent(userID)],
          },
        );
      });

      if (!alreadyCommitted) {
        await options.onCreated(projectID, userID);
      }
      return parseRequiredDraftView(createdRecord);
    } catch (error) {
      if (isUniqueViolation(error)) {
        const [existing] = await db
          .select({ id: project.id })
          .from(project)
          .where(eq(project.id, projectID));
        if (existing) {
          const now = new Date().toISOString();
          const created: ProjectSetupDraftRecord = {
            ...record,
            state: "created",
            failure: null,
            updatedAt: now,
            completedAt: now,
          };
          await saveDraft(userID, created);
          return parseRequiredDraftView(created);
        }
      }
      logFailure("Project setup failed", error, {
        userId: userID,
        projectId: projectID,
        component: "setup.controller",
        setupID: record.id,
        kind: record.kind,
      });
      const failedRecord: ProjectSetupDraftRecord = {
        ...record,
        state: "failed",
        failure: formatSetupFailure(error, record.kind),
        updatedAt: new Date().toISOString(),
      };
      await saveDraft(userID, failedRecord, true);
      return parseRequiredDraftView(failedRecord);
    }
  }

  async function view(userID: string): Promise<ProjectSetupView | null> {
    await access.requireSystemManager(userID);
    return parseDraftView(await loadDraftRecord(db, userID));
  }

  async function create(userID: string, input: unknown): Promise<ProjectSetupView> {
    await access.requireSystemManager(userID);
    const value = projectSetupCreate.parse(input);
    const sourceURL = resolveSourceURL(value, options.importOrigins);
    if (value.importToken && value.kind !== "import")
      throw new CommandError("invalid", "Access tokens are only used when importing a repository.");

    const current = await loadDraftRecord(db, userID);
    const currentView = parseDraftView(current);
    if (currentView && currentView.commandID === value.commandID) return currentView;

    const [existing] = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.slug, value.slug))
      .limit(1);
    if (existing) throw new CommandError("conflict", "A Project with that slug already exists.");

    const now = new Date().toISOString();
    const record: ProjectSetupDraftRecord = {
      id: crypto.randomUUID(),
      state: "creating",
      version: 1,
      name: value.name,
      slug: value.slug,
      kind: value.kind,
      sourceURL,
      commandID: value.commandID,
      projectID: crypto.randomUUID(),
      failure: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await saveDraft(userID, record);
    return commitAndFinalize(userID, record, value.importToken);
  }

  async function retry(
    userID: string,
    input: string | { id: string; importToken?: string | undefined },
  ): Promise<ProjectSetupView> {
    await access.requireSystemManager(userID);
    const value = projectSetupRetry.parse(typeof input === "string" ? { id: input } : input);
    const current = await loadDraftRecord(db, userID);
    if (!current || current.id !== value.id || current.state !== "failed") throw conflictError();
    if (value.importToken && current.kind !== "import") throw conflictError();
    const next: ProjectSetupDraftRecord = {
      ...current,
      state: "creating",
      failure: null,
      updatedAt: new Date().toISOString(),
    };
    await saveDraft(userID, next);
    return commitAndFinalize(userID, next, value.importToken);
  }

  async function reset(userID: string, setupID?: string): Promise<null> {
    await access.requireSystemManager(userID);
    const current = await loadDraftRecord(db, userID);
    if (setupID && current?.id !== setupID) throw conflictError();
    if (current) await saveDraft(userID, null);
    return null;
  }

  return {
    view,
    create,
    retry,
    reset,
    settle: async () => {},
    close: async () => {},
  };
}
