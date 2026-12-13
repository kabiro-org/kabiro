import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { accountAccess, type ProjectSetupDraftRecord, project } from "#db/schema";
import {
  isStarterProjectKind,
  type ProjectSetupView,
  projectImportURL,
  projectSetupCreate,
  projectSetupRetry,
  projectSetupView,
} from "#domain/project";
import {
  type createForgejoClient,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
  gitBlobSha1,
} from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import {
  commitProjectRegistrationIn,
  createAccessController,
  enqueueAccessRevocationIn,
} from "../access/api";
import { logFailure, reportFailure } from "../server/failure-log";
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

const DEFAULT_CHECKING_TIMEOUT_MS = 30_000;

const conflictError = () =>
  new CommandError("conflict", "Project setup changed. Reload before continuing.");
const unavailableError = () =>
  new CommandError(
    "unavailable",
    "Repository setup is still being checked. Your setup is retained.",
  );
const emptyRepoError = () =>
  new CommandError("invalid", "The imported repository is empty and has no default branch.");

const setupDraftInvalidationEvent = (userID: string) => ({
  projectId: SYSTEM_PROJECT_ID,
  scope: "projects" as const,
  resourceId: userID,
  audience: userID,
});

function forgeHttpStatus(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

function classifySetupFailure(
  error: unknown,
  kind: "starter" | "import",
): { state: "checking" | "failed"; message: string } {
  if (
    error instanceof ForgeAmbiguousWriteError ||
    (error instanceof CommandError && error.code === "unavailable")
  ) {
    return {
      state: "checking",
      message:
        "Repository setup is unconfirmed. Kabiro is checking without repeating creation or import.",
    };
  }
  if (error instanceof CommandError) {
    return { state: "failed", message: error.message };
  }
  if (error instanceof ForgeConflictError) {
    return {
      state: "failed",
      message: "A repository with that name already exists in Forge.",
    };
  }
  const status = forgeHttpStatus(error);
  if (status === 401 || status === 403) {
    return {
      state: "failed",
      message:
        "Repository authentication failed. Check your access token and repository permissions.",
    };
  }
  if (status === 404) {
    return {
      state: "failed",
      message: "The source repository could not be found. Check the Git URL and access token.",
    };
  }
  if (status === 422) {
    return {
      state: "failed",
      message:
        kind === "import"
          ? "The repository could not be imported. Check the Git URL, access token, and repository name."
          : "The repository could not be created. Check the repository name and try again.",
    };
  }
  if (
    error instanceof Error &&
    (error.message.includes("KABIRO_STARTER_IMAGES") ||
      error.message.includes("Starter images") ||
      error.message.includes("Starter creation requires"))
  ) {
    return {
      state: "failed",
      message:
        "Starter project images are not configured for this installation. Contact an administrator.",
    };
  }
  return {
    state: "failed",
    message:
      kind === "import"
        ? "Repository import could not finish. Check the Git URL and access token."
        : "Repository setup could not finish. Check repository access and try again.",
  };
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
  if (!record) return null;
  if (record.completedAt !== null && record.state !== "created") return null;
  const { version: _v, createdAt: _c, updatedAt: _u, completedAt: _d, ...view } = record;
  return projectSetupView.parse(view);
}

async function loadDraftRecord(db: SetupDb, userID: string, lock = false) {
  const base = db
    .select({ setupDraft: accountAccess.setupDraft })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userID))
    .limit(1);
  const [row] = lock ? await base.for("update") : await base;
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
  checkingTimeoutMs?: number;
}) {
  const { client: sql, db } = options.database;
  const access = options.access ?? createAccessController(options.database);
  const checkingTimeoutMs = options.checkingTimeoutMs ?? DEFAULT_CHECKING_TIMEOUT_MS;
  const activeRegistrations = new Map<string, Promise<void>>();

  const patchDraft = (
    runner: SetupDb,
    userID: string,
    setupID: string,
    patch: Record<string, unknown>,
    ...extraWhere: (ReturnType<typeof expression> | undefined)[]
  ) =>
    runner
      .update(accountAccess)
      .set({
        setupDraft: expression`${accountAccess.setupDraft} || ${JSON.stringify({
          ...patch,
          updatedAt: new Date().toISOString(),
        })}::jsonb`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(accountAccess.userId, userID),
          isNotNull(accountAccess.setupDraft),
          expression`${accountAccess.setupDraft}->>'id' = ${setupID}`,
          expression`(${accountAccess.setupDraft}->>'completedAt') IS NULL`,
          ...extraWhere,
        ),
      )
      .returning({ setupDraft: accountAccess.setupDraft });

  async function ensureStarterRepo(
    repository: { owner: string; name: string },
    defaultBranch: string,
    setupID: string,
  ) {
    const files = await starterFiles();
    const head = await options.forge.getBranch(repository, defaultBranch || "main");
    if (!head) {
      await options.forge.createSetupFiles({
        repository,
        branch: "main",
        files,
        setupID,
      });
      return;
    }
    const inventory = await options.forge.listFiles(repository, head.headSha);
    if (inventory.length !== files.length) throw conflictError();
    const shas = new Map(inventory.map((entry) => [entry.path, entry.sha]));
    if (files.some((file) => shas.get(file.path) !== gitBlobSha1(file.content)))
      throw conflictError();
  }

  async function commitProject(userID: string, draft: ProjectSetupView, branch: string) {
    const projectID = draft.projectID;
    if (!projectID || !draft.commandID) throw conflictError();
    let skippedAdmins: string[] = [];
    let alreadyCommitted = false;
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const [manager] = await tx
        .select({ userID: accountAccess.userId })
        .from(accountAccess)
        .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)))
        .for("update");
      if (!manager) throw new CommandError("forbidden", "System Manager access required");
      const [existing] = await tx
        .select({ id: project.id })
        .from(project)
        .where(eq(project.id, projectID))
        .for("no key update");
      const now = new Date().toISOString();
      if (existing) {
        alreadyCommitted = true;
        await patchDraft(
          tx,
          userID,
          draft.id,
          { state: "created", projectID, failure: null, completedAt: now },
          expression`${accountAccess.setupDraft}->>'commandID' = ${draft.commandID}`,
        );
        await notifyInvalidation(transaction, setupDraftInvalidationEvent(userID));
        return;
      }
      const repositoryUrl = new URL(
        `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(draft.slug)}`,
        `${options.forgeOrigin}/`,
      ).toString();
      const repositoryIntent = {
        kind: draft.kind,
        state: "committed" as const,
        userID,
        setupID: draft.id,
      };
      ({ skippedAdmins } = await commitProjectRegistrationIn(
        transaction,
        { id: projectID, createdBy: userID },
        {
          createProject: () =>
            options.createProjectIn(transaction, {
              id: projectID,
              slug: draft.slug,
              name: draft.name,
              repositoryUrl,
              defaultBranch: branch,
              actorTemplatePath: ".kabiro/actor-template.json",
              createdBy: userID,
            }),
          afterAccessEnqueued: async (commitTx) => {
            await commitTx
              .update(project)
              .set({
                setupState: expression`${project.setupState} || jsonb_build_object('repositoryIntent', ${JSON.stringify(repositoryIntent)}::jsonb)`,
              })
              .where(eq(project.id, projectID));
            await patchDraft(
              commitTx,
              userID,
              draft.id,
              { state: "created", projectID, failure: null, completedAt: now },
              expression`${accountAccess.setupDraft}->>'commandID' = ${draft.commandID}`,
            );
          },
          extraInvalidations: [setupDraftInvalidationEvent(userID)],
        },
      ));
    });
    if (alreadyCommitted) return;
    if (skippedAdmins.length > 0) {
      void sql
        .begin((transaction) => enqueueAccessRevocationIn(transaction, skippedAdmins, projectID))
        .catch(reportFailure("Project access reconciliation remains pending"));
    }
    await options.onCreated(projectID, userID);
  }

  async function recordUnconfirmedRepository(userID: string, record: ProjectSetupDraftRecord) {
    const updatedMs = Date.parse(record.updatedAt);
    const timedOut = Number.isFinite(updatedMs) && Date.now() - updatedMs > checkingTimeoutMs;
    if (timedOut) {
      const [updated] = await patchDraft(
        db,
        userID,
        record.id,
        {
          state: "failed",
          failure: "Repository creation could not be confirmed. Check repository access and retry.",
        },
        expression`${accountAccess.setupDraft}->>'state' IN ('creating', 'checking')`,
      );
      if (updated) await notifyInvalidation(db, setupDraftInvalidationEvent(userID));
      return;
    }
    if (record.state !== "checking") {
      const [updated] = await patchDraft(
        db,
        userID,
        record.id,
        {
          state: "checking",
          failure:
            "Repository creation is still unconfirmed. Kabiro keeps checking without repeating creation or import.",
        },
        expression`${accountAccess.setupDraft}->>'state' = 'creating'`,
      );
      if (updated) await notifyInvalidation(db, setupDraftInvalidationEvent(userID));
    }
  }

  async function ensureRepository(
    userID: string,
    record: ProjectSetupDraftRecord,
    params: { authorizeCreate: boolean; importToken?: string | undefined },
  ) {
    const repository = { owner: options.forgeOwner, name: record.slug };
    let observed = await options.forge.setupRepository(repository, record.id);
    if (!observed) {
      if (!params.authorizeCreate) {
        await recordUnconfirmedRepository(userID, record);
        return null;
      }
      observed = await options.forge.createSetupRepository({
        repository,
        setupID: record.id,
        ...(record.kind === "import" ? { sourceURL: record.sourceURL } : {}),
        ...(params.importToken ? { importToken: params.importToken } : {}),
      });
    }
    if (isStarterProjectKind(record.kind)) {
      await ensureStarterRepo(repository, observed.defaultBranch, record.id);
      observed = { defaultBranch: "main", empty: false };
    }
    if (observed.empty) throw emptyRepoError();
    const head = await options.forge.getBranch(repository, observed.defaultBranch);
    if (!head) throw unavailableError();
    return observed.defaultBranch;
  }

  async function createProject(
    userID: string,
    record: ProjectSetupDraftRecord,
    params: { authorizeCreate: boolean; importToken?: string | undefined },
  ) {
    const draft = parseDraftView(record);
    if (!draft?.projectID || !draft.commandID) return;
    try {
      await access.requireSystemManager(userID);
      const branch = await ensureRepository(userID, record, params);
      if (branch) await commitProject(userID, draft, branch);
    } catch (error) {
      logFailure("Project setup failed", error, {
        userId: userID,
        projectId: draft.projectID,
        component: "setup.controller",
        setupID: draft.id,
        kind: draft.kind,
      });
      const classified = classifySetupFailure(error, draft.kind);
      const [updated] = await patchDraft(
        db,
        userID,
        draft.id,
        { state: classified.state, failure: classified.message },
        expression`${accountAccess.setupDraft}->>'state' <> 'created'`,
      );
      if (updated) await notifyInvalidation(db, setupDraftInvalidationEvent(userID));
    }
  }

  function launchCreateProject(
    userID: string,
    record: ProjectSetupDraftRecord,
    params: { authorizeCreate: boolean; importToken?: string | undefined },
  ): Promise<void> {
    const existing = activeRegistrations.get(record.id);
    if (existing && !params.authorizeCreate) return existing;
    const run = async () => {
      if (existing) {
        await existing.catch(() => {});
        const latest = await loadDraftRecord(db, userID);
        if (!latest || latest.id !== record.id || latest.state === "created") return;
      }
      await createProject(userID, record, params);
    };
    const work = run().finally(() => {
      if (activeRegistrations.get(record.id) === work) activeRegistrations.delete(record.id);
    });
    activeRegistrations.set(record.id, work);
    return work;
  }

  async function view(userID: string): Promise<ProjectSetupView | null> {
    await access.requireSystemManager(userID);
    return parseDraftView(await loadDraftRecord(db, userID));
  }

  async function create(userID: string, input: unknown): Promise<ProjectSetupView> {
    await access.requireSystemManager(userID);
    const value = projectSetupCreate.parse(input);
    const sourceURL = resolveSourceURL(value, options.importOrigins);
    if (value.importToken && value.kind !== "import") {
      throw new CommandError("invalid", "Access tokens are only used when importing a repository.");
    }
    const admitted = await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const current = await loadDraftRecord(tx, userID, true);
      const currentView = parseDraftView(current);
      if (current && currentView && currentView.commandID === value.commandID) {
        return { replay: true as const, record: current, view: currentView };
      }
      if (currentView && (currentView.state === "creating" || currentView.state === "checking")) {
        throw new CommandError(
          "conflict",
          "A project setup is already in progress. Check or reset it before starting another.",
        );
      }
      const [existing] = await tx
        .select({ id: project.id })
        .from(project)
        .where(eq(project.slug, value.slug))
        .limit(1);
      if (existing) {
        throw new CommandError("conflict", "A Project with that slug already exists.");
      }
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
      const [updated] = await tx
        .update(accountAccess)
        .set({ setupDraft: record, updatedAt: expression`now()` })
        .where(eq(accountAccess.userId, userID))
        .returning({ setupDraft: accountAccess.setupDraft });
      const nextView = parseDraftView(updated?.setupDraft);
      if (!updated?.setupDraft || !nextView) throw conflictError();
      await notifyInvalidation(transaction, setupDraftInvalidationEvent(userID));
      return { replay: false as const, record: updated.setupDraft, view: nextView };
    });
    if (admitted.replay && (admitted.view.state === "created" || admitted.view.state === "failed"))
      return admitted.view;
    void launchCreateProject(userID, admitted.record, {
      authorizeCreate: !admitted.replay,
      importToken: admitted.replay ? undefined : value.importToken,
    }).catch(
      reportFailure("Project setup background work failed", {
        userId: userID,
        component: "setup.controller",
      }),
    );
    return admitted.view;
  }

  async function check(userID: string, setupID: string): Promise<ProjectSetupView | null> {
    await access.requireSystemManager(userID);
    const record = await loadDraftRecord(db, userID);
    const currentView = parseDraftView(record);
    if (!record || !currentView || currentView.id !== setupID) throw conflictError();
    if (activeRegistrations.has(setupID)) return currentView;
    if (
      record.commandID &&
      record.projectID &&
      (record.state === "creating" || record.state === "checking")
    ) {
      await launchCreateProject(userID, record, { authorizeCreate: false });
      return parseDraftView(await loadDraftRecord(db, userID));
    }
    return currentView;
  }

  async function retry(
    userID: string,
    input: string | { id: string; importToken?: string | undefined },
  ): Promise<ProjectSetupView> {
    await access.requireSystemManager(userID);
    const value = projectSetupRetry.parse(typeof input === "string" ? { id: input } : input);
    const [updated] = await patchDraft(
      db,
      userID,
      value.id,
      { state: "creating", failure: null },
      expression`${accountAccess.setupDraft}->>'state' = 'failed'`,
      expression`(${accountAccess.setupDraft}->>'commandID') IS NOT NULL`,
      expression`(${accountAccess.setupDraft}->>'projectID') IS NOT NULL`,
      ...(value.importToken ? [expression`${accountAccess.setupDraft}->>'kind' = 'import'`] : []),
    );
    const record = updated?.setupDraft;
    const nextView = parseDraftView(record);
    if (!record || !nextView) throw conflictError();
    void launchCreateProject(userID, record, {
      authorizeCreate: true,
      importToken: value.importToken,
    }).catch(
      reportFailure("Project setup retry failed", {
        userId: userID,
        component: "setup.controller",
      }),
    );
    await notifyInvalidation(db, setupDraftInvalidationEvent(userID));
    return nextView;
  }

  async function reset(userID: string, setupID?: string): Promise<null> {
    await access.requireSystemManager(userID);
    const rows = await db
      .update(accountAccess)
      .set({ setupDraft: null, updatedAt: expression`now()` })
      .where(
        and(
          eq(accountAccess.userId, userID),
          isNotNull(accountAccess.setupDraft),
          expression`${accountAccess.setupDraft}->>'state' IN ('checking', 'failed', 'created')`,
          ...(setupID ? [expression`${accountAccess.setupDraft}->>'id' = ${setupID}`] : []),
        ),
      )
      .returning({ userId: accountAccess.userId });
    if (setupID && !rows.length) throw conflictError();
    if (rows.length > 0) await notifyInvalidation(db, setupDraftInvalidationEvent(userID));
    return null;
  }

  async function recover(): Promise<boolean> {
    const rows = await db
      .select({ userId: accountAccess.userId, setupDraft: accountAccess.setupDraft })
      .from(accountAccess)
      .where(
        and(
          isNotNull(accountAccess.setupDraft),
          expression`(${accountAccess.setupDraft}->>'completedAt') IS NULL`,
          expression`${accountAccess.setupDraft}->>'state' IN ('creating', 'checking')`,
        ),
      );
    for (const row of rows) {
      const record = row.setupDraft;
      if (record?.commandID && record.projectID && !activeRegistrations.has(record.id)) {
        await launchCreateProject(row.userId, record, { authorizeCreate: false });
      }
    }
    return rows.length > 0;
  }

  async function settle() {
    while (activeRegistrations.size > 0) {
      await Promise.allSettled([...activeRegistrations.values()]);
    }
  }

  function close() {
    return Promise.allSettled([...activeRegistrations.values()]).then(() => {});
  }

  return { view, create, check, retry, reset, recover, settle, close };
}
