import { createHash } from "node:crypto";
import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  project as projectTable,
  type SetupInspectionRecord,
  type SetupStateRecord,
} from "#db/schema";
import type { SetupInspectionView } from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import { projectAuthorityIn } from "../access/api";
import { proposeRepositorySetup, type SetupProposal } from "./bootstrap-proposal";
import { requiredConfiguration, validateAdoptionFiles } from "./configuration";

const INSPECT_PATHS = [
  "package.json",
  "mise.toml",
  ".nvmrc",
  ".node-version",
  ".env.example",
  ...requiredConfiguration,
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

const toView = (projectID: string, r: SetupInspectionRecord): SetupInspectionView => ({
  id: projectID,
  projectID,
  sourceCommit: r.sourceCommit ?? "",
  state: r.state === "complete" ? "complete" : "failed",
  failure: typeof r.failure === "string" ? r.failure : null,
});

export function createSetupInspection(input: {
  database: ReturnType<typeof createDatabase>;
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
  reconcileMainProtection?:
    | ((pid: string, repo: string, branch: string, protectWorkflow?: boolean) => Promise<void>)
    | undefined;
}) {
  const { db } = input.database;

  async function loadProjectRepo(projectID: string, userID: string) {
    await projectAuthorityIn(db, userID, projectID, true);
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
    return { row, repository, branch };
  }

  async function view(projectID: string, userID: string) {
    await projectAuthorityIn(db, userID, projectID);
    const [row] = await db
      .select({ setupState: projectTable.setupState })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    const raw = isRecord(row?.setupState) ? (row.setupState as SetupStateRecord).inspection : null;
    return isRecord(raw) ? toView(projectID, raw as SetupInspectionRecord) : null;
  }

  async function start(projectID: string, userID: string, _id?: string) {
    const { repository, branch } = await loadProjectRepo(projectID, userID);
    const paths = new Set(
      (await input.forge.listFiles(repository, branch.headSha)).map((f) => f.path),
    );
    const missing = requiredConfiguration.filter((p) => !paths.has(p));

    let failure: string | null = null;
    if (missing.length > 0) {
      failure = `Missing required configuration files: ${missing.join(", ")}. Review the auto-generated setup below and commit it to start your Workspace, or ask Kabiro's Orchestrator to customize it.`;
    } else {
      const contents = await Promise.all(
        requiredConfiguration.map(async (path) => ({
          path,
          content: await input.forge.getFile(repository, path, branch.headSha),
        })),
      );
      const checked = validateAdoptionFiles(contents);
      if (!checked.valid)
        failure = `Invalid project configuration (${checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}). Review and apply the suggested fix below.`;
    }

    const record: SetupInspectionRecord = {
      sourceCommit: branch.headSha,
      state: failure ? "failed" : "complete",
      failure,
    };
    await db
      .update(projectTable)
      .set({
        setupState: expression`${projectTable.setupState} || jsonb_build_object('inspection', ${JSON.stringify(record)}::text::jsonb)`,
      })
      .where(eq(projectTable.id, projectID));
    await notifyInvalidation(db, [
      { projectId: projectID, scope: "lifecycle" },
      ...(record.state === "complete" ? [{ projectId: projectID, scope: "system" as const }] : []),
    ]);
    if (!failure) await input.ready(projectID, userID);
    return toView(projectID, record);
  }

  async function proposeFromRepo(
    repository: ForgeRepository,
    headSha: string,
  ): Promise<SetupProposal> {
    const files = await input.forge.listFiles(repository, headSha);
    const pathSet = new Set(files.map((f) => f.path));
    const fetched = await Promise.all(
      INSPECT_PATHS.filter((p) => pathSet.has(p)).map(async (p) => [
        p,
        await input.forge.getFile(repository, p, headSha).catch(() => undefined),
      ]),
    );
    return proposeRepositorySetup({
      filePaths: files.map((f) => f.path),
      existingFiles: Object.fromEntries(fetched) as Record<string, string | undefined>,
    });
  }

  async function propose(projectID: string, userID: string) {
    const { repository, branch } = await loadProjectRepo(projectID, userID);
    return proposeFromRepo(repository, branch.headSha);
  }

  async function resolveCommitFiles(
    repository: ForgeRepository,
    headSha: string,
    provided: readonly { path: string; content: string }[],
  ) {
    const providedPaths = new Set(provided.map((f) => f.path));
    if (requiredConfiguration.every((p) => providedPaths.has(p)))
      return { candidateFiles: provided, validationFiles: [...provided], stackLabel: "Project" };
    const proposal = await proposeFromRepo(repository, headSha);
    const candidateFiles =
      provided.length > 0 ? provided : proposal.files.filter((f) => f.action === "create");
    const merged = new Map(proposal.files.map((f) => [f.path, f.content]));
    for (const f of candidateFiles) merged.set(f.path, f.content);
    return {
      candidateFiles,
      validationFiles: [...merged.entries()].map(([path, content]) => ({ path, content })),
      stackLabel: proposal.stackLabel,
    };
  }

  async function commitProposal(
    projectID: string,
    userID: string,
    options: {
      mode: "main" | "pr";
      files?: readonly { path: string; content: string }[] | undefined;
    },
  ): Promise<{ mode: "main" | "pr"; inspection?: SetupInspectionView; prUrl?: string }> {
    const { row, repository, branch } = await loadProjectRepo(projectID, userID);
    const { candidateFiles, validationFiles, stackLabel } = await resolveCommitFiles(
      repository,
      branch.headSha,
      options.files ?? [],
    );
    if (!candidateFiles.length)
      return { mode: options.mode, inspection: await start(projectID, userID) };
    const checked = validateAdoptionFiles(validationFiles);
    if (!checked.valid)
      throw new CommandError(
        "invalid",
        `Setup configuration is invalid: ${checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
      );

    const digest = createHash("sha256")
      .update(JSON.stringify([...candidateFiles].sort((a, b) => a.path.localeCompare(b.path))))
      .digest("hex")
      .slice(0, 8);
    const setupBranch = `kabiro/setup-${branch.headSha.slice(0, 8)}-${digest}`;
    const existingBranch = await input.forge.getBranch(repository, setupBranch).catch(() => null);
    let commitSha: string;
    if (existingBranch && existingBranch.headSha !== branch.headSha) {
      commitSha = existingBranch.headSha;
    } else {
      if (!existingBranch) await input.forge.ensureBranch(repository, setupBranch, branch.headSha);
      commitSha = (
        await input.forge.upsertFiles({
          repository,
          branch: setupBranch,
          message: "Configure Kabiro workspace, system contract, and verification workflow",
          files: candidateFiles.map(({ path, content }) => ({ path, content })),
        })
      ).commitSha;
    }
    const pr = await input.forge.ensurePullRequest({
      repository,
      baseBranch: row.branch,
      headBranch: setupBranch,
      expectedHeadSha: commitSha,
      title: "Configure Kabiro project setup",
      body: `Auto-generated Kabiro setup for **${stackLabel}**.\n\nFiles:\n${candidateFiles.map((f) => `- \`${f.path}\``).join("\n")}`,
    });
    if (options.mode === "pr") return { mode: "pr", prUrl: pr.url };

    await input.reconcileMainProtection?.(projectID, repository.name, row.branch, false);
    let merged = false;
    try {
      await input.forge.mergeFastForward(repository, pr.number, commitSha, row.branch);
      merged = true;
      await input.reconcileMainProtection?.(projectID, repository.name, row.branch, true);
      return { mode: "main", inspection: await start(projectID, userID) };
    } finally {
      if (!merged)
        await input
          .reconcileMainProtection?.(projectID, repository.name, row.branch)
          .catch(() => {});
    }
  }

  return { start, view, propose, commitProposal };
}
