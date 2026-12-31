import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, projectCreatedInvalidationEvents } from "#db/invalidation";
import { project, projectMembership } from "#db/schema";
import { desktopBackgroundKeys } from "#domain/interface";
import {
  type GitImportHostsView,
  gitImportHostsSave,
  isStarterProjectKind,
  type ProjectImportProbeResult,
  type ProjectReadinessView,
  type ProjectSetupView,
  type ProjectWorkImageBuildView,
  parseGitRepositoryURL,
  projectImportProbeInput,
  projectImportURL,
  projectSetupCreate,
} from "#domain/project";
import { SYSTEM_CONTRACT_PATH } from "#domain/system-contract";
import {
  type createForgejoClient,
  ForgeConflictError,
  VERIFICATION_WORKFLOW_PATH,
} from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import type { createEnvironmentController } from "../../coding/environments/controller";
import type { EnvironmentSecrets } from "../../coding/environments/openbao";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { createTaskSupervisor } from "../../shared/supervisor";
import {
  commitProjectRegistrationIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
  requireActiveAccountIn,
  requireSystemManagerIn,
} from "../access/authority";
import { workspaceAuthorityIn } from "../access/workspace";
import { logFailure, reportFailure } from "../server/failure-log";
import { scanRepositoryAdoption, validateAdoptionFiles } from "./configuration";
import {
  buildProjectReadinessView,
  ensureFactorySetupTicket,
  gitImportAuthUsername,
  type InspectedReadiness,
  inspectRepositoryReadiness,
  loadGitImportHosts,
  probeSmartHttpRepository,
  saveCustomGitImportHosts,
  saveStoredSetupTicket,
  seedSandboxStarterTickets,
  type StarterTicketLocale,
} from "./readiness";
import {
  loadExistingPersonalSandbox,
  loadPersonalSandboxPolicy,
  personalSandboxSlug,
  savePersonalSandboxPolicy,
} from "./sandbox";
import { starterFiles } from "./starter";
import {
  buildWorkImageDestination,
  createContextTarGz,
  extractDockerfileCopyPaths,
  kanikoBuildEgressHosts,
  MAX_WORKSPACE_CONTEXT_BYTES,
  pinWorkImageDigestInSystemContract,
  readForgejoOciDigest,
  sanitizeContextPath,
  WORK_IMAGE_DOCKERFILE_PATH,
  type WorkImageDestination,
} from "./work-image";

function formatSetupFailure(error: unknown, kind: "starter" | "import"): string {
  if (error instanceof CommandError) return error.message;
  if (error instanceof ForgeConflictError)
    return "A repository with that name already exists in Forge.";
  const msg = error instanceof Error ? error.message : "";
  const status = error instanceof Error ? (error as { status?: unknown }).status : null;
  if (status === 401 || status === 403)
    return "Repository authentication failed. Check your access token and repository permissions.";
  if (status === 404)
    return "The source repository could not be found. Check the Git URL and access token.";
  if (status === 422)
    return /authentication failed|could not read username/i.test(msg)
      ? "Repository authentication failed. Enter an access token for private repositories."
      : kind === "import"
        ? "The repository could not be imported. Check the Git URL, access token, and repository name."
        : "The repository could not be created. Check the repository name and try again.";
  if (/KABIRO_STARTER_IMAGES|Starter images|Starter creation requires/.test(msg))
    return "Starter project images are not configured for this installation. Contact an administrator.";
  return kind === "import"
    ? "Repository import could not finish. Check the Git URL and access token."
    : "Repository setup could not finish. Check repository access and try again.";
}

export type WorkImageBuildExecutionResult = {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly digest?: string | undefined;
  readonly logTail: string;
};

export type WorkImageBuildExecutionContext = {
  db: DbExecutor;
  buildID: string;
  projectID: string;
  kanikoImage: string;
  commitSha: string;
  dockerfilePath: string;
  archiveURL: string;
  destination: WorkImageDestination;
  egressHosts: readonly string[];
  registryCredentials: { username: string; password: string };
  callbackSecret?: string | undefined;
  contextTarGz?: Uint8Array | undefined;
  isDigestPublished?: (() => Promise<boolean>) | undefined;
};

export function createProjectSetupController(options: {
  database: ReturnType<typeof createDatabase>;
  forge: ReturnType<typeof createForgejoClient>;
  forgeOwner: string;
  forgeOrigin: string;
  forgePublicURL?: string | undefined;
  forgeActorURL?: string | undefined;
  runtimeSecret?: string | undefined;
  readWorkspaceFile?: (
    workspaceID: string,
    path: string,
    maxBytes: number,
  ) => Promise<Uint8Array | null>;
  importOrigins: readonly string[];
  environments?: ReturnType<typeof createEnvironmentController>;
  environmentSecrets?: EnvironmentSecrets;
  destroyProjectWorkspaces?: (
    projectID: string,
    afterDestroy?: () => Promise<void>,
  ) => Promise<void>;
  publication?: ReturnType<typeof createForgejoReleases>;
  kanikoImage?: string | undefined;
  executeWorkImageBuild?: (
    ctx: WorkImageBuildExecutionContext,
    signal?: AbortSignal,
  ) => Promise<WorkImageBuildExecutionResult | undefined>;
  probeFetch?: typeof fetch;
  signingKey?: string;
  ensureHook?: (projectID: string) => Promise<void>;
  ensurePreview?: (projectID: string, userID: string) => Promise<unknown>;
  startSetupTicket?: (userID: string, ticketID: string) => Promise<unknown>;
  onCreated?: (projectID: string, userID: string) => Promise<void>;
}) {
  const { db } = options.database;
  const setupQueue = createKeyedQueue();
  const sandboxQueue = createKeyedQueue();
  const workImageQueue = createKeyedQueue();
  const buildingWorkImages = new Set<string>();
  const { spawn, isClosed, close } = createTaskSupervisor();
  const workImageBuildAvailable = () =>
    Boolean(
      options.kanikoImage &&
        options.forgePublicURL?.startsWith("https://") &&
        options.publication?.configuredAccess &&
        options.executeWorkImageBuild,
    );

  async function seedStarterEnv(
    projectID: string,
    userID: string,
    environment: "development" | "main-preview",
  ) {
    if (!options.environments || !options.signingKey) return;
    const current = await options.environments.get(projectID, userID, environment);
    if (current.version > 0) return;
    const derive = (f: string) =>
      createHmac("sha256", options.signingKey as string)
        .update(`starter:${projectID}:${environment}:${f}`)
        .digest("hex");
    const pw = derive("postgres");
    await options.environments.seedInitial(
      projectID,
      userID,
      environment,
      (
        [
          ["POSTGRES_PASSWORD", pw],
          ["DATABASE_URL", `postgresql://app:${pw}@127.0.0.1:5432/app`],
          ["BETTER_AUTH_SECRET", derive("auth")],
        ] as const
      ).map(([name, value]) => ({ name, value, runtime: true, verification: true })),
    );
  }

  async function bootstrapProject(
    projectID: string,
    userID: string,
    slug: string,
    branch: string,
    starter: boolean,
    sandboxLocale?: StarterTicketLocale,
  ) {
    if (isClosed()) return;
    if (starter) {
      await spawn(() =>
        seedStarterEnv(projectID, userID, "development").catch(
          reportFailure("Development secrets need attention"),
        ),
      );
    }
    if (isClosed()) return;
    const repo = { owner: options.forgeOwner, name: slug };
    const work: Promise<unknown>[] = [
      options.forge
        .protectBranch({
          repository: repo,
          branch,
          protectedFiles: VERIFICATION_WORKFLOW_PATH,
        })
        .catch(reportFailure("Branch protection needs attention")),
      ...(options.ensureHook
        ? [options.ensureHook(projectID).catch(reportFailure("Repository hook needs attention"))]
        : []),
    ];
    if (starter) {
      work.push(
        ...(sandboxLocale
          ? [
              seedSandboxStarterTickets(db, projectID, userID, sandboxLocale).catch(
                reportFailure("Sandbox starter Tickets need attention"),
              ),
            ]
          : []),
        seedStarterEnv(projectID, userID, "main-preview")
          .then(() => options.ensurePreview?.(projectID, userID))
          .catch(reportFailure("Main-Preview startup needs attention")),
      );
    }
    void spawn(() => Promise.allSettled(work));
  }

  async function createRepo(
    repository: { owner: string; name: string },
    input: { setupID: string; kind: "starter" | "import"; sourceURL: string },
    importToken?: string,
  ) {
    const provider =
      input.kind === "import" ? (parseGitRepositoryURL(input.sourceURL)?.provider ?? "git") : "git";
    const importUsername = importToken ? gitImportAuthUsername(provider) : undefined;
    try {
      return await options.forge.createSetupRepository({
        repository,
        setupID: input.setupID,
        ...(input.kind === "import" ? { sourceURL: input.sourceURL } : {}),
        ...(importToken ? { importToken } : {}),
        ...(importUsername ? { importUsername } : {}),
      });
    } catch (cause) {
      if (
        (await options.forge.setupRepository(repository).catch(() => null))?.description ===
        `Kabiro Project setup ${input.setupID}`
      )
        await options.forge.deleteRepository(repository).catch(() => undefined);
      throw cause;
    }
  }

  async function ensureRepository(
    input: { setupID: string; slug: string; kind: "starter" | "import"; sourceURL: string },
    importToken?: string,
  ) {
    const repository = { owner: options.forgeOwner, name: input.slug };
    let observed = await options.forge.setupRepository(repository);
    if (observed && observed.description !== `Kabiro Project setup ${input.setupID}`)
      throw new ForgeConflictError("A repository with that name already exists in Forge.");
    if (input.kind === "import" && observed?.empty) {
      await options.forge.deleteRepository(repository).catch(() => undefined);
      observed = null;
    }
    observed ??= await createRepo(repository, input, importToken);
    if (isStarterProjectKind(input.kind)) {
      if (!(await options.forge.getBranch(repository, observed.defaultBranch || "main")))
        await options.forge.createSetupFiles({
          repository,
          branch: "main",
          files: await starterFiles(),
          setupID: input.setupID,
        });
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

  async function assertSlugAvailable(slug: string) {
    const [taken] = await db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.slug, slug))
      .limit(1);
    if (taken) throw new CommandError("conflict", "A Project with that slug already exists.");
  }

  const readinessCache = new Map<string, { headSha: string; inspected: InspectedReadiness }>();

  async function inspectProjectReadiness(projectID: string): Promise<InspectedReadiness> {
    const [row] = await db
      .select({ url: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1);
    let repository: ReturnType<typeof forgeRepositoryFromURL> | null = null;
    if (row?.url) {
      try {
        repository = forgeRepositoryFromURL(row.url);
      } catch {
        repository = null;
      }
    }
    if (!repository) {
      return {
        report: scanRepositoryAdoption([]),
        configErrors: [
          {
            path: ".kabiro/system.json",
            message: "Project repository is not hosted in Kabiro Forge.",
          },
        ],
        templateVarNames: [],
        hasWorkDockerfile: false,
      };
    }
    const branch = await options.forge.getDefaultBranch(repository);
    const cached = readinessCache.get(projectID);
    if (cached && cached.headSha === branch.headSha) return cached.inspected;
    const paths = (await options.forge.listFiles(repository, branch.headSha)).map((e) => e.path);
    const inspected = await inspectRepositoryReadiness(
      scanRepositoryAdoption(paths),
      paths,
      (path) => options.forge.getOptionalFile(repository, path, branch.headSha),
    );
    if (readinessCache.size >= 200) {
      const oldest = readinessCache.keys().next().value;
      if (oldest) readinessCache.delete(oldest);
    }
    readinessCache.set(projectID, { headSha: branch.headSha, inspected });
    return inspected;
  }

  async function readRepoSnapshot(projectID: string): Promise<{
    paths: string[];
    readOptionalFile?: (path: string) => Promise<string | null>;
  }> {
    const [row] = await db
      .select({ url: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1);
    const repository = row?.url ? forgeRepositoryFromURL(row.url) : null;
    if (!repository) return { paths: [] };
    const branch = await options.forge.getDefaultBranch(repository);
    const paths = (await options.forge.listFiles(repository, branch.headSha)).map((e) => e.path);
    return {
      paths,
      readOptionalFile: (path) => options.forge.getOptionalFile(repository, path, branch.headSha),
    };
  }

  async function resolveImportOrigins(): Promise<string[]> {
    return (await loadGitImportHosts(db, options.importOrigins)).allowed;
  }

  async function runFactorySetup(
    userID: string,
    projectID: string,
    opts: { deferWhenMissingSecrets?: boolean } = {},
  ): Promise<{
    started: boolean;
    ticketID?: string;
    startError?: string;
    readiness: ProjectReadinessView;
  }> {
    return setupQueue.run(projectID, async () => {
      const inspected = await inspectProjectReadiness(projectID);
      const currentReadiness = await buildProjectReadinessView(db, projectID, inspected);
      if (currentReadiness.ready) {
        return { started: false, readiness: currentReadiness };
      }
      const { ticketID, active } = await ensureFactorySetupTicket(
        db,
        projectID,
        userID,
        inspected.report,
        currentReadiness.configErrors,
      );
      const deferredForSecrets =
        Boolean(opts.deferWhenMissingSecrets) && currentReadiness.missingSecretNames.length > 0;
      let started = active;
      let startError: string | undefined;
      if (!active && !deferredForSecrets && options.startSetupTicket) {
        try {
          await options.startSetupTicket(userID, ticketID);
          started = true;
          await saveStoredSetupTicket(db, projectID, userID, { ticketID });
        } catch (cause) {
          startError =
            cause instanceof Error && cause.message
              ? cause.message
              : "Automatic Factory Readiness setup could not start yet.";
          await saveStoredSetupTicket(db, projectID, userID, { ticketID, startError }).catch(
            () => undefined,
          );
          reportFailure("Automatic Factory Readiness run deferred")(cause);
        }
      }
      return {
        started,
        ticketID,
        ...(startError ? { startError } : {}),
        readiness: await buildProjectReadinessView(db, projectID, inspected),
      };
    });
  }

  async function parseImportSource(value: ReturnType<typeof projectSetupCreate.parse>) {
    if (value.importToken && value.kind !== "import")
      throw new CommandError("invalid", "Access tokens are only used when importing a repository.");
    if (value.kind !== "import") return "";
    const allowed = await resolveImportOrigins();
    try {
      return projectImportURL(value.sourceURL, allowed);
    } catch (cause) {
      throw new CommandError(
        "invalid",
        cause instanceof Error && cause.message.startsWith("Use ")
          ? cause.message
          : "Enter a valid HTTPS Git URL.",
      );
    }
  }

  async function prepareWorkImageBuild(
    projectID: string,
    forgePublicURL: string,
    reconcile: boolean,
  ) {
    if (buildingWorkImages.has(projectID)) {
      if (reconcile) return null;
      throw new CommandError("conflict", "A work-image build is already running.");
    }
    const [projRow] = await db
      .select({ url: project.repositoryUrl, executionPolicy: project.executionPolicy })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1);
    const repository = projRow?.url ? forgeRepositoryFromURL(projRow.url) : null;
    if (!repository || !projRow) {
      if (reconcile) return null;
      throw new CommandError("not-found", "Project not found");
    }
    const defaultBranch = await options.forge.getDefaultBranch(repository);
    const dockerfile = await options.forge.getOptionalFile(
      repository,
      WORK_IMAGE_DOCKERFILE_PATH,
      defaultBranch.headSha,
    );
    if (dockerfile === null) {
      if (reconcile) return null;
      throw new CommandError(
        "conflict",
        `Add ${WORK_IMAGE_DOCKERFILE_PATH} before building a custom work image.`,
      );
    }
    const destination = buildWorkImageDestination(forgePublicURL, projectID, defaultBranch.headSha);
    const existingSystemJson = await options.forge.getOptionalFile(
      repository,
      SYSTEM_CONTRACT_PATH,
      defaultBranch.headSha,
    );
    const branch = `kabiro/work-image-${defaultBranch.headSha.slice(0, 7)}`;
    const alreadyPinned = Boolean(
      existingSystemJson?.includes(`${destination.repository}@sha256:`),
    );
    const branchExists = Boolean(await options.forge.getBranch(repository, branch));
    if (reconcile && (alreadyPinned || branchExists)) return null;
    if (!reconcile && branchExists) {
      throw new CommandError("conflict", "This revision already has a work-image build branch.");
    }
    return { projRow, repository, defaultBranch, destination, existingSystemJson, branch };
  }

  function executeProjectWorkImageBuild(
    projectID: string,
    reconcile?: false,
    signal?: AbortSignal,
  ): Promise<ProjectWorkImageBuildView>;
  function executeProjectWorkImageBuild(
    projectID: string,
    reconcile: true,
  ): Promise<ProjectWorkImageBuildView | null>;
  async function executeProjectWorkImageBuild(
    projectID: string,
    reconcile = false,
    signal?: AbortSignal,
  ): Promise<ProjectWorkImageBuildView | null> {
    if (isClosed()) throw new CommandError("unavailable", "Project setup is shutting down");
    if (
      !options.kanikoImage ||
      !options.forgePublicURL?.startsWith("https://") ||
      !options.publication?.configuredAccess ||
      !options.executeWorkImageBuild
    ) {
      throw new CommandError(
        "unavailable",
        "Automated work-image builds require workImageBuilder.kanikoImage and Forgejo registry access.",
      );
    }
    const kanikoImage = options.kanikoImage;
    const forgePublicURL = options.forgePublicURL;
    const actorArchiveOrigin = (options.forgeActorURL || forgePublicURL).replace(/\/+$/, "");
    const publication = options.publication;
    const executeBuild = options.executeWorkImageBuild;

    return spawn(() =>
      workImageQueue.run(projectID, async () => {
        signal?.throwIfAborted();
        if (isClosed()) return null;
        // Idempotency is checked under the build queue, never before waiting for it.
        const prepared = await prepareWorkImageBuild(projectID, actorArchiveOrigin, reconcile);
        if (!prepared) return null;
        const { projRow, repository, defaultBranch, destination, existingSystemJson, branch } =
          prepared;
        const buildID = crypto.randomUUID();
        const username = `wi-${buildID.replaceAll("-", "").slice(0, 20)}`;
        const password = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().slice(0, 8);
        const egressHosts = kanikoBuildEgressHosts(
          projRow.executionPolicy?.policy?.egressHosts ?? [],
        );
        const archiveURL = `${actorArchiveOrigin}/api/v1/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/archive/${encodeURIComponent(defaultBranch.headSha)}.tar.gz`;

        buildingWorkImages.add(projectID);
        await notifyInvalidation(db, [
          { projectId: projectID, scope: "lifecycle", resourceId: projectID, audience: "shared" },
        ]).catch(() => undefined);

        let digest: string;
        let machineAttempted = false;
        let repoGrantAttempted = false;
        try {
          machineAttempted = true;
          await publication.ensureMachine(username, password);
          await publication.packageGrant(destination.owner, username);
          repoGrantAttempted = true;
          await publication.grantRepoRead(repository, username);
          const credentials = { username, password };
          await executeBuild(
            {
              db,
              buildID,
              projectID,
              kanikoImage,
              commitSha: defaultBranch.headSha,
              dockerfilePath: WORK_IMAGE_DOCKERFILE_PATH,
              archiveURL,
              destination,
              egressHosts,
              registryCredentials: credentials,
              callbackSecret: options.runtimeSecret,
              isDigestPublished: () =>
                readForgejoOciDigest(
                  destination,
                  credentials,
                  options.probeFetch,
                  options.forgeOrigin,
                ).then(
                  () => true,
                  () => false,
                ),
            },
            signal,
          );
          digest = await readForgejoOciDigest(
            destination,
            credentials,
            options.probeFetch,
            options.forgeOrigin,
          );
        } finally {
          buildingWorkImages.delete(projectID);
          await notifyInvalidation(db, [
            { projectId: projectID, scope: "lifecycle", resourceId: projectID, audience: "shared" },
          ]).catch(() => undefined);
          if (repoGrantAttempted) {
            await publication
              .revokeRepoRead(repository, username)
              .catch(reportFailure("Work-image repo access cleanup needs attention"));
          }
          if (machineAttempted) {
            await publication
              .revokeMachine(destination.owner, username)
              .catch(reportFailure("Work-image machine credential cleanup needs attention"));
          }
        }

        const updatedSystemJson = pinWorkImageDigestInSystemContract(
          existingSystemJson,
          destination.repository,
          digest,
        );
        const validation = validateAdoptionFiles([
          { path: SYSTEM_CONTRACT_PATH, content: updatedSystemJson },
        ]);
        if (!validation.valid) {
          throw new CommandError(
            "conflict",
            validation.errors[0]?.message ?? "Generated .kabiro/system.json failed validation.",
          );
        }

        await options.forge.ensureBranch(repository, branch, defaultBranch.headSha);
        const { commitSha } = await options.forge.upsertFile({
          repository,
          branch,
          path: SYSTEM_CONTRACT_PATH,
          content: updatedSystemJson,
          message: `Pin work image ${destination.tag} (${digest.slice(0, 19)})`,
        });
        const pr = await options.forge.ensurePullRequest({
          repository,
          baseBranch: defaultBranch.name,
          headBranch: branch,
          expectedHeadSha: commitSha || defaultBranch.headSha,
          title: `Pin work container image (${destination.tag})`,
          body: `Built \`${WORK_IMAGE_DOCKERFILE_PATH}\` inside an isolated Kaniko Substrate Actor and pinned \`${destination.repository}@${digest}\` in \`${SYSTEM_CONTRACT_PATH}\`.`,
        });
        return {
          digest,
          image: `${destination.repository}@${digest}`,
          branch,
          commitSha: commitSha || defaultBranch.headSha,
          pullRequestUrl: pr.url,
        };
      }),
    );
  }

  async function reconcileWorkImage(projectID: string): Promise<void> {
    if (isClosed() || !workImageBuildAvailable()) return;
    await executeProjectWorkImageBuild(projectID, true);
  }

  async function finalizeImportedProject(
    projectID: string,
    userID: string,
    value: ReturnType<typeof projectSetupCreate.parse>,
  ): Promise<{ setupTicketID?: string; setupStarted?: boolean }> {
    if (value.kind !== "import" || !value.autoSetup) return {};
    const setupRun = await runFactorySetup(userID, projectID, {
      deferWhenMissingSecrets: true,
    }).catch((cause) => {
      reportFailure("Automatic Factory Readiness scan needs attention")(cause);
      return undefined;
    });
    if (workImageBuildAvailable()) {
      void reconcileWorkImage(projectID).catch(
        reportFailure("Automatic work-image build needs attention"),
      );
    }
    return {
      ...(setupRun?.ticketID ? { setupTicketID: setupRun.ticketID } : {}),
      ...(setupRun ? { setupStarted: setupRun.started } : {}),
    };
  }

  async function collectWorkspaceWorkImageContext(
    workspaceID: string,
    dockerfilePath: string,
  ): Promise<Uint8Array | undefined> {
    const readFile = options.readWorkspaceFile;
    if (!readFile) return undefined;
    let remainingBytes = MAX_WORKSPACE_CONTEXT_BYTES;
    const dfBytes = await readFile(workspaceID, dockerfilePath, remainingBytes);
    if (!dfBytes) {
      throw new CommandError(
        "conflict",
        `Add ${dockerfilePath} in the workspace before building a work image.`,
      );
    }
    remainingBytes -= dfBytes.byteLength;
    const dfText = new TextDecoder().decode(dfBytes);
    const candidatePaths = new Set<string>([
      ...extractDockerfileCopyPaths(dfText),
      "package.json",
      "package-lock.json",
      "bun.lock",
      "pnpm-lock.yaml",
      "yarn.lock",
      "pyproject.toml",
      "uv.lock",
      "requirements.txt",
      "go.mod",
      "go.sum",
      "Cargo.toml",
      "Cargo.lock",
      ".kabiro/install.sh",
    ]);
    candidatePaths.delete(dockerfilePath);
    const MAX_WORKSPACE_CONTEXT_FILES = 64;
    const files: Array<{ path: string; content: Uint8Array }> = [
      { path: dockerfilePath, content: dfBytes },
    ];
    for (const p of [...candidatePaths].slice(0, MAX_WORKSPACE_CONTEXT_FILES - 1)) {
      if (remainingBytes <= 0) {
        throw new CommandError(
          "conflict",
          "Work-image workspace build context exceeds 8 MiB limit.",
        );
      }
      const bytes = await readFile(workspaceID, p, remainingBytes);
      if (!bytes) continue;
      remainingBytes -= bytes.byteLength;
      files.push({ path: p, content: bytes });
    }
    return createContextTarGz(files);
  }

  return {
    close,
    resolveImportOrigins,
    async getImportHosts(userID: string): Promise<GitImportHostsView> {
      await requireSystemManagerIn(db, userID);
      return loadGitImportHosts(db, options.importOrigins);
    },
    async saveImportHosts(userID: string, input: unknown): Promise<GitImportHostsView> {
      await requireSystemManagerIn(db, userID);
      const parsed = gitImportHostsSave.parse(input);
      try {
        return await saveCustomGitImportHosts(db, userID, options.importOrigins, parsed.origins);
      } catch (cause) {
        throw new CommandError(
          "invalid",
          cause instanceof Error
            ? cause.message
            : "Git import hosts must be exact HTTPS origins without credentials.",
        );
      }
    },
    async probeImport(
      userID: string,
      input: unknown,
      signal?: AbortSignal,
    ): Promise<ProjectImportProbeResult> {
      await requireSystemManagerIn(db, userID);
      const parsed = projectImportProbeInput.parse(input);
      const allowed = await resolveImportOrigins();
      return probeSmartHttpRepository(
        parsed.sourceURL,
        allowed,
        parsed.importToken,
        signal
          ? Object.assign(
              (request: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
                (options.probeFetch ?? fetch)(request, {
                  ...init,
                  signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]),
                }),
              { preconnect: (options.probeFetch ?? fetch).preconnect },
            )
          : options.probeFetch,
      );
    },
    async create(userID: string, input: unknown): Promise<ProjectSetupView> {
      if (isClosed()) throw new CommandError("unavailable", "Project setup is shutting down");
      await requireSystemManagerIn(db, userID);
      const value = projectSetupCreate.parse(input);
      const sourceURL = await parseImportSource(value);
      const [setupID, projectID] = [crypto.randomUUID(), crypto.randomUUID()];
      await assertSlugAvailable(value.slug);

      try {
        const branch = await ensureRepository(
          { setupID, slug: value.slug, kind: value.kind, sourceURL },
          value.importToken,
        );
        await db.transaction(async (tx) => {
          await requireSystemManagerIn(tx, userID);
          const repositoryUrl = new URL(
            `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(value.slug)}`,
            `${options.forgeOrigin}/`,
          ).toString();
          await commitProjectRegistrationIn(
            tx,
            { id: projectID, createdBy: userID },
            {
              createProject: async () => {
                await tx.insert(project).values({
                  id: projectID,
                  slug: value.slug,
                  name: value.name,
                  repositoryUrl,
                  defaultBranch: branch,
                  createdBy: userID,
                  desktopBackgroundKey:
                    desktopBackgroundKeys[Math.floor(Math.random() * desktopBackgroundKeys.length)],
                });
                await notifyInvalidation(tx, projectCreatedInvalidationEvents(projectID, userID));
              },
            },
          );
        });
        await bootstrapProject(projectID, userID, value.slug, branch, value.kind === "starter");
        const setupOutcome = await finalizeImportedProject(projectID, userID, value);
        await options.onCreated?.(projectID, userID);
        return {
          projectID,
          name: value.name,
          slug: value.slug,
          kind: value.kind,
          ...setupOutcome,
        };
      } catch (error) {
        if (isUniqueViolation(error)) await assertSlugAvailable(value.slug);
        logFailure("Project setup failed", error, {
          userId: userID,
          projectId: projectID,
          component: "setup.controller",
          setupID,
          kind: value.kind,
        });
        if (error instanceof CommandError) throw error;
        throw new CommandError(
          error instanceof ForgeConflictError ? "conflict" : "unavailable",
          formatSetupFailure(error, value.kind),
        );
      }
    },
    async listRepoPaths(uid: string, projectID: string): Promise<string[]> {
      await projectDevelopmentAuthorityIn(db, uid, projectID);
      return (await readRepoSnapshot(projectID)).paths;
    },
    async readiness(uid: string, projectID: string): Promise<ProjectReadinessView> {
      await projectDevelopmentAuthorityIn(db, uid, projectID);
      const inspected = await inspectProjectReadiness(projectID);
      return buildProjectReadinessView(db, projectID, inspected, {
        available: workImageBuildAvailable(),
        building: buildingWorkImages.has(projectID),
      });
    },
    reconcileWorkImage,
    async buildWorkImage(
      uid: string,
      projectID: string,
      signal?: AbortSignal,
    ): Promise<ProjectWorkImageBuildView> {
      await projectDevelopmentAuthorityIn(db, uid, projectID);
      return executeProjectWorkImageBuild(projectID, false, signal);
    },
    async buildWorkspaceWorkImage(
      uid: string,
      projectID: string,
      input: { workspaceID?: string | undefined; dockerfilePath?: string | undefined } = {},
      signal?: AbortSignal,
    ): Promise<
      | { ok: true; digest: string; image: string; logTail: string }
      | { ok: false; exitCode: number; error: string; logTail: string }
    > {
      await projectDevelopmentAuthorityIn(db, uid, projectID);
      if (!options.kanikoImage || !options.publication || !options.executeWorkImageBuild) {
        throw new CommandError(
          "unavailable",
          "Automated work-image builds require workImageBuilder.kanikoImage and Forgejo registry access.",
        );
      }
      const kanikoImage = options.kanikoImage;
      const forgePublicURL = options.forgePublicURL || options.forgeOrigin;
      const actorArchiveOrigin = (options.forgeActorURL || forgePublicURL).replace(/\/+$/, "");
      const publication = options.publication;
      const executeBuild = options.executeWorkImageBuild;
      const dockerfilePath = sanitizeContextPath(
        input.dockerfilePath ?? WORK_IMAGE_DOCKERFILE_PATH,
      );
      if (
        !dockerfilePath ||
        !/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9._-]+)?$|\.dockerfile$/i.test(dockerfilePath)
      ) {
        throw new CommandError("invalid", "Invalid Dockerfile path.");
      }
      if (input.workspaceID) {
        const wsAuth = await workspaceAuthorityIn(db, input.workspaceID, uid);
        if (wsAuth.projectID !== projectID) {
          throw new CommandError("forbidden", "Workspace does not belong to this Project.");
        }
      }

      const [projRow] = await db
        .select({
          repositoryUrl: project.repositoryUrl,
          executionPolicy: project.executionPolicy,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      if (!projRow) throw new CommandError("not-found", "Project not found.");
      const repository = forgeRepositoryFromURL(projRow.repositoryUrl);
      const defaultBranch = await options.forge.getDefaultBranch(repository);

      return workImageQueue.run(projectID, async () => {
        signal?.throwIfAborted();
        const contextTarGz = input.workspaceID
          ? await collectWorkspaceWorkImageContext(input.workspaceID, dockerfilePath)
          : undefined;
        const buildID = crypto.randomUUID();
        const tagSeed = buildID.replaceAll("-", "").slice(0, 12);
        const destination = buildWorkImageDestination(actorArchiveOrigin, projectID, tagSeed);
        const username = `wi-${buildID.replaceAll("-", "").slice(0, 20)}`;
        const password = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().slice(0, 8);
        const egressHosts = kanikoBuildEgressHosts(
          projRow.executionPolicy?.policy?.egressHosts ?? [],
        );
        const archiveURL = `${actorArchiveOrigin}/api/v1/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/archive/${encodeURIComponent(defaultBranch.headSha)}.tar.gz`;
        let machineAttempted = false;
        let repoGrantAttempted = false;
        try {
          machineAttempted = true;
          await publication.ensureMachine(username, password);
          await publication.packageGrant(destination.owner, username);
          repoGrantAttempted = true;
          await publication.grantRepoRead(repository, username);
          const credentials = { username, password };
          const cb = await executeBuild(
            {
              db,
              buildID,
              projectID,
              kanikoImage,
              commitSha: defaultBranch.headSha,
              dockerfilePath,
              archiveURL,
              destination,
              egressHosts,
              registryCredentials: credentials,
              callbackSecret: options.runtimeSecret,
              contextTarGz,
              isDigestPublished: () =>
                readForgejoOciDigest(
                  destination,
                  credentials,
                  options.probeFetch,
                  options.forgeOrigin,
                ).then(
                  () => true,
                  () => false,
                ),
            },
            signal,
          );
          const digest =
            cb?.digest ??
            (await readForgejoOciDigest(
              destination,
              credentials,
              options.probeFetch,
              options.forgeOrigin,
            ));
          return {
            ok: true as const,
            digest,
            image: `${destination.repository}@${digest}`,
            logTail: cb?.logTail ?? "",
          };
        } catch (cause) {
          if (
            cause instanceof CommandError &&
            "exitCode" in cause &&
            typeof (cause as { exitCode?: unknown }).exitCode === "number"
          ) {
            const fail = cause as CommandError & { exitCode: number; logTail?: string };
            return {
              ok: false as const,
              exitCode: fail.exitCode,
              error: fail.message,
              logTail: fail.logTail ?? "",
            };
          }
          throw cause;
        } finally {
          if (repoGrantAttempted)
            await publication.revokeRepoRead(repository, username).catch(() => undefined);
          if (machineAttempted)
            await publication.revokeMachine(destination.owner, username).catch(() => undefined);
        }
      });
    },
    async startFactorySetup(uid: string, projectID: string) {
      await projectDevelopmentAuthorityIn(db, uid, projectID);
      return runFactorySetup(uid, projectID);
    },
    async deleteProject(userID: string, projectID: string): Promise<{ deleted: true }> {
      await projectAuthorityIn(db, userID, projectID, true);
      const [row] = await db
        .select({
          id: project.id,
          slug: project.slug,
          repositoryUrl: project.repositoryUrl,
          environments: project.environments,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      if (!row) throw new CommandError("not-found", "Project not found");
      const memberRows = await db
        .select({ userId: projectMembership.userId })
        .from(projectMembership)
        .where(eq(projectMembership.projectId, projectID));
      // Abort active runs and await graceful finalization rather than dropping entries prematurely.
      const projectRuns = activeRuns.all().filter((r) => r.projectId === projectID);
      for (const run of projectRuns) run.abort.abort();
      if (projectRuns.length) {
        await Promise.allSettled(projectRuns.flatMap((r) => (r.done ? [r.done] : [])));
      }
      const secretKeys = [
        row.environments?.development?.secretKey,
        row.environments?.["main-preview"]?.secretKey,
      ].filter((k): k is string => Boolean(k));
      const finalizeDeletion = async () => {
        if (options.environmentSecrets?.configured && options.environmentSecrets.delete) {
          for (const key of secretKeys) {
            await options.environmentSecrets
              .delete(key)
              .catch(reportFailure("Project secret cleanup failed"));
          }
        }
        await db.transaction(async (tx) => {
          await projectAuthorityIn(tx, userID, projectID, true);
          await tx.delete(project).where(eq(project.id, projectID));
          await notifyInvalidation(tx, [
            { projectId: projectID, scope: "projects", audience: "shared" },
            ...memberRows.map((m) => ({
              projectId: projectID,
              scope: "projects" as const,
              audience: m.userId,
            })),
          ]);
        });
      };
      if (options.destroyProjectWorkspaces) {
        await options.destroyProjectWorkspaces(projectID, finalizeDeletion);
      } else {
        await finalizeDeletion();
      }
      readinessCache.delete(projectID);
      try {
        const repoOrigin = new URL(row.repositoryUrl).origin;
        const allowedOrigins = new Set(
          [options.forgeOrigin, options.forgePublicURL]
            .filter((u): u is string => Boolean(u))
            .map((u) => new URL(u).origin),
        );
        const repo = forgeRepositoryFromURL(row.repositoryUrl);
        if (
          allowedOrigins.has(repoOrigin) &&
          repo.owner === options.forgeOwner &&
          repo.name === row.slug
        ) {
          await options.forge.deleteRepository(repo);
        }
      } catch (cause) {
        reportFailure("Managed Forgejo repository cleanup failed")(cause);
      }
      return { deleted: true };
    },
    async isPersonalSandboxEnabled(): Promise<boolean> {
      return (await loadPersonalSandboxPolicy(db)).enabled;
    },
    async getPersonalSandboxPolicy(userID: string) {
      await requireSystemManagerIn(db, userID);
      return loadPersonalSandboxPolicy(db);
    },
    async savePersonalSandboxPolicy(userID: string, input: unknown) {
      await requireSystemManagerIn(db, userID);
      return savePersonalSandboxPolicy(db, userID, input);
    },
    async openPersonalSandbox(
      userID: string,
      locale: StarterTicketLocale = "en",
    ): Promise<{ projectID: string; name: string; slug: string; created: boolean }> {
      await requireActiveAccountIn(db, userID);
      return sandboxQueue.run(userID, async () => {
        const cfg = await loadPersonalSandboxPolicy(db);
        if (!cfg.enabled)
          throw new CommandError(
            "forbidden",
            "Personal sandboxes are disabled by an administrator.",
          );
        const existing = await loadExistingPersonalSandbox(db, userID);
        if (existing) return { ...existing, created: false };

        const [setupID, projectID] = [crypto.randomUUID(), crypto.randomUUID()];
        const slug = personalSandboxSlug(userID);
        const name = "My Sandbox";
        await assertSlugAvailable(slug);
        try {
          const branch = await ensureRepository({
            setupID,
            slug,
            kind: "starter",
            sourceURL: "",
          });
          await db.transaction(async (tx) => {
            await requireActiveAccountIn(tx, userID);
            const repositoryUrl = new URL(
              `${encodeURIComponent(options.forgeOwner)}/${encodeURIComponent(slug)}`,
              `${options.forgeOrigin}/`,
            ).toString();
            await commitProjectRegistrationIn(
              tx,
              { id: projectID, createdBy: userID, manageProject: false },
              {
                createProject: async () => {
                  await tx.insert(project).values({
                    id: projectID,
                    slug,
                    name,
                    repositoryUrl,
                    defaultBranch: branch,
                    createdBy: userID,
                    desktopBackgroundKey:
                      desktopBackgroundKeys[
                        Math.floor(Math.random() * desktopBackgroundKeys.length)
                      ],
                    executionPolicy: {
                      version: 1,
                      policy: cfg.policy,
                      updatedBy: userID,
                      updatedAt: new Date().toISOString(),
                    },
                  });
                  await notifyInvalidation(tx, projectCreatedInvalidationEvents(projectID, userID));
                },
              },
            );
          });
          await bootstrapProject(projectID, userID, slug, branch, true, locale);
          await options.onCreated?.(projectID, userID);
          return { projectID, name, slug, created: true };
        } catch (error) {
          logFailure("Personal sandbox setup failed", error, {
            userId: userID,
            projectId: projectID,
            component: "setup.sandbox",
            setupID,
          });
          if (error instanceof CommandError) throw error;
          throw new CommandError("unavailable", formatSetupFailure(error, "starter"));
        }
      });
    },
  };
}
