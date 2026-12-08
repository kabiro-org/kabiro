import { createHmac } from "node:crypto";
import { and, desc, eq, sql as expression, inArray, isNull, ne, or } from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import { operation, projectSetupDraft } from "#db/schema";
import { type ProjectSetupView, projectSetupView } from "#domain/project/setup";
import { CommandError } from "../../shared/command-error";

export type Database = ReturnType<typeof createDatabase>;
export type SetupDb = Database["db"] | ReturnType<typeof drizzleTransaction>;

export const REPOSITORY_INTENT_KIND = "projects.repository_intent";

export type SetupDraftState = "draft" | "creating" | "checking" | "failed" | "created";

export type RepositoryIntentState =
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

export type RepositoryIntentResult = {
  defaultBranch?: string | null;
  credentialRemovedAt?: string | null;
};

export type RepositoryIntentSnapshot = {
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

export type RepositoryIntentMutation = {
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

export const repositoryIntentKey = (projectID: string) => `${REPOSITORY_INTENT_KIND}:${projectID}`;

export const initialDraftPayload = {
  version: 1,
  name: "",
  slug: "",
  kind: "starter",
  sourceURL: "",
  commandID: null,
};

export const setupConflictError = () =>
  new CommandError("conflict", "Project setup changed. Reload before continuing.");

export const setupUnavailableError = () =>
  new CommandError(
    "unavailable",
    "Repository setup is still being checked. Your setup is retained.",
  );

export function computeRepositoryFingerprint(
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

export async function loadSetupDraft(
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

export async function loadRepositoryIntent(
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

export async function updateRepositoryIntentState(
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

export async function updateActiveDraftState(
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

export async function listRecoverableIntents(db: SetupDb): Promise<{ commandID: string }[]> {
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

export async function listPendingCredentialCleanupIntents(
  db: SetupDb,
): Promise<{ commandID: string }[]> {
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
