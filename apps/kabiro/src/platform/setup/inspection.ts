import { eq, sql as expression } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project as projectTable } from "#db/schema";
import {
  type SetupInspectionOutput,
  setupFeedbackKey,
  setupInspectionCommand,
  setupInspectionOutput,
  setupInspectionView,
} from "#domain/project";
import { SystemContractError } from "#domain/system-contract";
import type { ForgeRepository } from "#forge/contracts";
import {
  type createForgejoClient,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
} from "#forge/forge";
import { SubstrateProjectTemplateError } from "#runtime-kubernetes/substrate-project-template";
import { modelExecutionBound } from "../../shared/model-execution-bound";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import { createAccessController } from "../access/api";
import { projectAuthorityIn } from "../access/authority";
import { assertInstallationAdmittingIn } from "../installation/maintenance";
import { logFailure } from "../server/failure-log";
import { createUsageJournal } from "../usage/api";
import { recordedMastraUsage } from "../usage/record-mastra";
import {
  configurationPath,
  requiredConfiguration,
  SetupConfigurationError,
  setupConfigurationFeedback,
  validateConfiguration,
  validateSetupProposal,
} from "./configuration";
import type { SetupInspectionInput, SetupInspectionModelConnection } from "./inspection-agent";

type Database = ReturnType<typeof createDatabase>;
type InspectionDb = Database["db"] | ReturnType<typeof drizzleTransaction>;
type InspectionState =
  | "inspecting"
  | "complete"
  | "proposal"
  | "failed"
  | "confirming"
  | "confirmed"
  | "superseded";

export type SetupInspectionRecord = {
  id: string;
  projectId: string;
  sourceCommit: string;
  state: InspectionState;
  output: unknown;
  failure: string | null;
  modelId: string | null;
  connectionId: string | null;
  connectionVersion: number | null;
  parentId: string | null;
  answers: Record<string, string>;
  context?: { question: string; answer: string }[];
  previousProposal?: SetupInspectionOutput | null;
  configurationFeedback?: string | null;
  confirmCommit?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

const ACTIVE_STATES: readonly InspectionState[] = ["inspecting", "proposal", "confirming"];
const MAX_RETAINED_INSPECTIONS = 10;

function parseSetupState(raw: unknown): {
  raw: Record<string, unknown>;
  inspections: SetupInspectionRecord[];
} {
  const value =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const inspections = Array.isArray(value["inspections"])
    ? [...(value["inspections"] as SetupInspectionRecord[])]
    : [];
  return { raw: value, inspections };
}

const toView = (record: SetupInspectionRecord) =>
  setupInspectionView.parse({
    id: record.id,
    projectID: record.projectId,
    sourceCommit: record.sourceCommit ?? "",
    state: record.state,
    output: record.output ?? null,
    failure: typeof record.failure === "string" ? record.failure : null,
  });

const SAFE_ENV_TEMPLATE = /^\.env\.(?:example|sample|template)$/i;
const DOCKERFILE_BASENAME =
  /^(?:Dockerfile(?:\.[A-Za-z0-9._-]+)?|[A-Za-z0-9][A-Za-z0-9._-]*\.Dockerfile)$/i;
const ROOT_MANIFESTS = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  "bunfig.toml",
  "mise.toml",
  "pyproject.toml",
  "go.mod",
  "cargo.toml",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "gemfile",
  "composer.json",
]);
const WORKSPACE_MANIFESTS = new Set(["package.json", "pyproject.toml", "go.mod", "cargo.toml"]);
const PREFETCH_MAX_FILES = 6;
const PREFETCH_MAX_BYTES = 24_000;
const PREFETCH_MAX_SINGLE_FILE_BYTES = 16_000;

export function readableSetupSource(path: string, isReadableCodePath: (path: string) => boolean) {
  const parts = path.split("/");
  const base = parts.at(-1) ?? "";
  const parentParts = parts.slice(0, -1);
  if (
    parentParts.some((part) => /^\.env(?:$|\.)/i.test(part)) ||
    (/^\.env(?:$|\.)/i.test(base) && !SAFE_ENV_TEMPLATE.test(base))
  )
    return false;
  if (SAFE_ENV_TEMPLATE.test(base)) {
    const probe = [...parentParts, "env-template.txt"].join("/");
    return (
      !parts.some((part) => /secret|credential|private[-_]?key/i.test(part)) &&
      isReadableCodePath(probe)
    );
  }
  if (isReadableCodePath(path) || configurationPath(path)) return true;
  return (
    DOCKERFILE_BASENAME.test(base) &&
    !/\.(?:pem|key|p12|pfx)$/i.test(base) &&
    !parts.some((part) => /secret|credential|private[-_]?key/i.test(part)) &&
    isReadableCodePath(`${path}.sh`)
  );
}

export function setupPathPriority(path: string): number {
  const lower = path.toLowerCase();
  const parts = lower.split("/");
  const base = parts.at(-1) ?? lower;
  if (configurationPath(path) || lower.startsWith(".kabiro/")) return 0;
  if (parts.length === 1) {
    if (ROOT_MANIFESTS.has(base)) return 1;
    if (
      /^readme(?:\.[a-z0-9]+)?$/.test(base) ||
      DOCKERFILE_BASENAME.test(base) ||
      SAFE_ENV_TEMPLATE.test(base)
    )
      return 2;
    if (/^(?:makefile|justfile|procfile|turbo\.json|nx\.json|\.gitlab-ci\.yml)$/.test(base))
      return 3;
    return 5;
  }
  if (lower.startsWith(".forgejo/workflows/") || lower.startsWith(".github/workflows/")) return 3;
  if (
    parts.length <= 3 &&
    (WORKSPACE_MANIFESTS.has(base) ||
      SAFE_ENV_TEMPLATE.test(base) ||
      DOCKERFILE_BASENAME.test(base))
  )
    return 4;
  return 6;
}

export function prioritizeSetupPaths(paths: readonly string[]): string[] {
  return paths
    .map((path, index) => ({ path, index, priority: setupPathPriority(path) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.path);
}

async function prefetchSetupFiles(
  files: readonly { path: string; size: number }[],
  prioritizedPaths: readonly string[],
  read: (path: string) => Promise<string>,
): Promise<{ path: string; content: string }[]> {
  const sizes = new Map(files.map((file) => [file.path, file.size]));
  const candidates = prioritizedPaths
    .filter(
      (path) =>
        setupPathPriority(path) <= 4 &&
        (sizes.get(path) ?? Number.POSITIVE_INFINITY) <= PREFETCH_MAX_SINGLE_FILE_BYTES,
    )
    .slice(0, PREFETCH_MAX_FILES);
  if (!candidates.length) return [];
  const settled = await Promise.allSettled(
    candidates.map(async (path) => ({ path, content: await read(path) })),
  );
  const prefetched: { path: string; content: string }[] = [];
  let totalBytes = 0;
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    const bytes = Buffer.byteLength(result.value.content);
    if (totalBytes + bytes > PREFETCH_MAX_BYTES) continue;
    totalBytes += bytes;
    prefetched.push(result.value);
  }
  return prefetched;
}

function isTimeoutError(cause: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError")
    return true;
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const record = current as { name?: unknown; cause?: unknown };
    if (record.name === "TimeoutError") return true;
    current = record.cause;
  }
  return false;
}

function isNonAmbiguousClientHttpError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const record = cause as { status?: unknown; statusCode?: unknown };
  const status = record.status ?? record.statusCode;
  return (
    typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429
  );
}

function isConfirmedUnmergedFailure(cause: unknown): boolean {
  if (cause instanceof ForgeAmbiguousWriteError) return false;
  if (cause instanceof ForgeConflictError) return true;
  if (cause instanceof CommandError) return true;
  if (isNonAmbiguousClientHttpError(cause)) return true;
  return false;
}

function formatConfirmationFailure(cause: unknown): string {
  if (cause instanceof CommandError && cause.message.trim())
    return plainErrorMessage(cause.message, cause.reason);
  if (cause instanceof ForgeConflictError && cause.message.trim())
    return `${cause.message}. Source was not merged; inspect the current branch before confirming again.`;
  if (isNonAmbiguousClientHttpError(cause)) {
    const record = cause as { status?: number; statusCode?: number };
    const status = record.status ?? record.statusCode;
    return `Forge rejected the setup confirmation (HTTP ${status}). Source was not merged; retry or inspect the current branch before confirming again.`;
  }
  return "Setup confirmation could not merge the files. Source was not merged; inspect the current branch before confirming again.";
}

export function formatInspectionFailure(
  cause: unknown,
  signal: AbortSignal | undefined,
  context?: { projectId?: string },
): string {
  if (isTimeoutError(cause, signal))
    return "Inspection timed out. Previous answers and source are unchanged. Retry explicitly when ready.";
  if (cause instanceof Error && cause.message === "Inspection model was not admitted")
    return "No planning model is connected. Ask a Kabiro administrator to connect one in Settings, then retry.";
  const bound = modelExecutionBound(cause);
  if (bound === "input")
    return "Inspection prompt exceeded the model input size limit. Previous answers and source are unchanged; retry when ready.";
  if (bound === "requests")
    return "Inspection reached the model request limit. Previous answers and source are unchanged; retry when ready.";
  if (cause instanceof SetupConfigurationError) return cause.recovery;
  if (cause instanceof SystemContractError && cause.message.trim())
    return `Proposed System Contract was invalid (${cause.message}). Previous answers and source are unchanged; retry when ready.`;
  if (cause instanceof SubstrateProjectTemplateError && cause.message.trim())
    return `Proposed ActorTemplate was invalid (${cause.message}). Previous answers and source are unchanged; retry when ready.`;
  if (cause instanceof z.ZodError) {
    const issue = cause.issues[0];
    const location = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    return `Proposed setup output was invalid${location}: ${issue?.message ?? "schema validation failed"}. Previous answers and source are unchanged; retry when ready.`;
  }
  if (cause instanceof CommandError && cause.message.trim())
    return plainErrorMessage(cause.message, cause.reason);
  if (!(signal?.aborted && cause instanceof Error && cause.name === "AbortError")) {
    logFailure("Setup inspection failed unexpectedly", cause, {
      component: "setup-inspection",
      projectId: context?.projectId,
    });
  }
  return "Inspection could not finish. Previous answers and source are unchanged; retry when ready.";
}

function continueFromParent(
  inspections: readonly SetupInspectionRecord[],
  projectID: string,
  headSha: string,
  command: { parentID: string; answers: Record<string, string> },
) {
  const parent = inspections.find((entry) => entry.id === command.parentID);
  if (!parent || parent.projectId !== projectID || !["proposal", "failed"].includes(parent.state))
    throw new CommandError("conflict", "The setup question changed");
  if (parent.state === "failed") {
    if (Object.keys(command.answers).length)
      throw new CommandError("conflict", "Retry keeps the confirmed answers unchanged");
    return {
      inspections: [...inspections],
      answers: parent.answers ?? {},
      context: parent.context ?? [],
      previousProposal: parent.previousProposal ?? null,
      configurationFeedback: setupConfigurationFeedback(parent.failure) ?? null,
    };
  }
  if (parent.sourceCommit !== headSha)
    throw new CommandError("conflict", "Source changed. Inspect the current configuration again.");
  const output = setupInspectionOutput.parse(parent.output);
  const refining = output.files.length > 0 && !output.questions.length;
  const feedback = command.answers[setupFeedbackKey];
  if (
    (refining && !feedback) ||
    output.questions.some((q) => !command.answers[q.id]) ||
    Object.keys(command.answers).some(
      (k) => !(refining && k === setupFeedbackKey) && !output.questions.some((q) => q.id === k),
    )
  ) {
    throw new CommandError(
      "conflict",
      refining
        ? "Describe the required configuration changes before continuing"
        : "Answer the current setup questions before continuing",
    );
  }
  const round =
    refining && feedback
      ? [{ question: "Requested configuration changes", answer: feedback }]
      : output.questions.map((q) => ({
          question: q.question,
          answer: command.answers[q.id] ?? "",
        }));
  const now = new Date().toISOString();
  return {
    inspections: inspections.map((entry) =>
      entry.id === parent.id
        ? { ...entry, state: "superseded" as const, updatedAt: now, completedAt: now }
        : entry,
    ),
    answers: command.answers,
    context: [...(parent.context ?? []), ...round],
    previousProposal: output.files.length ? output : (parent.previousProposal ?? null),
    configurationFeedback: null,
  };
}

function newInspectionRecord(params: {
  id: string;
  projectID: string;
  userID: string;
  headSha: string;
  complete: boolean;
  parentID?: string | undefined;
  answers: Record<string, string>;
  context: { question: string; answer: string }[];
  previousProposal: SetupInspectionOutput | null;
  configurationFeedback: string | null;
  model?: { modelID: string; connectionID: string | null; connectionVersion: number | null };
}): SetupInspectionRecord {
  const now = new Date().toISOString();
  return {
    id: params.id,
    projectId: params.projectID,
    sourceCommit: params.headSha,
    state: params.complete ? "complete" : "inspecting",
    output: null,
    failure: null,
    modelId: params.model?.modelID ?? null,
    connectionId: params.model?.connectionID ?? null,
    connectionVersion: params.model?.connectionVersion ?? null,
    parentId: params.parentID ?? null,
    answers: params.answers,
    context: params.context,
    previousProposal: params.previousProposal,
    configurationFeedback: params.configurationFeedback,
    createdBy: params.userID,
    createdAt: now,
    updatedAt: now,
    completedAt: params.complete ? now : null,
  };
}

const activeConfirmations = new Set<string>();
const activeInspections = new Set<string>();

export function createSetupInspection(input: {
  database: Database;
  forge: ReturnType<typeof createForgejoClient>;
  forgeURL: string;
  forgePublicURL?: string;
  forgeOwner: string;
  isReadableCodePath: (path: string) => boolean;
  resolveForgeSource: (
    value: string,
    apiURL: string,
    allowedOwner: string,
    publicURL?: string,
  ) => ForgeRepository;
  model(
    projectID: string,
    userID: string,
    transaction: DatabaseTransaction,
  ): Promise<{ modelID: string; connectionID: string | null; connectionVersion: number | null }>;
  connection(reference: {
    connectionID: string | null;
    connectionVersion: number | null;
  }): Promise<SetupInspectionModelConnection>;
  ready(projectID: string, userID: string): Promise<void>;
  generate: (input: SetupInspectionInput) => Promise<SetupInspectionOutput>;
  access?: ReturnType<typeof createAccessController>;
}) {
  const { client: sql, db } = input.database;
  const access = input.access ?? createAccessController(input.database);
  const executions = new Map<string, Promise<void>>();
  const aborts = new Map<string, AbortController>();

  async function loadProject(projectID: string, userID: string) {
    await access.requireProject(userID, projectID, true);
    const [row] = await db
      .select({ url: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return {
      ...row,
      repository: input.resolveForgeSource(
        row.url,
        input.forgeURL,
        input.forgeOwner,
        input.forgePublicURL,
      ),
    };
  }

  async function readInspections(projectID: string, runner: InspectionDb = db) {
    const [row] = await runner
      .select({ setupState: projectTable.setupState })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    return parseSetupState(row?.setupState).inspections;
  }

  async function updateInspection(
    projectID: string,
    id: string,
    fromStates: readonly InspectionState[],
    patch: Partial<SetupInspectionRecord>,
    tx?: InspectionDb,
  ): Promise<boolean> {
    const run = async (runner: InspectionDb): Promise<boolean> => {
      const [row] = await runner
        .select({ setupState: projectTable.setupState })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .for("no key update");
      if (!row) return false;
      const parsed = parseSetupState(row.setupState);
      const now = new Date().toISOString();
      let changed = false;
      const next = parsed.inspections.map((entry) => {
        if (entry.id !== id || !fromStates.includes(entry.state)) return entry;
        changed = true;
        return { ...entry, ...patch, updatedAt: now };
      });
      if (!changed) return false;
      await runner
        .update(projectTable)
        .set({ setupState: { ...parsed.raw, inspections: next.slice(-MAX_RETAINED_INSPECTIONS) } })
        .where(eq(projectTable.id, projectID));
      await notifyInvalidation(runner, { projectId: projectID, scope: "lifecycle" });
      return true;
    };
    if (tx) return run(tx);
    return sql.begin((transaction) => run(drizzleTransaction(transaction)));
  }

  async function view(projectID: string, userID: string) {
    await access.requireProject(userID, projectID, true);
    const latest = (await readInspections(projectID)).at(-1);
    return latest ? toView(latest) : null;
  }

  async function mergeConfirmedPR(
    repository: ForgeRepository,
    branch: string,
    branchName: string,
    sourceCommit: string,
    commit: string,
    hasWorkflow: boolean,
  ) {
    const pull = await input.forge.ensurePullRequest({
      repository,
      baseBranch: branch,
      headBranch: branchName,
      expectedHeadSha: commit,
      title: "Configure Project for Kabiro",
      body: "Exact human-confirmed Project setup. No application code changes.",
    });
    if (pull.baseSha !== sourceCommit)
      throw new CommandError("conflict", "Main branch changed before setup merge");
    if (hasWorkflow)
      await input.forge.mergeInitialSetupWorkflow(
        repository,
        pull.number,
        commit,
        branch,
        sourceCommit,
      );
    else await input.forge.mergeFastForward(repository, pull.number, commit, branch);
  }

  async function loadBranchHead(repository: ForgeRepository, branch: string) {
    if (branch) {
      const state = await input.forge.getBranch(repository, branch);
      if (state) return state;
    }
    return input.forge.getDefaultBranch(repository);
  }

  async function isSetupCommitConfirmedUnmerged(params: {
    repository: ForgeRepository;
    branch: string;
    setupBranch: string;
    sourceCommit: string;
    commit: string | undefined;
  }): Promise<boolean> {
    try {
      const observed = await input.forge.getBranch(params.repository, params.branch);
      if (!observed) return false;
      if (params.commit !== undefined) return observed.headSha !== params.commit;
      if (observed.headSha === params.sourceCommit) return true;
      const setupBranch = await input.forge.getBranch(params.repository, params.setupBranch);
      return setupBranch === null || observed.headSha !== setupBranch.headSha;
    } catch {
      // Read-only verification failed; keep "confirming" for idempotent re-check.
      return false;
    }
  }

  async function settleConfirmationFailure(params: {
    projectID: string;
    id: string;
    repository: ForgeRepository;
    branch: string;
    setupBranch: string;
    sourceCommit: string;
    commit: string | undefined;
    cause: unknown;
  }): Promise<void> {
    if (isConfirmedUnmergedFailure(params.cause)) {
      if (await isSetupCommitConfirmedUnmerged(params)) {
        await updateInspection(params.projectID, params.id, ["confirming"], {
          state: "failed",
          failure: formatConfirmationFailure(params.cause),
          completedAt: new Date().toISOString(),
        });
      }
      return;
    }
    if (params.commit !== undefined) {
      await updateInspection(params.projectID, params.id, ["confirming"], {
        confirmCommit: params.commit,
      });
    }
  }

  async function applyAndMergeProposal(params: {
    projectID: string;
    userID: string;
    id: string;
    current: Awaited<ReturnType<typeof loadProject>>;
    sourceCommit: string;
    files: SetupInspectionOutput["files"];
  }) {
    const branchName = `kabiro/setup-${params.id}`;
    let commit: string | undefined;
    try {
      commit = await input.forge.applySetupFiles({
        repository: params.current.repository,
        branch: branchName,
        baseCommit: params.sourceCommit,
        files: params.files,
        proposalID: params.id,
      });
      await access.requireProject(params.userID, params.projectID, true);
      const observed = await loadBranchHead(params.current.repository, params.current.branch);
      if (observed.headSha !== params.sourceCommit && observed.headSha !== commit)
        throw new CommandError("conflict", "Main branch changed; confirmed files were not merged");
      const hasWorkflow = params.files.some(
        (f) => f.path === ".forgejo/workflows/kabiro-verification.yml",
      );
      if (observed.headSha !== commit) {
        await mergeConfirmedPR(
          params.current.repository,
          params.current.branch,
          branchName,
          params.sourceCommit,
          commit,
          hasWorkflow,
        );
      }
      if (observed.headSha === commit || !hasWorkflow)
        await input.forge.protectSetupWorkflow(params.current.repository, params.current.branch);
    } catch (cause) {
      await settleConfirmationFailure({
        projectID: params.projectID,
        id: params.id,
        repository: params.current.repository,
        branch: params.current.branch,
        setupBranch: branchName,
        sourceCommit: params.sourceCommit,
        commit,
        cause,
      });
      throw cause;
    }
  }

  async function confirm(projectID: string, userID: string, id: string) {
    const current = await loadProject(projectID, userID);
    if (activeConfirmations.has(id))
      throw new CommandError("conflict", "Confirmation is already running");
    activeConfirmations.add(id);
    try {
      const record = (await readInspections(projectID)).find((e) => e.id === id);
      if (!record || !["proposal", "confirming", "confirmed"].includes(record.state))
        throw new CommandError("conflict", "Setup proposal is unavailable");
      if (record.state === "confirmed") return view(projectID, userID);
      const output = setupInspectionOutput.parse(record.output);
      if (output.questions.length || !output.files.length)
        throw new CommandError("conflict", "Answer the remaining setup questions first");
      const head = await loadBranchHead(current.repository, current.branch);
      await input.forge.ensureDefaultBranchProtection(current.repository, current.branch, false);
      if (record.state === "proposal" && head.headSha !== record.sourceCommit)
        throw new CommandError(
          "conflict",
          "Source changed. Inspect its current configuration again before confirming",
        );
      if (record.state === "proposal") {
        const transitioned = await updateInspection(projectID, id, ["proposal"], {
          state: "confirming",
        });
        if (!transitioned) throw new CommandError("conflict", "Setup proposal is unavailable");
      }
      await applyAndMergeProposal({
        projectID,
        userID,
        id,
        current,
        sourceCommit: record.sourceCommit,
        files: output.files,
      });
      await updateInspection(projectID, id, ["confirming"], {
        state: "confirmed",
        failure: null,
        completedAt: new Date().toISOString(),
      });
      await input.ready(projectID, userID);
      return view(projectID, userID);
    } finally {
      activeConfirmations.delete(id);
    }
  }

  async function inspect(record: SetupInspectionRecord): Promise<void> {
    if (activeInspections.has(record.id)) return;
    activeInspections.add(record.id);
    let signal: AbortSignal | undefined;
    try {
      const current = await loadProject(record.projectId, record.createdBy);
      const admitted = (await readInspections(record.projectId)).find((e) => e.id === record.id);
      if (admitted?.state !== "inspecting") return;
      const abort = new AbortController();
      aborts.set(record.id, abort);
      signal = abort.signal;
      const files = await input.forge.listFiles(current.repository, record.sourceCommit);
      const existing = files.map((file) => file.path);
      const availablePaths = prioritizeSetupPaths(
        files
          .filter((f) => f.size <= 64_000 && readableSetupSource(f.path, input.isReadableCodePath))
          .map((f) => f.path),
      );
      const available = new Set(availablePaths);
      if (!record.modelId) throw new Error("Inspection model was not admitted");
      const [connection, prefetchedFiles] = await Promise.all([
        input.connection({
          connectionID: record.connectionId,
          connectionVersion: record.connectionVersion,
        }),
        prefetchSetupFiles(files, availablePaths, (path) => {
          if (abort.signal.aborted) throw new Error("Inspection was stopped");
          return input.forge.getFile(current.repository, path, record.sourceCommit);
        }),
      ]);
      const output = await input.generate({
        modelID: record.modelId,
        connection,
        usageSink: recordedMastraUsage(input.database, {
          id: `setup:${record.id}`,
          projectID: record.projectId,
          userID: record.createdBy,
          purpose: "setup",
          provider: connection.provider ?? "openai",
          model: record.modelId,
        }),
        signal,
        answers: record.answers,
        context: record.context ?? [],
        ...(record.configurationFeedback
          ? { configurationFeedback: record.configurationFeedback }
          : {}),
        ...(record.previousProposal ? { previousProposal: record.previousProposal } : {}),
        existingConfiguration: existing.filter(configurationPath),
        paths: availablePaths.slice(0, 2000),
        availablePaths,
        ...(prefetchedFiles.length ? { prefetchedFiles } : {}),
        validateProposal: (candidate) => validateSetupProposal(candidate, existing),
        read: async (path) => {
          if (abort.signal.aborted) throw new Error("Inspection was stopped");
          if (!available.has(path)) throw new Error("Source is not available for setup inspection");
          return input.forge.getFile(current.repository, path, record.sourceCommit);
        },
      });
      validateSetupProposal(output, existing);
      await access.requireProject(record.createdBy, record.projectId, true);
      await updateInspection(record.projectId, record.id, ["inspecting"], {
        state: "proposal",
        output,
      });
    } catch (cause) {
      await updateInspection(record.projectId, record.id, ["inspecting"], {
        state: "failed",
        failure: formatInspectionFailure(cause, signal, { projectId: record.projectId }),
        completedAt: new Date().toISOString(),
      });
    } finally {
      aborts.delete(record.id);
      activeInspections.delete(record.id);
    }
  }

  function assertInspectionReplayMatch(
    existing: SetupInspectionRecord,
    userID: string,
    command: { parentID?: string | undefined; answers?: Record<string, string> | undefined },
  ) {
    const sameParent = (existing.parentId ?? undefined) === (command.parentID ?? undefined);
    const sameAnswers =
      JSON.stringify(existing.answers ?? {}) === JSON.stringify(command.answers ?? {});
    if (existing.createdBy !== userID || !sameParent || !sameAnswers)
      throw new CommandError("conflict", "Inspection command belongs to different work");
  }

  async function start(
    projectID: string,
    userID: string,
    commandID: string,
    continuation: { parentID?: string; answers?: Record<string, string> } = {},
  ) {
    const command = setupInspectionCommand.parse({ id: commandID, ...continuation });
    const current = await loadProject(projectID, userID);
    const prior = (await readInspections(projectID)).find((entry) => entry.id === commandID);
    if (prior) {
      assertInspectionReplayMatch(prior, userID, command);
      return view(projectID, userID);
    }
    const head = await input.forge.getDefaultBranch(current.repository);
    const files = await input.forge.listFiles(current.repository, head.headSha);
    const complete = requiredConfiguration.every((path) => files.some((f) => f.path === path));
    if (complete) {
      validateConfiguration(
        await Promise.all(
          requiredConfiguration.map(async (path) => ({
            path,
            content: await input.forge.getFile(current.repository, path, head.headSha),
          })),
        ),
        files.map((f) => f.path),
      );
    }
    const created = await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const [projectRow] = await tx
        .select({ id: projectTable.id, setupState: projectTable.setupState })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .for("no key update");
      if (!projectRow) throw new CommandError("not-found", "Project not found");
      await projectAuthorityIn(transaction, userID, projectID, true);
      const parsed = parseSetupState(projectRow.setupState);
      const existing = parsed.inspections.find((entry) => entry.id === commandID);
      if (existing) {
        assertInspectionReplayMatch(existing, userID, command);
        return undefined;
      }
      const next = command.parentID
        ? continueFromParent(parsed.inspections, projectID, head.headSha, {
            parentID: command.parentID,
            answers: command.answers,
          })
        : {
            inspections: parsed.inspections,
            answers: command.answers,
            context: [] as { question: string; answer: string }[],
            previousProposal: null as SetupInspectionOutput | null,
            configurationFeedback: null as string | null,
          };
      if (next.inspections.some((e) => ACTIVE_STATES.includes(e.state)))
        throw new CommandError("conflict", "Continue the retained setup inspection");
      const model = complete ? undefined : await input.model(projectID, userID, transaction);
      await assertInstallationAdmittingIn(tx);
      const record = newInspectionRecord({
        id: commandID,
        projectID,
        userID,
        headSha: head.headSha,
        complete,
        parentID: command.parentID,
        answers: next.answers,
        context: next.context,
        previousProposal: next.previousProposal,
        configurationFeedback: next.configurationFeedback,
        ...(model ? { model } : {}),
      });
      await tx
        .update(projectTable)
        .set({
          setupState: {
            ...parsed.raw,
            inspections: [...next.inspections, record].slice(-MAX_RETAINED_INSPECTIONS),
          },
        })
        .where(eq(projectTable.id, projectID));
      await notifyInvalidation(tx, { projectId: projectID, scope: "lifecycle" });
      return record;
    });
    if (created) {
      if (complete) await input.ready(projectID, userID);
      else {
        const work = inspect(created).finally(() => executions.delete(commandID));
        executions.set(commandID, work);
      }
    }
    return view(projectID, userID);
  }

  async function stop(projectID: string, userID: string, id: string) {
    const current = await loadProject(projectID, userID);
    const record = (await readInspections(projectID)).find((e) => e.id === id);
    if (!record) throw new CommandError("not-found", "Inspection not found");
    if (record.state === "confirming") {
      if (activeConfirmations.has(id))
        throw new CommandError("conflict", "Confirmation is already running");
      const defaultBranch = await input.forge.getBranch(current.repository, current.branch);
      const commit =
        record.confirmCommit ??
        (await input.forge.getBranch(current.repository, `kabiro/setup-${id}`))?.headSha ??
        null;
      const confirmedUnmerged =
        defaultBranch !== null &&
        (commit !== null
          ? defaultBranch.headSha !== commit
          : defaultBranch.headSha === record.sourceCommit);
      if (!confirmedUnmerged)
        throw new CommandError(
          "conflict",
          "Configuration was confirmed. Check its result before starting another inspection.",
        );
      await updateInspection(projectID, id, ["confirming"], {
        state: "superseded",
        failure: null,
        completedAt: new Date().toISOString(),
      });
      return view(projectID, userID);
    }
    if (record.state === "inspecting" || record.state === "proposal") {
      if (activeConfirmations.has(id))
        throw new CommandError("conflict", "Confirmation is already running");
      await updateInspection(projectID, id, ["inspecting", "proposal"], {
        state: "superseded",
        failure: null,
        completedAt: new Date().toISOString(),
      });
      aborts.get(id)?.abort(new DOMException("Inspection stopped", "AbortError"));
    }
    return view(projectID, userID);
  }

  async function recover() {
    const rows = await db
      .select({
        id: projectTable.id,
        setupState: projectTable.setupState,
        setupReadiness: projectTable.setupReadiness,
      })
      .from(projectTable)
      .where(
        expression`(
          EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(${projectTable.setupState}->'inspections', '[]'::jsonb)) AS item
            WHERE item->>'state' = 'inspecting'
          )
          OR (
            COALESCE(${projectTable.setupReadiness}->'configuration'->>'state', '') <> 'ready'
            AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(COALESCE(${projectTable.setupState}->'inspections', '[]'::jsonb)) AS item
              WHERE item->>'state' IN ('confirmed', 'complete')
            )
          )
        )`,
      );
    for (const row of rows) {
      let configurationReady = row.setupReadiness?.["configuration"]?.state === "ready";
      for (const entry of parseSetupState(row.setupState).inspections) {
        if ((entry.state === "confirmed" || entry.state === "complete") && !configurationReady) {
          await input.ready(row.id, entry.createdBy);
          configurationReady = true;
        } else if (entry.state === "inspecting" && !activeInspections.has(entry.id)) {
          activeInspections.add(entry.id);
          try {
            await createUsageJournal(input.database).abandon(`setup:${entry.id}`);
            await updateInspection(row.id, entry.id, ["inspecting"], {
              state: "failed",
              failure: "Inspection was interrupted. Retry explicitly; source is unchanged.",
              completedAt: new Date().toISOString(),
            });
          } finally {
            activeInspections.delete(entry.id);
          }
        }
      }
    }
  }

  return {
    start,
    view,
    confirm,
    stop,
    async settle() {
      await Promise.allSettled([...executions.values()]);
    },
    recover,
  };
}
