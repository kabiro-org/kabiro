import { createHmac } from "node:crypto";
import { and, eq, sql as expression, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  installationSetting,
  type ProjectSetupDraftRecord,
  project,
  projectMembership,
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
  pendingIntents: readonly RepositoryIntentRecord[],
  params: { projectID: string; setupID: string; slug: string; credentialKey: string | null },
): Promise<void> {
  // Check before recording/dispatching Git creation. A retained Project or
  // another admitted setup is never converted or adopted as the fresh one.
  const pendingConflict = pendingIntents.some(
    (entry) =>
      entry.projectID === params.projectID ||
      entry.setupID === params.setupID ||
      entry.slug === params.slug ||
      (params.credentialKey !== null && entry.credentialKey === params.credentialKey),
  );
  if (pendingConflict) throw setupConflictError();
  const [existing] = await tx
    .select({ id: project.id })
    .from(project)
    .where(
      or(
        eq(project.id, params.projectID),
        eq(project.slug, params.slug),
        expression`${project.setupState}->'repositoryIntent'->>'setupID' = ${params.setupID}`,
        ...(params.credentialKey
          ? [
              expression`${project.setupState}->'repositoryIntent'->>'credentialKey' = ${params.credentialKey}`,
            ]
          : []),
      ),
    )
    .limit(1);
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

const activeSetupRegistrations = new Set<string>();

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
    const current = await loadRepositoryIntent(db, row.commandID);
    if (!current || current.credentialRemovedAt !== null) return;
    await options.secrets.remove(row.credentialKey);
    const removedAt = new Date().toISOString();
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const updated = await tx
        .update(project)
        .set({
          setupState: expression`jsonb_set(${project.setupState}, '{repositoryIntent}', (${project.setupState}->'repositoryIntent') || jsonb_build_object('credentialRemovedAt', ${removedAt}::text, 'updatedAt', ${removedAt}::text))`,
        })
        .where(
          and(
            eq(project.id, row.projectID),
            expression`${project.setupState}->'repositoryIntent'->>'commandID' = ${row.commandID}`,
            expression`(${project.setupState}->'repositoryIntent'->>'credentialRemovedAt') IS NULL`,
          ),
        )
        .returning({ id: project.id });
      if (updated.length) return;
      await mutatePendingIntentIn(tx, row.commandID, (entry) =>
        entry.credentialRemovedAt === null
          ? { ...entry, credentialRemovedAt: removedAt, updatedAt: removedAt }
          : null,
      );
    });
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
      const [manager] = await tx
        .select({ userID: accountAccess.userId })
        .from(accountAccess)
        .where(
          and(eq(accountAccess.userId, row.userID), isNotNull(accountAccess.administratorSince)),
        )
        .for("update");
      if (!manager) throw new CommandError("forbidden", "System Manager access required");
      const [existingProject] = await tx
        .select({ setupState: project.setupState })
        .from(project)
        .where(eq(project.id, row.projectID))
        .for("no key update");
      const existingIntent = parseRepositoryIntent(existingProject?.setupState);
      if (existingIntent?.state === "committed") return;
      const pending = await lockPendingIntentsIn(tx);
      const locked = pending.find((entry) => entry.commandID === row.commandID);
      if (locked) {
        assertRepositoryIntentMutable(toRepositoryIntentSnapshot(locked), {
          state: "committed",
          defaultBranch: branch,
        });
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
      const now = new Date().toISOString();
      const committedIntent: RepositoryIntentRecord = {
        ...(locked ?? { ...row, createdAt: row.createdAt.toISOString() }),
        state: "committed",
        defaultBranch: branch,
        error: null,
        updatedAt: now,
        completedAt: now,
      };
      await tx
        .update(project)
        .set({
          setupState: expression`${project.setupState} || jsonb_build_object('repositoryIntent', ${JSON.stringify(committedIntent)}::jsonb)`,
        })
        .where(eq(project.id, row.projectID));
      await writePendingIntentsIn(
        tx,
        pending.filter((entry) => entry.commandID !== row.commandID),
        row.userID,
      );
      await tx
        .update(accountAccess)
        .set({
          setupDraft: expression`${accountAccess.setupDraft} || jsonb_build_object(
            'state', 'created'::text,
            'projectID', ${row.projectID}::text,
            'failure', NULL::text,
            'updatedAt', to_jsonb(now()),
            'completedAt', to_jsonb(now())
          )`,
          updatedAt: expression`now()`,
        })
        .where(
          and(
            eq(accountAccess.userId, row.userID),
            isNotNull(accountAccess.setupDraft),
            expression`${accountAccess.setupDraft}->>'id' = ${row.setupID}`,
            expression`(${accountAccess.setupDraft}->>'completedAt') IS NULL`,
            expression`${accountAccess.setupDraft}->>'commandID' = ${row.commandID}`,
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
      await updateRepositoryIntentState(options.database, row.commandID, {
        state: "repository-ready",
      });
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
      await updateRepositoryIntentState(options.database, row.commandID, { state: "uncertain" });
      await updateActiveDraftState(db, row.setupID, row.userID, {
        state: "checking",
        error:
          "Repository creation is still unconfirmed. Kabiro keeps checking without repeating creation or import.",
      });
      return null;
    }
    const token = await loadVerifiedImportToken(row);
    assertRepositoryIntentMutable(current, { state: "create-intended" });
    await updateRepositoryIntentState(options.database, row.commandID, {
      state: "create-intended",
    });
    return options.forge.createSetupRepository({
      repository,
      setupID: row.setupID,
      ...(row.kind === "import" ? { sourceURL: row.sourceURL } : {}),
      ...(token ? { importToken: token } : {}),
    });
  }

  async function runRegistration(row: RepositoryIntentSnapshot, authorizeCreate: boolean) {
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
  }

  async function executeRegistration(row: RepositoryIntentSnapshot, authorizeCreate: boolean) {
    if (activeSetupRegistrations.has(row.setupID)) return;
    activeSetupRegistrations.add(row.setupID);
    try {
      await runRegistration(row, authorizeCreate);
    } catch (error) {
      const ambiguous =
        error instanceof ForgeAmbiguousWriteError ||
        (error instanceof CommandError && error.code === "unavailable");
      await updateRepositoryIntentState(options.database, row.commandID, {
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
    } finally {
      activeSetupRegistrations.delete(row.setupID);
    }
  }

  async function view(userID: string): Promise<ProjectSetupView | null> {
    await access.requireSystemManager(userID);
    return loadSetupDraft(db, userID);
  }

  async function begin(userID: string) {
    await access.requireSystemManager(userID);
    await db
      .update(accountAccess)
      .set({
        setupDraft: createInitialDraft(crypto.randomUUID()),
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(accountAccess.userId, userID),
          or(
            isNull(accountAccess.setupDraft),
            expression`(${accountAccess.setupDraft}->>'completedAt') IS NOT NULL`,
          ),
        ),
      );
    return view(userID);
  }

  async function save(userID: string, input: unknown) {
    await access.requireSystemManager(userID);
    const value = projectSetupSave.parse(input);
    const rows = await db
      .update(accountAccess)
      .set({
        setupDraft: expression`${accountAccess.setupDraft} || jsonb_build_object(
          'name', ${value.name}::text,
          'slug', ${value.slug}::text,
          'kind', ${value.kind}::text,
          'sourceURL', ${value.sourceURL}::text,
          'version', (${accountAccess.setupDraft}->>'version')::bigint + 1,
          'updatedAt', to_jsonb(now())
        )`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(accountAccess.userId, userID),
          isNotNull(accountAccess.setupDraft),
          expression`${accountAccess.setupDraft}->>'id' = ${value.id}`,
          expression`(${accountAccess.setupDraft}->>'completedAt') IS NULL`,
          expression`(${accountAccess.setupDraft}->>'version')::bigint = ${value.version}`,
          expression`${accountAccess.setupDraft}->>'state' = 'draft'`,
        ),
      )
      .returning({ userId: accountAccess.userId });
    if (!rows.length) throw setupConflictError();
    return view(userID);
  }

  async function startAnother(userID: string, setupID: string) {
    await access.requireSystemManager(userID);
    // Keep every external intent immutable. A new draft is a new operation,
    // never a retry with changed credentials or a replacement of retained Git.
    const rows = await db
      .update(accountAccess)
      .set({
        setupDraft: createInitialDraft(crypto.randomUUID()),
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(accountAccess.userId, userID),
          isNotNull(accountAccess.setupDraft),
          expression`${accountAccess.setupDraft}->>'id' = ${setupID}`,
          expression`(${accountAccess.setupDraft}->>'completedAt') IS NULL`,
          expression`${accountAccess.setupDraft}->>'state' IN ('checking', 'failed')`,
        ),
      )
      .returning({ userId: accountAccess.userId });
    if (!rows.length) throw setupConflictError();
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
    const pendingIntents = await lockPendingIntentsIn(tx);
    const fingerprint = computeRepositoryFingerprint(options.signingKey, {
      setupID: value.id,
      name: draft.name,
      slug: draft.slug,
      kind: draft.kind,
      sourceURL,
      token: value.importToken ?? "",
    });
    const key = value.importToken ? `imports/${value.id}/${value.commandID}` : null;
    await assertNoExistingProjectOrIntentIn(tx, pendingIntents, {
      projectID,
      setupID: value.id,
      slug: draft.slug,
      credentialKey: key,
    });
    const now = new Date().toISOString();
    const record: RepositoryIntentRecord = {
      commandID: value.commandID,
      setupID: value.id,
      userID,
      projectID,
      name: draft.name,
      slug: draft.slug,
      kind: draft.kind,
      sourceURL,
      credentialKey: key,
      fingerprint,
      state: key ? "credential-intended" : "create-intended",
      defaultBranch: null,
      error: null,
      credentialRemovedAt: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await writePendingIntentsIn(tx, [...pendingIntents, record], userID);
    await tx
      .update(accountAccess)
      .set({
        setupDraft: expression`${accountAccess.setupDraft} || jsonb_build_object(
          'state', 'creating'::text,
          'commandID', ${value.commandID}::text,
          'failure', NULL::text,
          'updatedAt', to_jsonb(now())
        )`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(accountAccess.userId, userID),
          isNotNull(accountAccess.setupDraft),
          expression`${accountAccess.setupDraft}->>'id' = ${value.id}`,
        ),
      );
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

const PENDING_REPOSITORY_INTENTS_KEY = "project_setup_repository_intents";

type SetupDraftState = "draft" | "creating" | "checking" | "failed" | "created";

type RepositoryIntentState =
  | "credential-intended"
  | "create-intended"
  | "repository-ready"
  | "committed"
  | "uncertain"
  | "failed";

const RECOVERABLE_INTENT_STATES: readonly RepositoryIntentState[] = [
  "credential-intended",
  "create-intended",
  "repository-ready",
  "uncertain",
];

export type RepositoryIntentRecord = {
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
  error: string | null;
  credentialRemovedAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

type RepositoryIntentSnapshot = Omit<
  RepositoryIntentRecord,
  "error" | "updatedAt" | "createdAt" | "completedAt"
> & { createdAt: Date; completedAt: Date | null };

type RepositoryIntentMutation = Partial<RepositoryIntentSnapshot> & { failure?: string | null };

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

const MAX_RETAINED_FAILED_INTENTS = 50;

function parseRepositoryIntent(raw: unknown): RepositoryIntentRecord | null {
  const intent =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)["repositoryIntent"]
      : null;
  return intent && typeof intent === "object" && !Array.isArray(intent)
    ? (intent as RepositoryIntentRecord)
    : null;
}

function parsePendingIntents(raw: unknown): RepositoryIntentRecord[] {
  const intents =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)["intents"]
      : null;
  return Array.isArray(intents) ? [...(intents as RepositoryIntentRecord[])] : [];
}

function prunePendingIntents(list: readonly RepositoryIntentRecord[]): RepositoryIntentRecord[] {
  const isTerminalFailed = (entry: RepositoryIntentRecord) =>
    entry.state === "failed" &&
    (entry.credentialKey === null || entry.credentialRemovedAt !== null);
  return [
    ...list.filter((entry) => !isTerminalFailed(entry)),
    ...list.filter(isTerminalFailed).slice(-MAX_RETAINED_FAILED_INTENTS),
  ];
}

async function readPendingIntents(db: SetupDb): Promise<RepositoryIntentRecord[]> {
  const [row] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, PENDING_REPOSITORY_INTENTS_KEY));
  return parsePendingIntents(row?.payload);
}

async function lockPendingIntentsIn(tx: SetupDb): Promise<RepositoryIntentRecord[]> {
  await tx
    .insert(installationSetting)
    .values({
      key: PENDING_REPOSITORY_INTENTS_KEY,
      state: "active",
      payload: { intents: [] },
      updatedBy: null,
    })
    .onConflictDoNothing({ target: installationSetting.key });
  const [row] = await tx
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, PENDING_REPOSITORY_INTENTS_KEY))
    .for("update");
  return parsePendingIntents(row?.payload);
}

async function writePendingIntentsIn(
  tx: SetupDb,
  intents: readonly RepositoryIntentRecord[],
  updatedBy?: string,
): Promise<void> {
  await tx
    .update(installationSetting)
    .set({
      state: "active",
      payload: { intents: prunePendingIntents(intents) },
      ...(updatedBy ? { updatedBy } : {}),
      updatedAt: expression`now()`,
    })
    .where(eq(installationSetting.key, PENDING_REPOSITORY_INTENTS_KEY));
}

function toRepositoryIntentSnapshot(record: RepositoryIntentRecord): RepositoryIntentSnapshot {
  const { error: _error, updatedAt: _updatedAt, ...rest } = record;
  return {
    ...rest,
    credentialKey: record.credentialKey ?? null,
    defaultBranch: record.defaultBranch ?? null,
    credentialRemovedAt: record.credentialRemovedAt ?? null,
    createdAt: new Date(record.createdAt),
    completedAt: record.completedAt ? new Date(record.completedAt) : null,
  };
}

async function mutatePendingIntentIn(
  tx: SetupDb,
  commandID: string,
  updater: (entry: RepositoryIntentRecord) => RepositoryIntentRecord | null,
): Promise<void> {
  const pending = await lockPendingIntentsIn(tx);
  const index = pending.findIndex((entry) => entry.commandID === commandID);
  const target = index >= 0 ? pending[index] : undefined;
  const next = target ? updater(target) : null;
  if (!next) return;
  await writePendingIntentsIn(
    tx,
    pending.map((entry, i) => (i === index ? next : entry)),
  );
}

function createInitialDraft(id: string): ProjectSetupDraftRecord {
  const now = new Date().toISOString();
  return {
    id,
    state: "draft",
    version: 1,
    name: "",
    slug: "",
    kind: "starter",
    sourceURL: "",
    commandID: null,
    projectID: null,
    failure: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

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

async function loadSetupDraft(
  db: SetupDb,
  userID: string,
  lock = false,
): Promise<ProjectSetupView | null> {
  const base = db
    .select({ setupDraft: accountAccess.setupDraft })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userID))
    .limit(1);
  const [row] = lock ? await base.for("update") : await base;
  if (!row?.setupDraft) return null;
  if (row.setupDraft.completedAt !== null && row.setupDraft.state !== "created") return null;
  const { createdAt: _c, updatedAt: _u, completedAt: _d, ...view } = row.setupDraft;
  return projectSetupView.parse(view);
}

async function loadRepositoryIntent(
  db: SetupDb,
  commandID: string,
): Promise<RepositoryIntentSnapshot | undefined> {
  const inFlight = (await readPendingIntents(db)).find((entry) => entry.commandID === commandID);
  if (inFlight) return toRepositoryIntentSnapshot(inFlight);
  const [projectRow] = await db
    .select({ setupState: project.setupState })
    .from(project)
    .where(expression`${project.setupState}->'repositoryIntent'->>'commandID' = ${commandID}`)
    .limit(1);
  const committed = parseRepositoryIntent(projectRow?.setupState);
  return committed ? toRepositoryIntentSnapshot(committed) : undefined;
}

async function updateRepositoryIntentState(
  database: Database,
  commandID: string,
  patch: {
    state: RepositoryIntentState;
    error?: string | null;
    completed?: boolean;
    defaultBranch?: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await database.client.begin((transaction) =>
    mutatePendingIntentIn(drizzleTransaction(transaction), commandID, (entry) =>
      entry.state === "committed"
        ? null
        : {
            ...entry,
            state: patch.state,
            ...(patch.defaultBranch !== undefined ? { defaultBranch: patch.defaultBranch } : {}),
            ...(patch.error !== undefined ? { error: patch.error } : {}),
            updatedAt: now,
            ...(patch.completed !== undefined ? { completedAt: patch.completed ? now : null } : {}),
          },
    ),
  );
}

async function updateActiveDraftState(
  db: SetupDb,
  setupID: string,
  userID: string,
  patch: { state: SetupDraftState; error: string | null; excludeCreated?: boolean },
): Promise<void> {
  await db
    .update(accountAccess)
    .set({
      setupDraft: expression`${accountAccess.setupDraft} || jsonb_build_object(
        'state', ${patch.state}::text,
        'failure', ${patch.error}::text,
        'updatedAt', to_jsonb(now())
      )`,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        eq(accountAccess.userId, userID),
        isNotNull(accountAccess.setupDraft),
        expression`${accountAccess.setupDraft}->>'id' = ${setupID}`,
        expression`(${accountAccess.setupDraft}->>'completedAt') IS NULL`,
        patch.excludeCreated
          ? expression`${accountAccess.setupDraft}->>'state' <> 'created'`
          : undefined,
      ),
    );
}

async function listRecoverableIntents(db: SetupDb): Promise<{ commandID: string }[]> {
  return (await readPendingIntents(db))
    .filter((entry) => RECOVERABLE_INTENT_STATES.includes(entry.state))
    .map((entry) => ({ commandID: entry.commandID }));
}

async function listPendingCredentialCleanupIntents(db: SetupDb): Promise<{ commandID: string }[]> {
  const needsCleanup = (entry: RepositoryIntentRecord | null): entry is RepositoryIntentRecord =>
    entry !== null &&
    (entry.state === "committed" || entry.state === "failed") &&
    entry.credentialKey !== null &&
    entry.credentialRemovedAt === null;
  const pending = (await readPendingIntents(db)).filter(needsCleanup);
  const committedRows = await db
    .select({ setupState: project.setupState })
    .from(project)
    .where(
      and(
        expression`(${project.setupState}->'repositoryIntent'->>'state') IN ('committed', 'failed')`,
        expression`(${project.setupState}->'repositoryIntent'->>'credentialKey') IS NOT NULL`,
        expression`(${project.setupState}->'repositoryIntent'->>'credentialRemovedAt') IS NULL`,
      ),
    );
  const committed = committedRows
    .map((row) => parseRepositoryIntent(row.setupState))
    .filter(needsCleanup);
  return [...pending, ...committed].map((entry) => ({ commandID: entry.commandID }));
}
