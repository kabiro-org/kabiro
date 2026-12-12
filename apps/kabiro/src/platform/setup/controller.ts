import { createHmac } from "node:crypto";
import { and, eq, sql as expression, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { membershipInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
  accountAccess,
  type ProjectSetupDraftRecord,
  project,
  projectMembership,
  type RepositoryIntentRecord,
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
import {
  createAccessController,
  enqueueAccessRevocationIn,
  enqueueProjectAccessIn,
} from "../access/api";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../secrets/openbao";
import { reportFailure } from "../server/failure-log";
import { starterFiles } from "./starter";

type Database = ReturnType<typeof createDatabase>;
type SetupDb = Database["db"] | ReturnType<typeof drizzleTransaction>;

const MAX_RETAINED_FAILED = 50;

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

export type { RepositoryIntentRecord };
type IntentState = RepositoryIntentRecord["state"];

const RECOVERABLE_STATES: readonly IntentState[] = [
  "credential-intended",
  "create-intended",
  "repository-ready",
  "uncertain",
];

const conflictError = () =>
  new CommandError("conflict", "Project setup changed. Reload before continuing.");
const unavailableError = () =>
  new CommandError(
    "unavailable",
    "Repository setup is still being checked. Your setup is retained.",
  );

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

const fingerprintFor = (
  signingKey: string,
  row: Pick<RepositoryIntentRecord, "setupID" | "name" | "slug" | "kind" | "sourceURL">,
  token: string,
) =>
  createHmac("sha256", signingKey)
    .update(
      JSON.stringify({
        setupID: row.setupID,
        name: row.name,
        slug: row.slug,
        kind: row.kind,
        sourceURL: row.sourceURL,
        token,
      }),
    )
    .digest("hex");

function initialDraft(): ProjectSetupDraftRecord {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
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

const asRecord = (raw: unknown): Record<string, unknown> | null =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;

const parseIntent = (raw: unknown): RepositoryIntentRecord | null =>
  (asRecord(asRecord(raw)?.["repositoryIntent"]) as RepositoryIntentRecord | null) ?? null;

const matchesCredential = (stored: ImportCredential, row: RepositoryIntentRecord) =>
  stored.commandID === row.commandID && stored.fingerprint === row.fingerprint;

export function hasPendingIntentConflict(
  pending: readonly Pick<
    RepositoryIntentRecord,
    "projectID" | "setupID" | "slug" | "credentialKey" | "state"
  >[],
  params: { projectID: string; setupID: string; slug: string; key: string | null },
): boolean {
  return pending.some(
    (e) =>
      e.projectID === params.projectID ||
      e.setupID === params.setupID ||
      (e.state !== "failed" && e.slug === params.slug) ||
      (params.key !== null && e.credentialKey === params.key),
  );
}

async function lockSetupIntents(transaction: DatabaseTransaction) {
  await transaction`SELECT pg_advisory_xact_lock(hashtextextended('project-setup-intents', 0))`;
}

async function readAllPending(db: SetupDb): Promise<RepositoryIntentRecord[]> {
  const rows = await db
    .select({ setupIntents: accountAccess.setupIntents })
    .from(accountAccess)
    .where(expression`jsonb_array_length(${accountAccess.setupIntents}) > 0`);
  return rows.flatMap((row) => (Array.isArray(row.setupIntents) ? row.setupIntents : []));
}

async function readUserPending(
  db: SetupDb,
  userID: string,
  lock = false,
): Promise<RepositoryIntentRecord[]> {
  const query = db
    .select({ setupIntents: accountAccess.setupIntents })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userID))
    .limit(1);
  const [row] = lock ? await query.for("update") : await query;
  return Array.isArray(row?.setupIntents) ? [...row.setupIntents] : [];
}

async function writeUserPending(
  tx: SetupDb,
  userID: string,
  list: readonly RepositoryIntentRecord[],
) {
  const isDoneFailed = (e: RepositoryIntentRecord) =>
    e.state === "failed" && (e.credentialKey === null || e.credentialRemovedAt !== null);
  const pruned = [
    ...list.filter((e) => !isDoneFailed(e)),
    ...list.filter(isDoneFailed).slice(-MAX_RETAINED_FAILED),
  ];
  await tx
    .update(accountAccess)
    .set({
      setupIntents: pruned,
      updatedAt: expression`now()`,
    })
    .where(eq(accountAccess.userId, userID));
}

async function mutateUserPending(
  transaction: DatabaseTransaction,
  userID: string,
  commandID: string,
  updater: (entry: RepositoryIntentRecord) => RepositoryIntentRecord | null,
) {
  await lockSetupIntents(transaction);
  const tx = drizzleTransaction(transaction);
  const pending = await readUserPending(tx, userID, true);
  const index = pending.findIndex((e) => e.commandID === commandID);
  const next = index >= 0 && pending[index] ? updater(pending[index]) : null;
  if (next)
    await writeUserPending(
      tx,
      userID,
      pending.map((e, i) => (i === index ? next : e)),
    );
}

async function loadDraft(db: SetupDb, userID: string, lock = false) {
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

async function loadIntent(db: SetupDb, commandID: string) {
  const pending = (await readAllPending(db)).find((e) => e.commandID === commandID);
  if (pending) return pending;
  const [row] = await db
    .select({ setupState: project.setupState })
    .from(project)
    .where(expression`${project.setupState}->'repositoryIntent'->>'commandID' = ${commandID}`)
    .limit(1);
  return parseIntent(row?.setupState) ?? undefined;
}

const activeRegistrations = new Set<string>();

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
  const { client: sql, db } = options.database;
  const access = options.access ?? createAccessController(options.database);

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
      );

  async function setIntentState(
    userID: string,
    commandID: string,
    patch: { state: IntentState; error?: string | null; completed?: boolean },
  ) {
    const now = new Date().toISOString();
    await sql.begin((transaction) =>
      mutateUserPending(transaction, userID, commandID, (e) =>
        e.state === "committed"
          ? null
          : {
              ...e,
              state: patch.state,
              ...(patch.error !== undefined ? { error: patch.error } : {}),
              updatedAt: now,
              ...(patch.completed !== undefined
                ? { completedAt: patch.completed ? now : null }
                : {}),
            },
      ),
    );
  }

  async function removeCredential(row: RepositoryIntentRecord) {
    if (!row.credentialKey) return;
    const current = await loadIntent(db, row.commandID);
    if (!current || current.credentialRemovedAt !== null) return;
    await options.secrets.remove(row.credentialKey);
    const removedAt = new Date().toISOString();
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const updated = await tx
        .update(project)
        .set({
          setupState: expression`jsonb_set(${project.setupState}, '{repositoryIntent}', (${project.setupState}->'repositoryIntent') || ${JSON.stringify({ credentialRemovedAt: removedAt, updatedAt: removedAt })}::jsonb)`,
        })
        .where(
          and(
            eq(project.id, row.projectID),
            expression`${project.setupState}->'repositoryIntent'->>'commandID' = ${row.commandID}`,
            expression`(${project.setupState}->'repositoryIntent'->>'credentialRemovedAt') IS NULL`,
          ),
        )
        .returning({ id: project.id });
      if (updated.length) {
        await notifyInvalidation(transaction, { projectId: row.projectID, scope: "lifecycle" });
      } else {
        await mutateUserPending(transaction, row.userID, row.commandID, (e) =>
          e.credentialRemovedAt === null
            ? { ...e, credentialRemovedAt: removedAt, updatedAt: removedAt }
            : null,
        );
      }
    });
  }

  async function ensureCredential(row: RepositoryIntentRecord, importToken: string | undefined) {
    const fp = fingerprintFor(options.signingKey, row, importToken ?? "");
    if (importToken && fp !== row.fingerprint) throw conflictError();
    if (row.state !== "credential-intended") return;
    const existing = row.credentialKey ? await options.secrets.read(row.credentialKey) : undefined;
    if (!existing) {
      if (fp !== row.fingerprint || !importToken || !row.credentialKey) throw conflictError();
      await options.secrets.create(row.credentialKey, {
        commandID: row.commandID,
        fingerprint: row.fingerprint,
        token: importToken,
      });
    } else if (!matchesCredential(existing, row)) {
      throw conflictError();
    }
  }

  async function finishRegistration(row: RepositoryIntentRecord, branch: string) {
    let skippedAdmins: string[] = [];
    await sql.begin(async (transaction) => {
      await lockSetupIntents(transaction);
      const tx = drizzleTransaction(transaction);
      const [manager] = await tx
        .select({ userID: accountAccess.userId, setupIntents: accountAccess.setupIntents })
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
      if (parseIntent(existingProject?.setupState)?.state === "committed") return;
      const pending = Array.isArray(manager.setupIntents) ? [...manager.setupIntents] : [];
      const locked = pending.find((e) => e.commandID === row.commandID);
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
      skippedAdmins = await enqueueProjectAccessIn(transaction, row.projectID, row.userID);
      const now = new Date().toISOString();
      const committed: RepositoryIntentRecord = {
        ...(locked ?? row),
        state: "committed",
        defaultBranch: branch,
        error: null,
        updatedAt: now,
        completedAt: now,
      };
      await tx
        .update(project)
        .set({
          setupState: expression`${project.setupState} || jsonb_build_object('repositoryIntent', ${JSON.stringify(committed)}::jsonb)`,
        })
        .where(eq(project.id, row.projectID));
      await writeUserPending(
        tx,
        row.userID,
        pending.filter((e) => e.commandID !== row.commandID),
      );
      await patchDraft(
        tx,
        row.userID,
        row.setupID,
        { state: "created", projectID: row.projectID, failure: null, completedAt: now },
        expression`${accountAccess.setupDraft}->>'commandID' = ${row.commandID}`,
      );
      await notifyInvalidation(transaction, [
        ...membershipInvalidationEvents(row.projectID, row.userID),
        { projectId: row.projectID, scope: "lifecycle" },
      ]);
    });
    if (skippedAdmins.length > 0) {
      void sql
        .begin((transaction) =>
          enqueueAccessRevocationIn(transaction, skippedAdmins, row.projectID),
        )
        .catch(reportFailure("Project access reconciliation remains pending"));
    }
    await removeCredential(row);
    await options.onCreated(row.projectID, row.userID);
  }

  async function ensureObservedRepo(
    repository: { owner: string; name: string },
    row: RepositoryIntentRecord,
    authorizeCreate: boolean,
  ) {
    const existing = await options.forge.setupRepository(repository, row.setupID);
    if (existing) return existing;
    if (!authorizeCreate) {
      await setIntentState(row.userID, row.commandID, { state: "uncertain" });
      await patchDraft(db, row.userID, row.setupID, {
        state: "checking",
        failure:
          "Repository creation is still unconfirmed. Kabiro keeps checking without repeating creation or import.",
      });
      return null;
    }
    let token: string | undefined;
    if (row.credentialKey) {
      const stored = await options.secrets.read(row.credentialKey);
      if (!stored || !matchesCredential(stored, row)) throw unavailableError();
      token = stored.token;
    }
    await setIntentState(row.userID, row.commandID, { state: "create-intended" });
    return options.forge.createSetupRepository({
      repository,
      setupID: row.setupID,
      ...(row.kind === "import" ? { sourceURL: row.sourceURL } : {}),
      ...(token ? { importToken: token } : {}),
    });
  }

  async function ensureStarterRepo(
    repository: { owner: string; name: string },
    defaultBranch: string,
    row: RepositoryIntentRecord,
  ) {
    const files = await starterFiles();
    const head = await options.forge.getBranch(repository, defaultBranch || "main");
    if (!head) {
      await setIntentState(row.userID, row.commandID, { state: "repository-ready" });
      await options.forge.createSetupFiles({
        repository,
        branch: "main",
        files,
        setupID: row.setupID,
      });
      return;
    }
    const inventory = await options.forge.listFiles(repository, head.headSha);
    if (inventory.length !== files.length) throw conflictError();
    const loaded = await Promise.all(
      files.map((f) => options.forge.getFile(repository, f.path, head.headSha)),
    );
    if (files.some((f, i) => loaded[i] !== f.content)) throw conflictError();
  }

  async function runRegistration(row: RepositoryIntentRecord, authorizeCreate: boolean) {
    await access.requireSystemManager(row.userID);
    const current = await loadIntent(db, row.commandID);
    if (!current) throw conflictError();
    if (current.state === "committed") {
      await removeCredential(current);
      return;
    }
    const repository = { owner: options.forgeOwner, name: row.slug };
    let observed = await ensureObservedRepo(repository, row, authorizeCreate);
    if (!observed) return;
    if (isStarterProjectKind(row.kind)) {
      await ensureStarterRepo(repository, observed.defaultBranch, row);
      observed = { defaultBranch: "main", empty: false };
    }
    const head = await options.forge.getBranch(repository, observed.defaultBranch);
    if (!head || observed.empty) throw unavailableError();
    await finishRegistration(row, observed.defaultBranch);
  }

  async function executeRegistration(row: RepositoryIntentRecord, authorizeCreate: boolean) {
    if (activeRegistrations.has(row.setupID)) return;
    activeRegistrations.add(row.setupID);
    try {
      await runRegistration(row, authorizeCreate);
    } catch (error) {
      const ambiguous =
        error instanceof ForgeAmbiguousWriteError ||
        (error instanceof CommandError && error.code === "unavailable");
      const msg = ambiguous
        ? "Repository setup is unconfirmed. Kabiro is checking without repeating creation or import."
        : "Repository setup could not finish. Check repository access.";
      await setIntentState(row.userID, row.commandID, {
        state: ambiguous ? "uncertain" : "failed",
        error: msg,
        completed: !ambiguous,
      });
      await patchDraft(
        db,
        row.userID,
        row.setupID,
        { state: ambiguous ? "checking" : "failed", failure: msg },
        expression`${accountAccess.setupDraft}->>'state' <> 'created'`,
      );
      if (!ambiguous)
        await removeCredential(row).catch(
          reportFailure("Setup repository credential cleanup failed"),
        );
    } finally {
      activeRegistrations.delete(row.setupID);
    }
  }

  async function view(userID: string): Promise<ProjectSetupView | null> {
    await access.requireSystemManager(userID);
    return loadDraft(db, userID);
  }

  async function begin(userID: string) {
    await access.requireSystemManager(userID);
    await db
      .update(accountAccess)
      .set({ setupDraft: initialDraft(), updatedAt: expression`now()` })
      .where(
        and(
          eq(accountAccess.userId, userID),
          or(
            isNull(accountAccess.setupDraft),
            expression`(${accountAccess.setupDraft}->>'completedAt') IS NOT NULL`,
          ),
        ),
      );
    return loadDraft(db, userID);
  }

  async function save(userID: string, input: unknown) {
    await access.requireSystemManager(userID);
    const value = projectSetupSave.parse(input);
    const rows = await db
      .update(accountAccess)
      .set({
        setupDraft: expression`${accountAccess.setupDraft} || jsonb_build_object(
          'name', ${value.name}::text, 'slug', ${value.slug}::text,
          'kind', ${value.kind}::text, 'sourceURL', ${value.sourceURL}::text,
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
    if (!rows.length) throw conflictError();
    return loadDraft(db, userID);
  }

  async function startAnother(userID: string, setupID: string) {
    await access.requireSystemManager(userID);
    const rows = await db
      .update(accountAccess)
      .set({ setupDraft: initialDraft(), updatedAt: expression`now()` })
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
    if (!rows.length) throw conflictError();
    return loadDraft(db, userID);
  }

  async function assertNoConflict(
    tx: SetupDb,
    pending: readonly RepositoryIntentRecord[],
    params: { projectID: string; setupID: string; slug: string; key: string | null },
  ) {
    if (hasPendingIntentConflict(pending, params)) throw conflictError();
    const [existing] = await tx
      .select({ id: project.id })
      .from(project)
      .where(
        or(
          eq(project.id, params.projectID),
          eq(project.slug, params.slug),
          expression`${project.setupState}->'repositoryIntent'->>'setupID' = ${params.setupID}`,
          ...(params.key
            ? [
                expression`${project.setupState}->'repositoryIntent'->>'credentialKey' = ${params.key}`,
              ]
            : []),
        ),
      )
      .limit(1);
    if (existing) throw conflictError();
  }

  function validateDraftForCreate(
    draft: ProjectSetupView | null,
    value: z.output<typeof projectSetupCreate>,
  ): "replay" | { draft: ProjectSetupView; sourceURL: string } {
    if (!draft || draft.id !== value.id) throw conflictError();
    if (draft.commandID) {
      if (draft.commandID !== value.commandID) throw conflictError();
      return "replay";
    }
    if (draft.version !== value.version || draft.state !== "draft" || !draft.name || !draft.slug)
      throw conflictError();
    const sourceURL = resolveSourceURL(draft, options.importOrigins);
    if (value.importToken && draft.kind !== "import") throw conflictError();
    if (value.importToken && !options.secrets.configured) throw unavailableError();
    return { draft, sourceURL };
  }

  async function create(userID: string, input: unknown) {
    await access.requireSystemManager(userID);
    const value = projectSetupCreate.parse(input);
    const admitted = await sql.begin(async (transaction) => {
      await lockSetupIntents(transaction);
      const tx = drizzleTransaction(transaction);
      const checked = validateDraftForCreate(await loadDraft(tx, userID, true), value);
      if (checked === "replay") return false;
      const { draft, sourceURL } = checked;
      const projectID = crypto.randomUUID();
      const allPending = await readAllPending(tx);
      const key = value.importToken ? `imports/${value.id}/${value.commandID}` : null;
      await assertNoConflict(tx, allPending, {
        projectID,
        setupID: value.id,
        slug: draft.slug,
        key,
      });
      const userPending = await readUserPending(tx, userID);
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
        fingerprint: "",
        state: key ? "credential-intended" : "create-intended",
        defaultBranch: null,
        error: null,
        credentialRemovedAt: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      record.fingerprint = fingerprintFor(options.signingKey, record, value.importToken ?? "");
      await writeUserPending(tx, userID, [...userPending, record]);
      await patchDraft(tx, userID, value.id, {
        state: "creating",
        commandID: value.commandID,
        failure: null,
      });
      return true;
    });
    const row = await loadIntent(db, value.commandID);
    if (!row || row.userID !== userID) throw conflictError();
    await ensureCredential(row, value.importToken);
    await executeRegistration(row, admitted || row.state === "credential-intended");
    return loadDraft(db, userID);
  }

  async function check(userID: string, setupID: string) {
    const draft = await view(userID);
    if (!draft || draft.id !== setupID) throw conflictError();
    if (draft.commandID) {
      const row = await loadIntent(db, draft.commandID);
      if (row) await executeRegistration(row, false);
    }
    return loadDraft(db, userID);
  }

  async function retry(userID: string, setupID: string) {
    const draft = await view(userID);
    if (!draft || draft.id !== setupID || draft.state !== "failed" || !draft.commandID)
      throw conflictError();
    const row = await loadIntent(db, draft.commandID);
    if (row?.state !== "failed") throw conflictError();
    await executeRegistration(row, true);
    return loadDraft(db, userID);
  }

  async function recover() {
    for (const row of (await readAllPending(db)).filter((e) =>
      RECOVERABLE_STATES.includes(e.state),
    )) {
      const saved = await loadIntent(db, row.commandID);
      if (saved) await executeRegistration(saved, false);
    }
    const needsCleanup = (e: RepositoryIntentRecord | null): e is RepositoryIntentRecord =>
      e !== null &&
      (e.state === "committed" || e.state === "failed") &&
      e.credentialKey !== null &&
      e.credentialRemovedAt === null;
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
    for (const row of [
      ...(await readAllPending(db)).filter(needsCleanup),
      ...committedRows.map((r) => parseIntent(r.setupState)).filter(needsCleanup),
    ])
      await removeCredential(row);
  }

  return { view, begin, startAnother, save, create, check, retry, recover };
}
