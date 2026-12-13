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

const credentialFingerprint = (signingKey: string, draft: ProjectSetupView, token: string) =>
  createHmac("sha256", signingKey)
    .update(
      JSON.stringify({
        setupID: draft.id,
        name: draft.name,
        slug: draft.slug,
        kind: draft.kind,
        sourceURL: draft.sourceURL,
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

function parseDraftView(record: ProjectSetupDraftRecord | null | undefined) {
  if (!record) return null;
  if (record.completedAt !== null && record.state !== "created") return null;
  const { createdAt: _c, updatedAt: _u, completedAt: _d, ...view } = record;
  return projectSetupView.parse(view);
}

async function loadDraft(db: SetupDb, userID: string, lock = false) {
  const base = db
    .select({ setupDraft: accountAccess.setupDraft })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userID))
    .limit(1);
  const [row] = lock ? await base.for("update") : await base;
  return parseDraftView(row?.setupDraft);
}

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
  const activeRegistrations = new Set<string>();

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
    const loaded = await Promise.all(
      files.map((f) => options.forge.getFile(repository, f.path, head.headSha)),
    );
    if (files.some((f, i) => loaded[i] !== f.content)) throw conflictError();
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
        return;
      }
      const repositoryUrl = new URL(
        `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(draft.slug)}`,
        `${options.forgeOrigin}/`,
      ).toString();
      await options.createProjectIn(transaction, {
        id: projectID,
        slug: draft.slug,
        name: draft.name,
        repositoryUrl,
        defaultBranch: branch,
        actorTemplatePath: ".kabiro/actor-template.json",
        createdBy: userID,
      });
      await tx.insert(projectMembership).values({
        projectId: projectID,
        userId: userID,
        role: "developer",
        manageProject: true,
        updatedBy: userID,
      });
      skippedAdmins = await enqueueProjectAccessIn(transaction, projectID, userID);
      const repositoryIntent = {
        kind: draft.kind,
        state: "committed" as const,
        userID,
        setupID: draft.id,
      };
      await tx
        .update(project)
        .set({
          setupState: expression`${project.setupState} || jsonb_build_object('repositoryIntent', ${JSON.stringify(repositoryIntent)}::jsonb)`,
        })
        .where(eq(project.id, projectID));
      await patchDraft(
        tx,
        userID,
        draft.id,
        { state: "created", projectID, failure: null, completedAt: now },
        expression`${accountAccess.setupDraft}->>'commandID' = ${draft.commandID}`,
      );
      await notifyInvalidation(transaction, [
        ...membershipInvalidationEvents(projectID, userID),
        { projectId: projectID, scope: "lifecycle" },
      ]);
    });
    if (alreadyCommitted) return;
    if (skippedAdmins.length > 0) {
      void sql
        .begin((transaction) => enqueueAccessRevocationIn(transaction, skippedAdmins, projectID))
        .catch(reportFailure("Project access reconciliation remains pending"));
    }
    await options.onCreated(projectID, userID);
  }

  async function ensureRepository(
    userID: string,
    draft: ProjectSetupView,
    params: { authorizeCreate: boolean; importToken?: string | undefined },
  ) {
    const repository = { owner: options.forgeOwner, name: draft.slug };
    let observed = await options.forge.setupRepository(repository, draft.id);
    if (!observed) {
      if (!params.authorizeCreate) {
        await patchDraft(db, userID, draft.id, {
          state: "checking",
          failure:
            "Repository creation is still unconfirmed. Kabiro keeps checking without repeating creation or import.",
        });
        return null;
      }
      observed = await options.forge.createSetupRepository({
        repository,
        setupID: draft.id,
        ...(draft.kind === "import" ? { sourceURL: draft.sourceURL } : {}),
        ...(params.importToken ? { importToken: params.importToken } : {}),
      });
    }
    if (isStarterProjectKind(draft.kind)) {
      await ensureStarterRepo(repository, observed.defaultBranch, draft.id);
      observed = { defaultBranch: "main", empty: false };
    }
    const head = await options.forge.getBranch(repository, observed.defaultBranch);
    if (!head || observed.empty) throw unavailableError();
    return observed.defaultBranch;
  }

  async function createProject(
    userID: string,
    draft: ProjectSetupView,
    params: { authorizeCreate: boolean; importToken?: string | undefined },
  ) {
    if (!draft.projectID || !draft.commandID || activeRegistrations.has(draft.id)) return;
    activeRegistrations.add(draft.id);
    const credentialKey = params.importToken ? `imports/${draft.id}/${draft.commandID}` : null;
    try {
      await access.requireSystemManager(userID);
      if (credentialKey && params.importToken) {
        await options.secrets.create(credentialKey, {
          commandID: draft.commandID,
          fingerprint: credentialFingerprint(options.signingKey, draft, params.importToken),
          token: params.importToken,
        });
      }
      const branch = await ensureRepository(userID, draft, params);
      if (branch) await commitProject(userID, draft, branch);
    } catch (error) {
      const ambiguous =
        error instanceof ForgeAmbiguousWriteError ||
        (error instanceof CommandError && error.code === "unavailable");
      const msg = ambiguous
        ? "Repository setup is unconfirmed. Kabiro is checking without repeating creation or import."
        : "Repository setup could not finish. Check repository access.";
      await patchDraft(
        db,
        userID,
        draft.id,
        { state: ambiguous ? "checking" : "failed", failure: msg },
        expression`${accountAccess.setupDraft}->>'state' <> 'created'`,
      );
    } finally {
      if (credentialKey) {
        await options.secrets
          .remove(credentialKey)
          .catch(reportFailure("Setup repository credential cleanup failed"));
      }
      activeRegistrations.delete(draft.id);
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

  function validateDraftForCreate(
    draft: ProjectSetupView | null,
    value: z.output<typeof projectSetupCreate>,
  ) {
    if (!draft || draft.id !== value.id) throw conflictError();
    if (draft.commandID) {
      if (draft.commandID !== value.commandID) throw conflictError();
      return { replay: true as const, draft };
    }
    if (draft.version !== value.version || draft.state !== "draft" || !draft.name || !draft.slug)
      throw conflictError();
    const sourceURL = resolveSourceURL(draft, options.importOrigins);
    if (value.importToken && draft.kind !== "import") throw conflictError();
    if (value.importToken && !options.secrets.configured) throw unavailableError();
    return { replay: false as const, draft, sourceURL };
  }

  async function create(userID: string, input: unknown) {
    await access.requireSystemManager(userID);
    const value = projectSetupCreate.parse(input);
    const admitted = await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const checked = validateDraftForCreate(await loadDraft(tx, userID, true), value);
      if (checked.replay) return checked;
      const { draft, sourceURL } = checked;
      const [existing] = await tx
        .select({ id: project.id })
        .from(project)
        .where(
          or(
            eq(project.slug, draft.slug),
            expression`${project.setupState}->'repositoryIntent'->>'setupID' = ${draft.id}`,
          ),
        )
        .limit(1);
      if (existing) throw conflictError();
      const projectID = crypto.randomUUID();
      await patchDraft(tx, userID, value.id, {
        state: "creating",
        commandID: value.commandID,
        projectID,
        sourceURL,
        failure: null,
      });
      return {
        replay: false as const,
        draft: {
          ...draft,
          state: "creating" as const,
          commandID: value.commandID,
          projectID,
          sourceURL,
          failure: null,
        },
      };
    });
    if (admitted.replay && admitted.draft.state === "created") return admitted.draft;
    await createProject(userID, admitted.draft, {
      authorizeCreate: !admitted.replay,
      importToken: admitted.replay ? undefined : value.importToken,
    });
    return loadDraft(db, userID);
  }

  async function check(userID: string, setupID: string) {
    const draft = await view(userID);
    if (!draft || draft.id !== setupID) throw conflictError();
    if (
      draft.commandID &&
      draft.projectID &&
      (draft.state === "creating" || draft.state === "checking")
    ) {
      await createProject(userID, draft, { authorizeCreate: false });
    }
    return loadDraft(db, userID);
  }

  async function retry(userID: string, setupID: string) {
    const draft = await view(userID);
    if (
      !draft ||
      draft.id !== setupID ||
      draft.state !== "failed" ||
      !draft.commandID ||
      !draft.projectID
    )
      throw conflictError();
    await createProject(userID, draft, { authorizeCreate: true });
    return loadDraft(db, userID);
  }

  async function recover() {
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
      const draft = parseDraftView(row.setupDraft);
      if (draft?.commandID && draft.projectID) {
        await createProject(row.userId, draft, { authorizeCreate: false });
      }
    }
  }

  return { view, begin, startAnother, save, create, check, retry, recover };
}
