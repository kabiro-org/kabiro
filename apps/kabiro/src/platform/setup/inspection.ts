import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  project as projectTable,
  type SetupInspectionRecord,
  type SetupStateRecord,
} from "#db/schema";
import { setupInspectionView } from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import { createAccessController } from "../access/api";
import { requiredConfiguration, validateAdoptionFiles } from "./configuration";

type Database = ReturnType<typeof createDatabase>;

export type { SetupInspectionRecord };

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function readInspection(raw: unknown): SetupInspectionRecord | undefined {
  if (!isObj(raw)) return undefined;
  const candidate = (raw as SetupStateRecord).inspection;
  return isObj(candidate) ? (candidate as SetupInspectionRecord) : undefined;
}

const toView = (r: SetupInspectionRecord) =>
  setupInspectionView.parse({
    id: r.id,
    projectID: r.projectId,
    sourceCommit: r.sourceCommit ?? "",
    state: r.state,
    output: null,
    failure: typeof r.failure === "string" ? r.failure : null,
  });

/**
 * Deterministic repository configuration checker.
 * Validates existing `.kabiro/*` and `.forgejo/workflows/kabiro-verification.yml` files
 * without running a standalone AI inspection agent; missing or invalid configuration
 * is handed off to Kabiro's Orchestrator.
 */
export function createSetupInspection(input: {
  database: Database;
  forge: ReturnType<typeof createForgejoClient>;
  forgeURL: string;
  forgePublicURL?: string;
  forgeOwner: string;
  resolveForgeSource: (
    value: string,
    apiURL: string,
    allowedOwner: string,
    publicURL?: string,
  ) => ForgeRepository;
  ready(projectID: string, userID: string): Promise<void>;
  access?: ReturnType<typeof createAccessController>;
}) {
  const { db } = input.database;
  const access = input.access ?? createAccessController(input.database);

  async function saveInspection(projectID: string, record: SetupInspectionRecord) {
    await db
      .update(projectTable)
      .set({
        setupState: expression`${projectTable.setupState} || jsonb_build_object('inspection', ${JSON.stringify(record)}::jsonb)`,
      })
      .where(eq(projectTable.id, projectID));
    await notifyInvalidation(db, { projectId: projectID, scope: "lifecycle" });
  }

  async function view(projectID: string, userID: string) {
    await access.requireProject(userID, projectID);
    const [row] = await db
      .select({ setupState: projectTable.setupState })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    const record = readInspection(row?.setupState);
    return record ? toView(record) : null;
  }

  async function start(
    projectID: string,
    userID: string,
    id: string,
    _continuation?: { parentID?: string; answers?: Record<string, string> },
  ) {
    await access.requireProject(userID, projectID, true);
    const [row] = await db
      .select({ url: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");

    const repository = input.resolveForgeSource(
      row.url,
      input.forgeURL,
      input.forgeOwner,
      input.forgePublicURL,
    );
    const branch = await input.forge.getBranch(repository, row.branch);
    if (!branch) throw new CommandError("conflict", "Project default branch is not available");

    const files = await input.forge.listFiles(repository, branch.headSha);
    const paths = new Set(files.map((f) => f.path));
    const missing = requiredConfiguration.filter((p) => !paths.has(p));

    let failure: string | null = null;
    if (missing.length > 0) {
      failure = `Missing required configuration files: ${missing.join(", ")}. Open Kabiro's Orchestrator to author them.`;
    } else {
      const contents = await Promise.all(
        requiredConfiguration.map(async (path) => ({
          path,
          content: await input.forge.getFile(repository, path, branch.headSha),
        })),
      );
      const checked = validateAdoptionFiles(contents);
      if (!checked.valid) {
        const detail = checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
        failure = `Invalid project configuration (${detail}). Open Kabiro's Orchestrator to fix it.`;
      }
    }

    const now = new Date().toISOString();
    const record: SetupInspectionRecord = {
      id,
      projectId: projectID,
      sourceCommit: branch.headSha,
      state: failure ? "failed" : "complete",
      output: null,
      failure,
      modelId: null,
      connectionId: null,
      connectionVersion: null,
      parentId: null,
      answers: {},
      context: [],
      previousProposal: null,
      configurationFeedback: null,
      createdBy: userID,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };
    await saveInspection(projectID, record);
    if (!failure) await input.ready(projectID, userID);
    return toView(record);
  }

  return {
    start,
    view,
    settle: async () => {},
  };
}
