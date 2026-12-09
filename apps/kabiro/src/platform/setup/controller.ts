import { createHmac } from "node:crypto";
import { and, desc, eq, sql as expression, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  withTryAdvisoryLock,
} from "#db/client";
import {
  accountAccess,
  operation,
  project,
  projectMembership,
  projectSetupDraft,
} from "#db/schema";
import {
  isStarterProjectKind,
  type ProjectSetupView,
  projectImportURL,
  projectSetupCreate,
  projectSetupSave,
  projectSetupView,
} from "#domain/project";
import type { createForgejoClient } from "#forge/forge";
import { ForgeAmbiguousWriteError } from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import { createAccessController } from "../access/api";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../secrets/openbao";
import { reportFailure } from "../server/failure-log";
import { starterFiles } from "./starter";

const importCredential = z
  .object({
    commandID: z.uuid(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    token: z.string().min(1).max(8192),
  })
  .strict();
export type ImportCredential = z.output<typeof importCredential>;
export type ImportSecrets = {
  configured: boolean;
  read(key: string): Promise<ImportCredential | undefined>;
  create(key: string, value: ImportCredential): Promise<void>;
  remove(key: string): Promise<void>;
};
export function createImportSecrets(options?: OpenBaoOptions): ImportSecrets {
  const store = createTypedOpenBaoStore(importCredential, undefined, options);
  return {
    configured: store.configured,
    read: store.read,
    create: store.create,
    remove: store.removeImport,
  };
}

type SetupCreateInput = typeof projectSetupCreate._output;

function resolveSetupSourceURL(
  draft: { kind: string; sourceURL: string },
  importOrigins: readonly string[],
): string {
  if (draft.kind !== "import") return "";
  try {
    return projectImportURL(draft.sourceURL, importOrigins);
  } catch (cause) {
    throw new CommandError(
      "invalid",
      cause instanceof Error && cause.message.startsWith("Use ")
        ? cause.message
        : "Enter a valid HTTPS Git URL.",
    );
  }
}

async function assertNoExistingProjectOrIntentIn(
  tx: ReturnType<typeof drizzleTransaction>,
  params: { projectID: string; setupID: string; slug: string; credentialKey: string | null },
): Promise<void> {
  // Check before recording/dispatching Git creation. A retained Project or
  // another admitted setup is never converted or adopted as the fresh one.
  const [existing] = await tx
    .select({ id: project.id })
    .from(project)
    .where(eq(project.id, params.projectID))
    .unionAll(
      tx
        .select({ id: operation.id })
        .from(operation)
        .where(
          and(
            eq(operation.kind, REPOSITORY_INTENT_KIND),
            eq(operation.scopeType, "project"),
            or(
              eq(operation.idempotencyKey, repositoryIntentKey(params.projectID)),
              expression`${operation.payload}->>'setupId' = ${params.setupID}`,
              expression`${operation.payload}->>'slug' = ${params.slug}`,
              ...(params.credentialKey
                ? [expression`${operation.payload}->>'credentialKey' = ${params.credentialKey}`]
                : []),
            ),
          ),
        ),
    );
  if (existing) throw setupConflictError();
}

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

export function createProjectSetupController(options: {
  database: Database;
  forge: ReturnType<typeof createForgejoClient>;
  forgeOwner: string;
  forgeOrigin: string;
  secrets: ImportSecrets;
  signingKey: string;
  importOrigins: readonly string[];
  access?: Pick<ReturnType<typeof createAccessController>, "requireSystemManager">;
  createProjectIn: SetupCreateProjectIn;
  onCreated(projectID: string, userID: string): Promise<void>;
}) {
  const sql = options.database.client;
  const db = options.database.db;
  const access = options.access ?? createAccessController(options.database);

  async function removeCredential(row: RepositoryIntentSnapshot) {
    if (!row.credentialKey) return;
    const unremoved = and(
      eq(operation.id, row.commandID),
      eq(operation.kind, REPOSITORY_INTENT_KIND),
      expression`(${operation.result}->>'credentialRemovedAt') IS NULL`,
    );
    const [active] = await db.select({ id: operation.id }).from(operation).where(unremoved);
    if (!active) return;
    await options.secrets.remove(row.credentialKey);
    await db
      .update(operation)
      .set({
        result: expression`COALESCE(${operation.result}, '{}'::jsonb) || jsonb_build_object('credentialRemovedAt', to_jsonb(now()))`,
        updatedAt: expression`now()`,
      })
      .where(unremoved);
  }

  async function ensureImportCredential(
    row: RepositoryIntentSnapshot,
    importToken: string | undefined,
  ) {
    const fingerprint = computeRepositoryFingerprint(options.signingKey, {
      setupID: row.setupID,
      name: row.name,
      slug: row.slug,
      kind: row.kind,
      sourceURL: row.sourceURL,
      token: importToken ?? "",
    });
    if (importToken && fingerprint !== row.fingerprint) throw setupConflictError();
    if (row.state !== "credential-intended") return;
    const existing = row.credentialKey ? await options.secrets.read(row.credentialKey) : undefined;
    if (!existing) {
      if (fingerprint !== row.fingerprint || !importToken || !row.credentialKey)
        throw setupConflictError();
      await options.secrets.create(row.credentialKey, {
        commandID: row.commandID,
        fingerprint: row.fingerprint,
        token: importToken,
      });
    } else if (existing.commandID !== row.commandID || existing.fingerprint !== row.fingerprint) {
      throw setupConflictError();
    }
  }

  async function finishRegistration(row: RepositoryIntentSnapshot, branch: string) {
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      await transaction`SELECT pg_advisory_xact_lock(hashtextextended('kabiro-account-policy',0))`;
      const [manager] = await tx
        .select({ userID: accountAccess.userId })
        .from(accountAccess)
        .where(
          and(eq(accountAccess.userId, row.userID), isNotNull(accountAccess.administratorSince)),
        )
        .for("share");
      if (!manager) throw new CommandError("forbidden", "System Manager access required");
      const [locked] = await tx
        .select({
          state: operation.state,
          result: operation.result,
          createdAt: operation.createdAt,
          completedAt: operation.completedAt,
        })
        .from(operation)
        .where(and(eq(operation.id, row.commandID), eq(operation.kind, REPOSITORY_INTENT_KIND)))
        .for("update");
      if (locked?.state === "committed") return;
      if (locked) {
        const result = locked.result as RepositoryIntentResult | null;
        assertRepositoryIntentMutable(
          {
            ...row,
            state: locked.state as RepositoryIntentState,
            defaultBranch: result?.defaultBranch ?? null,
            credentialRemovedAt: result?.credentialRemovedAt ?? null,
            createdAt: locked.createdAt,
            completedAt: locked.completedAt,
          },
          { state: "committed", defaultBranch: branch },
        );
      }
      const url = new URL(
        `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(row.slug)}`,
        `${options.forgeOrigin}/`,
      ).toString();
      await options.createProjectIn(transaction, {
        id: row.projectID,
        slug: row.slug,
        name: row.name,
        repositoryUrl: url,
        defaultBranch: branch,
        actorTemplatePath: ".kabiro/actor-template.json",
        createdBy: row.userID,
      });
      await tx.insert(projectMembership).values({
        projectId: row.projectID,
        userId: row.userID,
        role: "developer",
        manageProject: true,
        updatedBy: row.userID,
      });
      await updateRepositoryIntentState(tx, row.commandID, {
        state: "committed",
        defaultBranch: branch,
        error: null,
        completed: true,
      });
      await tx
        .update(projectSetupDraft)
        .set({
          state: "created",
          result: { projectID: row.projectID },
          error: null,
          updatedAt: expression`now()`,
          completedAt: expression`now()`,
        })
        .where(
          and(
            eq(projectSetupDraft.id, row.setupID),
            eq(projectSetupDraft.userId, row.userID),
            isNull(projectSetupDraft.completedAt),
            expression`${projectSetupDraft.payload}->>'commandID' = ${row.commandID}`,
          ),
        );
    });
    await removeCredential(row);
    await options.onCreated(row.projectID, row.userID);
  }

  async function ensureStarterFiles(
    repository: { owner: string; name: string },
    defaultBranch: string,
    row: RepositoryIntentSnapshot,
    current: RepositoryIntentSnapshot,
  ) {
    const files = await starterFiles();
    const head = await options.forge.getBranch(repository, defaultBranch || "main");
    if (!head) {
      assertRepositoryIntentMutable(current, { state: "repository-ready" });
      await updateRepositoryIntentState(db, row.commandID, { state: "repository-ready" });
      await options.forge.createSetupFiles({
        repository,
        branch: "main",
        files,
        setupID: row.setupID,
      });
      return;
    }
    // Lost initialization response is recoverable only from the whole
    // exact template, never a README marker or a guessed empty tree.
    const inventory = await options.forge.listFiles(repository, head.headSha);
    if (inventory.length !== files.length) throw setupConflictError();
    const loaded = await Promise.all(
      files.map((file) => options.forge.getFile(repository, file.path, head.headSha)),
    );
    if (files.some((file, index) => loaded[index] !== file.content)) throw setupConflictError();
  }

  async function loadVerifiedImportToken(
    row: RepositoryIntentSnapshot,
  ): Promise<string | undefined> {
    if (!row.credentialKey) return undefined;
    const stored = await options.secrets.read(row.credentialKey);
    if (!stored || stored.commandID !== row.commandID || stored.fingerprint !== row.fingerprint)
      throw setupUnavailableError();
    return stored.token;
  }

  async function ensureObservedRepository(
    repository: { owner: string; name: string },
    row: RepositoryIntentSnapshot,
    current: RepositoryIntentSnapshot,
    authorizeCreate: boolean,
  ) {
    const existing = await options.forge.setupRepository(repository, row.setupID);
    if (existing) return existing;
    if (!authorizeCreate) {
      assertRepositoryIntentMutable(current, { state: "uncertain" });
      await updateRepositoryIntentState(db, row.commandID, { state: "uncertain" });
      await updateActiveDraftState(db, row.setupID, row.userID, {
        state: "checking",
        error:
          "Repository creation is still unconfirmed. Kabiro keeps checking without repeating creation or import.",
      });
      return null;
    }
    const token = await loadVerifiedImportToken(row);
    assertRepositoryIntentMutable(current, { state: "create-intended" });
    await updateRepositoryIntentState(db, row.commandID, { state: "create-intended" });
    return options.forge.createSetupRepository({
      repository,
      setupID: row.setupID,
      ...(row.kind === "import" ? { sourceURL: row.sourceURL } : {}),
      ...(token ? { importToken: token } : {}),
    });
  }

  async function executeRegistration(row: RepositoryIntentSnapshot, authorizeCreate: boolean) {
    // Cross-process serialization covers the external call, not just SQL intent.
    try {
      await withTryAdvisoryLock(options.database, `project-setup:${row.setupID}`, async () => {
        await access.requireSystemManager(row.userID);
        const current = await loadRepositoryIntent(db, row.commandID);
        if (!current) throw setupConflictError();
        if (current.state === "committed") {
          await removeCredential(current);
          return;
        }
        const repository = { owner: options.forgeOwner, name: row.slug };
        let observed = await ensureObservedRepository(repository, row, current, authorizeCreate);
        if (!observed) return;
        if (isStarterProjectKind(row.kind)) {
          await ensureStarterFiles(repository, observed.defaultBranch, row, current);
          observed = { defaultBranch: "main", empty: false };
        }
        const head = await options.forge.getBranch(repository, observed.defaultBranch);
        if (!head || observed.empty) throw setupUnavailableError();
        await finishRegistration(row, observed.defaultBranch);
      });
    } catch (error) {
      const ambiguous =
        error instanceof ForgeAmbiguousWriteError ||
        (error instanceof CommandError && error.code === "unavailable");
      await updateRepositoryIntentState(db, row.commandID, {
        state: ambiguous ? "uncertain" : "failed",
        error: ambiguous
          ? "Repository setup is unconfirmed. Kabiro is checking without repeating creation or import."
          : "Repository setup could not finish. Check the repository access and try again.",
        completed: !ambiguous,
      });
      await updateActiveDraftState(db, row.setupID, row.userID, {
        state: ambiguous ? "checking" : "failed",
        error: ambiguous
          ? "Repository setup is unconfirmed. Kabiro is checking without repeating creation or import."
          : "Repository setup could not finish. Check repository access.",
        excludeCreated: true,
      });
      if (!ambiguous)
        await removeCredential(row).catch(
          reportFailure("Setup repository credential cleanup failed"),
        );
    }
  }

  async function view(userID: string): Promise<ProjectSetupView | null> {
    await access.requireSystemManager(userID);
    return loadSetupDraft(db, userID);
  }

  async function begin(userID: string) {
    await access.requireSystemManager(userID);
    await db
      .insert(projectSetupDraft)
      .values({
        id: crypto.randomUUID(),
        userId: userID,
        state: "draft",
        payload: initialDraftPayload,
        createdBy: userID,
      })
      .onConflictDoNothing({
        target: projectSetupDraft.userId,
        where: expression`${projectSetupDraft.completedAt} IS NULL`,
      });
    return view(userID);
  }

  async function save(userID: string, input: unknown) {
    await access.requireSystemManager(userID);
    const value = projectSetupSave.parse(input);
    const rows = await db
      .update(projectSetupDraft)
      .set({
        payload: expression`${projectSetupDraft.payload} || jsonb_build_object('name', ${value.name}::text, 'slug', ${value.slug}::text, 'kind', ${value.kind}::text, 'sourceURL', ${value.sourceURL}::text, 'version', (${projectSetupDraft.payload}->>'version')::bigint + 1)`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(projectSetupDraft.id, value.id),
          eq(projectSetupDraft.userId, userID),
          isNull(projectSetupDraft.completedAt),
          expression`(${projectSetupDraft.payload}->>'version')::bigint = ${value.version}`,
          eq(projectSetupDraft.state, "draft"),
        ),
      )
      .returning({ id: projectSetupDraft.id });
    if (!rows.length) throw setupConflictError();
    return view(userID);
  }

  async function startAnother(userID: string, setupID: string) {
    await access.requireSystemManager(userID);
    // Keep every external intent immutable. A new draft is a new operation,
    // never a retry with changed credentials or a replacement of retained Git.
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const rows = await tx
        .update(projectSetupDraft)
        .set({
          completedAt: expression`now()`,
          updatedAt: expression`now()`,
        })
        .where(
          and(
            eq(projectSetupDraft.userId, userID),
            eq(projectSetupDraft.id, setupID),
            isNull(projectSetupDraft.completedAt),
            inArray(projectSetupDraft.state, ["checking", "failed"]),
          ),
        )
        .returning({ id: projectSetupDraft.id });
      if (!rows.length) throw setupConflictError();
      await tx.insert(projectSetupDraft).values({
        id: crypto.randomUUID(),
        userId: userID,
        state: "draft",
        payload: initialDraftPayload,
        createdBy: userID,
      });
    });
    return view(userID);
  }

  async function admitCreateIn(
    transaction: Parameters<typeof drizzleTransaction>[0],
    userID: string,
    value: SetupCreateInput,
  ): Promise<boolean> {
    const tx = drizzleTransaction(transaction);
    const draft = await loadSetupDraft(tx, userID, true);
    if (!draft || draft.id !== value.id) throw setupConflictError();
    if (draft.commandID) {
      if (draft.commandID !== value.commandID) throw setupConflictError();
      return false;
    }
    if (draft.version !== value.version || draft.state !== "draft" || !draft.name || !draft.slug)
      throw setupConflictError();
    const sourceURL = resolveSetupSourceURL(draft, options.importOrigins);
    if (value.importToken && draft.kind !== "import") throw setupConflictError();
    if (value.importToken && !options.secrets.configured) throw setupUnavailableError();
    const projectID = crypto.randomUUID();
    await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`project-setup-identity:${projectID}`},0))`;
    await transaction`SELECT pg_advisory_xact_lock(hashtextextended(${`project-setup-slug:${draft.slug}`},0))`;
    const fingerprint = computeRepositoryFingerprint(options.signingKey, {
      setupID: value.id,
      name: draft.name,
      slug: draft.slug,
      kind: draft.kind,
      sourceURL,
      token: value.importToken ?? "",
    });
    const key = value.importToken ? `imports/${value.id}/${value.commandID}` : null;
    await assertNoExistingProjectOrIntentIn(tx, {
      projectID,
      setupID: value.id,
      slug: draft.slug,
      credentialKey: key,
    });
    await tx.insert(operation).values({
      id: value.commandID,
      kind: REPOSITORY_INTENT_KIND,
      scopeType: "project",
      scopeId: projectID,
      idempotencyKey: repositoryIntentKey(projectID),
      state: key ? "credential-intended" : "create-intended",
      payload: {
        setupId: value.id,
        name: draft.name,
        slug: draft.slug,
        kind: draft.kind,
        sourceUrl: sourceURL,
        credentialKey: key,
        fingerprint,
      },
      createdBy: userID,
    });
    await tx
      .update(projectSetupDraft)
      .set({
        state: "creating",
        payload: expression`${projectSetupDraft.payload} || jsonb_build_object('commandID', ${value.commandID}::text)`,
        error: null,
        updatedAt: expression`now()`,
      })
      .where(eq(projectSetupDraft.id, value.id));
    return true;
  }

  async function create(userID: string, input: unknown) {
    await access.requireSystemManager(userID);
    const value = projectSetupCreate.parse(input);
    const admitted = await sql.begin((transaction) => admitCreateIn(transaction, userID, value));
    const row = await loadRepositoryIntent(db, value.commandID);
    if (!row || row.userID !== userID) throw setupConflictError();
    await ensureImportCredential(row, value.importToken);
    await executeRegistration(row, admitted || row.state === "credential-intended");
    return view(userID);
  }

  async function check(userID: string, setupID: string) {
    const draft = await view(userID);
    if (!draft || draft.id !== setupID) throw setupConflictError();
    if (draft.commandID) {
      const row = await loadRepositoryIntent(db, draft.commandID);
      if (row) await executeRegistration(row, false);
    }
    return view(userID);
  }

  async function retry(userID: string, setupID: string) {
    const draft = await view(userID);
    if (!draft || draft.id !== setupID || draft.state !== "failed" || !draft.commandID)
      throw setupConflictError();
    const row = await loadRepositoryIntent(db, draft.commandID);
    if (row?.state !== "failed") throw setupConflictError();
    await executeRegistration(row, true);
    return view(userID);
  }

  async function recover() {
    // An explicit new draft must not strand an older unconfirmed operation.
    // Observation can settle it, but never authorizes another external create.
    for (const row of await listRecoverableIntents(db)) {
      const saved = await loadRepositoryIntent(db, row.commandID);
      if (saved) await executeRegistration(saved, false);
    }
    for (const row of await listPendingCredentialCleanupIntents(db)) {
      const saved = await loadRepositoryIntent(db, row.commandID);
      if (saved) await removeCredential(saved);
    }
  }

  return { view, begin, startAnother, save, create, check, retry, recover };
}

type Database = ReturnType<typeof createDatabase>;
type SetupDb = Database["db"] | ReturnType<typeof drizzleTransaction>;

const REPOSITORY_INTENT_KIND = "projects.repository_intent";

type SetupDraftState = "draft" | "creating" | "checking" | "failed" | "created";

type RepositoryIntentState =
  | "credential-intended"
  | "create-intended"
  | "repository-ready"
  | "committed"
  | "uncertain"
  | "failed";

const RECOVERABLE_INTENT_STATES = [
  "credential-intended",
  "create-intended",
  "repository-ready",
  "uncertain",
] as const;

type RepositoryIntentPayload = {
  setupId: string;
  name: string;
  slug: string;
  kind: "starter" | "import";
  sourceUrl: string;
  credentialKey: string | null;
  fingerprint: string;
};

type RepositoryIntentResult = {
  defaultBranch?: string | null;
  credentialRemovedAt?: string | null;
};

type RepositoryIntentSnapshot = {
  commandID: string;
  setupID: string;
  userID: string;
  projectID: string;
  name: string;
  slug: string;
  kind: "starter" | "import";
  sourceURL: string;
  credentialKey: string | null;
  fingerprint: string;
  state: RepositoryIntentState;
  defaultBranch: string | null;
  credentialRemovedAt: string | null;
  createdAt: Date;
  completedAt: Date | null;
};

type RepositoryIntentMutation = {
  commandID?: string;
  setupID?: string;
  userID?: string;
  projectID?: string;
  name?: string;
  slug?: string;
  kind?: "starter" | "import";
  sourceURL?: string;
  credentialKey?: string | null;
  fingerprint?: string;
  state?: RepositoryIntentState;
  defaultBranch?: string | null;
  failure?: string | null;
  credentialRemovedAt?: string | null;
  createdAt?: Date;
  completedAt?: Date | null;
};

const IMMUTABLE_INTENT_KEYS = [
  "commandID",
  "setupID",
  "userID",
  "projectID",
  "name",
  "slug",
  "kind",
  "sourceURL",
  "credentialKey",
  "fingerprint",
] as const;

const repositoryIntentKey = (projectID: string) => `${REPOSITORY_INTENT_KIND}:${projectID}`;

const initialDraftPayload = {
  version: 1,
  name: "",
  slug: "",
  kind: "starter",
  sourceURL: "",
  commandID: null,
};

const setupConflictError = () =>
  new CommandError("conflict", "Project setup changed. Reload before continuing.");

const setupUnavailableError = () =>
  new CommandError(
    "unavailable",
    "Repository setup is still being checked. Your setup is retained.",
  );

function computeRepositoryFingerprint(
  signingKey: string,
  input: {
    setupID: string;
    name: string;
    slug: string;
    kind: "starter" | "import";
    sourceURL: string;
    token: string;
  },
): string {
  return createHmac("sha256", signingKey).update(JSON.stringify(input)).digest("hex");
}

/**
 * Enforces the immutability invariants formerly checked by the PostgreSQL
 * `guard_project_repository_intent` trigger: intent identity/inputs are
 * immutable, committed state/branch/completion are final, and credential
 * removal timestamp cannot change once recorded.
 */
export function assertRepositoryIntentMutable(
  current: RepositoryIntentSnapshot,
  next: RepositoryIntentMutation,
) {
  const immutableChanged =
    IMMUTABLE_INTENT_KEYS.some((key) => next[key] !== undefined && next[key] !== current[key]) ||
    (next.createdAt !== undefined && next.createdAt.getTime() !== current.createdAt.getTime());
  const committedChanged =
    current.state === "committed" &&
    ((next.state !== undefined && next.state !== current.state) ||
      (next.defaultBranch !== undefined && next.defaultBranch !== current.defaultBranch) ||
      (next.completedAt !== undefined &&
        next.completedAt?.getTime() !== current.completedAt?.getTime()));
  const credentialRemovalChanged =
    current.credentialRemovedAt !== null &&
    next.credentialRemovedAt !== undefined &&
    next.credentialRemovedAt !== current.credentialRemovedAt;
  if (immutableChanged || committedChanged || credentialRemovalChanged)
    throw new CommandError("conflict", "Project repository intent is immutable");
}

function parseDraftRow(row: typeof projectSetupDraft.$inferSelect): ProjectSetupView {
  const payload = row.payload;
  const result = row.result;
  return projectSetupView.parse({
    id: row.id,
    version: payload["version"],
    name: payload["name"],
    slug: payload["slug"],
    kind: payload["kind"],
    sourceURL: payload["sourceURL"],
    state: row.state,
    projectID: typeof result?.["projectID"] === "string" ? result["projectID"] : null,
    commandID: typeof payload["commandID"] === "string" ? payload["commandID"] : null,
    failure: row.error,
  });
}

async function loadSetupDraft(
  db: SetupDb,
  userID: string,
  lock = false,
): Promise<ProjectSetupView | null> {
  const base = db
    .select()
    .from(projectSetupDraft)
    .where(
      and(
        eq(projectSetupDraft.userId, userID),
        or(isNull(projectSetupDraft.completedAt), eq(projectSetupDraft.state, "created")),
      ),
    )
    .orderBy(
      desc(expression`(${projectSetupDraft.completedAt} IS NULL)`),
      expression`${projectSetupDraft.completedAt} DESC NULLS LAST`,
      desc(projectSetupDraft.createdAt),
    )
    .limit(1);
  const [row] = lock ? await base.for("update") : await base;
  return row ? parseDraftRow(row) : null;
}

async function loadRepositoryIntent(
  db: SetupDb,
  commandID: string,
): Promise<RepositoryIntentSnapshot | undefined> {
  const [row] = await db
    .select({
      commandID: operation.id,
      userID: operation.createdBy,
      projectID: operation.scopeId,
      state: operation.state,
      payload: operation.payload,
      result: operation.result,
      createdAt: operation.createdAt,
      completedAt: operation.completedAt,
    })
    .from(operation)
    .where(
      and(
        eq(operation.id, commandID),
        eq(operation.kind, REPOSITORY_INTENT_KIND),
        eq(operation.scopeType, "project"),
      ),
    );
  if (!row?.userID) return undefined;
  const payload = row.payload as RepositoryIntentPayload;
  const result = row.result as RepositoryIntentResult | null;
  return {
    commandID: row.commandID,
    setupID: payload.setupId,
    userID: row.userID,
    projectID: row.projectID,
    name: payload.name,
    slug: payload.slug,
    kind: payload.kind,
    sourceURL: payload.sourceUrl,
    credentialKey: payload.credentialKey ?? null,
    fingerprint: payload.fingerprint,
    state: row.state as RepositoryIntentState,
    defaultBranch: result?.defaultBranch ?? null,
    credentialRemovedAt: result?.credentialRemovedAt ?? null,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  };
}

async function updateRepositoryIntentState(
  db: SetupDb,
  commandID: string,
  patch: {
    state: RepositoryIntentState;
    error?: string | null;
    completed?: boolean;
    defaultBranch?: string;
  },
): Promise<void> {
  await db
    .update(operation)
    .set({
      state: patch.state,
      ...(patch.defaultBranch !== undefined
        ? {
            result: expression`COALESCE(${operation.result}, '{}'::jsonb) || jsonb_build_object('defaultBranch', ${patch.defaultBranch}::text)`,
          }
        : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      updatedAt: expression`now()`,
      ...(patch.completed !== undefined
        ? { completedAt: patch.completed ? expression`now()` : null }
        : {}),
    })
    .where(
      and(
        eq(operation.id, commandID),
        eq(operation.kind, REPOSITORY_INTENT_KIND),
        ne(operation.state, "committed"),
      ),
    );
}

async function updateActiveDraftState(
  db: SetupDb,
  setupID: string,
  userID: string,
  patch: {
    state: SetupDraftState;
    error: string | null;
    excludeCreated?: boolean;
  },
): Promise<void> {
  await db
    .update(projectSetupDraft)
    .set({
      state: patch.state,
      error: patch.error,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        eq(projectSetupDraft.id, setupID),
        eq(projectSetupDraft.userId, userID),
        isNull(projectSetupDraft.completedAt),
        patch.excludeCreated ? ne(projectSetupDraft.state, "created") : undefined,
      ),
    );
}

async function listRecoverableIntents(db: SetupDb): Promise<{ commandID: string }[]> {
  return db
    .select({ commandID: operation.id })
    .from(operation)
    .where(
      and(
        eq(operation.kind, REPOSITORY_INTENT_KIND),
        eq(operation.scopeType, "project"),
        inArray(operation.state, [...RECOVERABLE_INTENT_STATES]),
      ),
    );
}

async function listPendingCredentialCleanupIntents(db: SetupDb): Promise<{ commandID: string }[]> {
  return db
    .select({ commandID: operation.id })
    .from(operation)
    .where(
      and(
        eq(operation.kind, REPOSITORY_INTENT_KIND),
        eq(operation.scopeType, "project"),
        inArray(operation.state, ["committed", "failed"]),
        expression`(${operation.payload}->>'credentialKey') IS NOT NULL`,
        expression`(${operation.result}->>'credentialRemovedAt') IS NULL`,
      ),
    );
}
