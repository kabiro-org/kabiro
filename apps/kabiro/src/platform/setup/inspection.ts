import { readFile } from "node:fs/promises";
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
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { CommandError } from "../../shared/command-error";
import { createAccessController } from "../access/api";
import { proposeRepositorySetup, type SetupProposal } from "./bootstrap-proposal";
import { requiredConfiguration, validateAdoptionFiles } from "./configuration";
import { buildProjectImageInCluster } from "./image-builder";

type Database = ReturnType<typeof createDatabase>;

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function readInspection(raw: unknown): SetupInspectionRecord | undefined {
  if (!isObj(raw)) return undefined;
  const candidate = (raw as SetupStateRecord).inspection;
  return isObj(candidate) ? (candidate as SetupInspectionRecord) : undefined;
}

const toView = (r: SetupInspectionRecord) => {
  const rawState = r.state as string;
  return setupInspectionView.parse({
    id: r.id,
    projectID: r.projectId,
    sourceCommit: r.sourceCommit ?? "",
    state: rawState === "complete" || rawState === "confirmed" ? "complete" : "failed",
    failure: typeof r.failure === "string" ? r.failure : null,
  });
};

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
        setupState: expression`${projectTable.setupState} || jsonb_build_object('inspection', ${JSON.stringify(record)}::text::jsonb)`,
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

  async function start(projectID: string, userID: string, id: string = crypto.randomUUID()) {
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
      failure = `Missing required configuration files: ${missing.join(", ")}. Review the auto-generated setup below and commit it to start your Workspace.`;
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
        failure = `Invalid project configuration (${detail}). Review and apply the suggested fix below.`;
      }
    }

    const now = new Date().toISOString();
    const record: SetupInspectionRecord = {
      id,
      projectId: projectID,
      sourceCommit: branch.headSha,
      state: failure ? "failed" : "complete",
      failure,
      createdBy: userID,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    };
    await saveInspection(projectID, record);
    if (!failure) await input.ready(projectID, userID);
    return toView(record);
  }

  async function loadProjectRepo(projectID: string, userID: string) {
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
    return { row, repository, branch };
  }

  const INSPECT_PATHS = [
    "package.json",
    "docker-compose.yml",
    "docker-compose.yaml",
    "compose.yaml",
    "compose.yml",
    ".env.example",
    ".kabiro/system.json",
    ".kabiro/actor-template.json",
    ".forgejo/workflows/kabiro-verification.yml",
  ] as const;

  async function resolveWorkerArchitecture(): Promise<"arm64" | "amd64"> {
    const configPath = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
    if (configPath) {
      const raw = await readFile(configPath, "utf8").catch(() => null);
      if (raw) {
        try {
          const { runtime } = JSON.parse(raw) as {
            runtime?: Parameters<typeof nativeRuntimeArchitecture>[0];
          };
          const arch = runtime ? nativeRuntimeArchitecture(runtime) : undefined;
          if (arch === "arm64" || arch === "amd64") return arch;
        } catch {
          /* fall back to host arch */
        }
      }
    }
    return process.arch === "arm64" ? "arm64" : "amd64";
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

  async function propose(projectID: string, userID: string): Promise<SetupProposal> {
    const { repository, branch } = await loadProjectRepo(projectID, userID);
    return proposeFromRepo(repository, branch.headSha);
  }

  async function commitProposal(
    projectID: string,
    userID: string,
    options: {
      mode: "main" | "pr";
      files?: readonly { path: string; content: string }[] | undefined;
    },
  ): Promise<{ mode: "main" | "pr"; inspection?: ReturnType<typeof toView>; prUrl?: string }> {
    const { row, repository, branch } = await loadProjectRepo(projectID, userID);
    const proposal = await proposeFromRepo(repository, branch.headSha);
    const candidateFiles =
      options.files && options.files.length > 0
        ? options.files
        : proposal.files.filter((f) => f.action === "create");
    if (candidateFiles.length === 0) {
      return { mode: options.mode, inspection: await start(projectID, userID) };
    }
    const mergedForValidation = new Map(proposal.files.map((f) => [f.path, f.content]));
    for (const f of candidateFiles) mergedForValidation.set(f.path, f.content);
    const checked = validateAdoptionFiles(
      [...mergedForValidation.entries()].map(([path, content]) => ({ path, content })),
    );
    if (!checked.valid) {
      throw new CommandError(
        "invalid",
        `Setup configuration is invalid: ${checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
      );
    }
    if (options.mode === "pr") {
      const setupBranch = `kabiro/setup-${branch.headSha.slice(0, 8)}`;
      await input.forge.ensureBranch(repository, setupBranch, branch.headSha);
      const commit = await input.forge.upsertFiles({
        repository,
        branch: setupBranch,
        message: "Configure Kabiro workspace, system contract, and verification workflow",
        files: candidateFiles.map((f) => ({ path: f.path, content: f.content })),
      });
      const pr = await input.forge.ensurePullRequest({
        repository,
        baseBranch: row.branch,
        headBranch: setupBranch,
        expectedHeadSha: commit.commitSha,
        title: "Configure Kabiro project setup",
        body: [
          `Auto-generated Kabiro setup for **${proposal.stackLabel}**.`,
          "",
          "Files:",
          ...candidateFiles.map((f) => `- \`${f.path}\``),
        ].join("\n"),
      });
      return { mode: "pr", prUrl: pr.url };
    }
    await input.forge.upsertFiles({
      repository,
      branch: row.branch,
      message: "Configure Kabiro workspace, system contract, and verification workflow",
      files: candidateFiles.map((f) => ({ path: f.path, content: f.content })),
    });
    const inspection = await start(projectID, userID);
    return { mode: "main", inspection };
  }

  async function buildCustomImage(projectID: string, userID: string, imageName: string) {
    const { row, repository, branch } = await loadProjectRepo(projectID, userID);
    const namespace = process.env["KABIRO_NAMESPACE"];
    const release = process.env["KABIRO_HELM_RELEASE"];
    const forgeToken = process.env["KABIRO_FORGEJO_TOKEN"];
    if (!namespace || !release || !forgeToken || !input.forgePublicURL) {
      throw new CommandError(
        "unavailable",
        "On-demand image building is only available inside a Kubernetes Kabiro installation.",
      );
    }
    const arch = await resolveWorkerArchitecture();
    const built = await buildProjectImageInCluster({
      namespace,
      release,
      forgeOwner: repository.owner,
      repoName: repository.name,
      commitSha: branch.headSha,
      imageName,
      forgeApiURL: input.forgeURL,
      forgePublicURL: input.forgePublicURL,
      forgeToken,
      architecture: arch,
      registryCASecret: process.env["KABIRO_REGISTRY_CA_SECRET"],
    });
    // Re-read the latest branch head after the build finishes so concurrent
    // commits to .kabiro/actor-template.json are never clobbered.
    const latestBranch = await input.forge.getBranch(repository, row.branch).catch(() => branch);
    const headSha = latestBranch?.headSha ?? branch.headSha;
    const existingTemplate = await input.forge
      .getFile(repository, ".kabiro/actor-template.json", headSha)
      .catch(() => null);
    if (existingTemplate) {
      try {
        const parsed = JSON.parse(existingTemplate) as {
          containers?: Array<{ name?: string; image?: string }>;
        };
        const container = parsed.containers?.find((c) => c.name === imageName);
        if (container) {
          container.image = built.imageRef;
          await input.forge.upsertFiles({
            repository,
            branch: row.branch,
            message: `Pin built ${imageName} image (${built.digest.slice(0, 19)})`,
            files: [
              {
                path: ".kabiro/actor-template.json",
                content: `${JSON.stringify(parsed, null, 2)}\n`,
              },
            ],
          });
        }
      } catch {
        /* leave malformed actor-template untouched */
      }
    }
    await start(projectID, userID);
    return built;
  }

  return {
    start,
    view,
    propose,
    commitProposal,
    buildCustomImage,
  };
}
