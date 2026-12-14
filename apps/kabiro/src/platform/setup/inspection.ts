import { eq, sql as expression } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  project as projectTable,
  type SetupInspectionRecord,
  type SetupStateRecord,
} from "#db/schema";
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
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import { modelExecutionBound } from "../../shared/model-execution-bound";
import { createAccessController } from "../access/api";
import { projectAuthorityIn } from "../access/authority";
import { assertInstallationAdmittingIn } from "../installation/maintenance";
import { logFailure } from "../server/failure-log";
import { assertSpendingBudgetIn, createUsageJournal } from "../usage/api";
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

export type { SetupInspectionRecord };

const ACTIVE_STATES: readonly InspectionState[] = ["inspecting", "proposal", "confirming"];
const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function parseSetupState(raw: unknown): {
  raw: SetupStateRecord;
  current: SetupInspectionRecord | undefined;
} {
  const value = isObj(raw) ? (raw as SetupStateRecord) : {};
  return {
    raw: value,
    current: isObj(value.inspection) ? (value.inspection as SetupInspectionRecord) : undefined,
  };
}

const toView = (r: SetupInspectionRecord) =>
  setupInspectionView.parse({
    id: r.id,
    projectID: r.projectId,
    sourceCommit: r.sourceCommit ?? "",
    state: r.state,
    output: r.output ?? null,
    failure: typeof r.failure === "string" ? r.failure : null,
  });

const SAFE_ENV_TEMPLATE = /^\.env\.(?:example|sample|template)$/i;
const DOCKERFILE_BASENAME =
  /^(?:Dockerfile(?:\.[A-Za-z0-9._-]+)?|[A-Za-z0-9][A-Za-z0-9._-]*\.Dockerfile)$/i;
const SECRET_PART_RE = /secret|credential|private[-_]?key/i;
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
    parentParts.some((p) => /^\.env(?:$|\.)/i.test(p)) ||
    (/^\.env(?:$|\.)/i.test(base) && !SAFE_ENV_TEMPLATE.test(base))
  )
    return false;
  const noSecretParts = () => !parts.some((p) => SECRET_PART_RE.test(p));
  if (SAFE_ENV_TEMPLATE.test(base)) {
    return noSecretParts() && isReadableCodePath([...parentParts, "env-template.txt"].join("/"));
  }
  if (isReadableCodePath(path) || configurationPath(path)) return true;
  return (
    DOCKERFILE_BASENAME.test(base) &&
    !/\.(?:pem|key|p12|pfx)$/i.test(base) &&
    noSecretParts() &&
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
  const sizes = new Map(files.map((f) => [f.path, f.size]));
  const candidates = prioritizedPaths
    .filter(
      (p) =>
        setupPathPriority(p) <= 4 &&
        (sizes.get(p) ?? Number.POSITIVE_INFINITY) <= PREFETCH_MAX_SINGLE_FILE_BYTES,
    )
    .slice(0, PREFETCH_MAX_FILES);
  if (!candidates.length) return [];
  const settled = await Promise.allSettled(
    candidates.map(async (path) => ({ path, content: await read(path) })),
  );
  const prefetched: { path: string; content: string }[] = [];
  let totalBytes = 0;
  for (const r of settled) {
    if (r.status !== "fulfilled") continue;
    const bytes = Buffer.byteLength(r.value.content);
    if (totalBytes + bytes > PREFETCH_MAX_BYTES) continue;
    totalBytes += bytes;
    prefetched.push(r.value);
  }
  return prefetched;
}

function isTimeoutError(cause: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError")
    return true;
  for (let depth = 0, cur = cause; depth < 8 && cur && typeof cur === "object"; depth++) {
    const rec = cur as { name?: unknown; cause?: unknown };
    if (rec.name === "TimeoutError") return true;
    cur = rec.cause;
  }
  return false;
}

function formatConfirmationFailure(cause: unknown): string {
  if (cause instanceof CommandError && cause.message.trim())
    return plainErrorMessage(cause.message, cause.reason);
  if (cause instanceof ForgeConflictError && cause.message.trim())
    return `${cause.message}. Source was not merged; inspect the current branch before confirming again.`;
  return "Setup confirmation could not merge the files. Source was not merged; inspect the current branch before confirming again.";
}

const UNCHANGED_RETRY = "Previous answers and source are unchanged; retry when ready.";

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
    return `Inspection prompt exceeded the model input size limit. ${UNCHANGED_RETRY}`;
  if (bound === "requests") return `Inspection reached the model request limit. ${UNCHANGED_RETRY}`;
  if (cause instanceof SetupConfigurationError) return cause.recovery;
  if (cause instanceof SystemContractError && cause.message.trim())
    return `Proposed System Contract was invalid (${cause.message}). ${UNCHANGED_RETRY}`;
  if (cause instanceof SubstrateProjectTemplateError && cause.message.trim())
    return `Proposed ActorTemplate was invalid (${cause.message}). ${UNCHANGED_RETRY}`;
  if (cause instanceof z.ZodError) {
    const issue = cause.issues[0];
    const loc = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    return `Proposed setup output was invalid${loc}: ${issue?.message ?? "schema validation failed"}. ${UNCHANGED_RETRY}`;
  }
  if (cause instanceof CommandError && cause.message.trim())
    return plainErrorMessage(cause.message, cause.reason);
  if (!(signal?.aborted && cause instanceof Error && cause.name === "AbortError")) {
    logFailure("Setup inspection failed unexpectedly", cause, {
      component: "setup-inspection",
      projectId: context?.projectId,
    });
  }
  return `Inspection could not finish. ${UNCHANGED_RETRY}`;
}

function continueFromParent(
  parent: SetupInspectionRecord | undefined,
  projectID: string,
  headSha: string,
  command: { parentID: string; answers: Record<string, string> },
) {
  if (
    !parent ||
    parent.id !== command.parentID ||
    parent.projectId !== projectID ||
    !["proposal", "failed"].includes(parent.state)
  )
    throw new CommandError("conflict", "The setup question changed");
  if (parent.state === "failed") {
    if (Object.keys(command.answers).length)
      throw new CommandError("conflict", "Retry keeps the confirmed answers unchanged");
    return {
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
  return {
    answers: command.answers,
    context: [...(parent.context ?? []), ...round],
    previousProposal: output.files.length ? output : (parent.previousProposal ?? null),
    configurationFeedback: null,
  };
}

function buildInspectionRecord(
  id: string,
  projectId: string,
  createdBy: string,
  sourceCommit: string,
  complete: boolean,
  parentId: string | undefined,
  next: {
    answers: Record<string, string>;
    context: { question: string; answer: string }[];
    previousProposal: SetupInspectionOutput | null;
    configurationFeedback: string | null;
  },
  model?: { modelID: string; connectionID: string | null; connectionVersion: number | null },
): SetupInspectionRecord {
  const now = new Date().toISOString();
  return {
    id,
    projectId,
    sourceCommit,
    state: complete ? "complete" : "inspecting",
    output: null,
    failure: null,
    modelId: model?.modelID ?? null,
    connectionId: model?.connectionID ?? null,
    connectionVersion: model?.connectionVersion ?? null,
    parentId: parentId ?? null,
    ...next,
    createdBy,
    createdAt: now,
    updatedAt: now,
    completedAt: complete ? now : null,
  };
}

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
  const confirmations = new Set<string>();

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

  async function readCurrentInspection(projectID: string, runner: InspectionDb = db) {
    const [row] = await runner
      .select({ setupState: projectTable.setupState })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    return parseSetupState(row?.setupState).current;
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
      const target = parsed.current?.id === id ? parsed.current : undefined;
      if (!target || !fromStates.includes(target.state)) return false;
      await runner
        .update(projectTable)
        .set({
          setupState: {
            ...parsed.raw,
            inspection: { ...target, ...patch, updatedAt: new Date().toISOString() },
          },
        })
        .where(eq(projectTable.id, projectID));
      await notifyInvalidation(runner, { projectId: projectID, scope: "lifecycle" });
      return true;
    };
    return tx ? run(tx) : sql.begin((transaction) => run(drizzleTransaction(transaction)));
  }

  async function view(projectID: string, userID: string) {
    await access.requireProject(userID, projectID, true);
    const latest = await readCurrentInspection(projectID);
    return latest ? toView(latest) : null;
  }

  const loadBranchHead = async (repository: ForgeRepository, branch: string) =>
    (branch ? await input.forge.getBranch(repository, branch) : null) ??
    input.forge.getDefaultBranch(repository);

  async function applyAndMergeProposal(params: {
    projectID: string;
    id: string;
    current: Awaited<ReturnType<typeof loadProject>>;
    sourceCommit: string;
    files: SetupInspectionOutput["files"];
  }) {
    const branchName = `kabiro/setup-${params.id}`;
    const { repository, branch } = params.current;
    let merged = false;
    try {
      const commit = await input.forge.applySetupFiles({
        repository,
        branch: branchName,
        baseCommit: params.sourceCommit,
        files: params.files,
        proposalID: params.id,
      });
      const observed = await loadBranchHead(repository, branch);
      if (observed.headSha !== params.sourceCommit && observed.headSha !== commit)
        throw new CommandError("conflict", "Main branch changed; confirmed files were not merged");
      const hasWorkflow = params.files.some(
        (f) => f.path === ".forgejo/workflows/kabiro-verification.yml",
      );
      if (observed.headSha === commit) {
        merged = true;
      } else {
        const pull = await input.forge.ensurePullRequest({
          repository,
          baseBranch: branch,
          headBranch: branchName,
          expectedHeadSha: commit,
          title: "Configure Project for Kabiro",
          body: "Exact human-confirmed Project setup. No application code changes.",
        });
        if (pull.baseSha !== params.sourceCommit)
          throw new CommandError("conflict", "Main branch changed before setup merge");
        if (hasWorkflow)
          await input.forge.mergeInitialSetupWorkflow(
            repository,
            pull.number,
            commit,
            branch,
            params.sourceCommit,
          );
        else await input.forge.mergeFastForward(repository, pull.number, commit, branch);
        merged = true;
      }
      if (observed.headSha === commit || !hasWorkflow)
        await input.forge.protectSetupWorkflow(repository, branch);
    } catch (cause) {
      if (!merged && !(cause instanceof ForgeAmbiguousWriteError)) {
        await updateInspection(params.projectID, params.id, ["confirming"], {
          state: "failed",
          failure: formatConfirmationFailure(cause),
          completedAt: new Date().toISOString(),
        });
      }
      throw cause;
    }
  }

  async function confirm(projectID: string, userID: string, id: string) {
    const current = await loadProject(projectID, userID);
    if (confirmations.has(id))
      throw new CommandError("conflict", "Confirmation is already running");
    confirmations.add(id);
    try {
      const record = await readCurrentInspection(projectID);
      if (
        !record ||
        record.id !== id ||
        !["proposal", "confirming", "confirmed"].includes(record.state)
      )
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
        if (!(await updateInspection(projectID, id, ["proposal"], { state: "confirming" })))
          throw new CommandError("conflict", "Setup proposal is unavailable");
      }
      await applyAndMergeProposal({
        projectID,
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
      confirmations.delete(id);
    }
  }

  async function inspect(record: SetupInspectionRecord): Promise<void> {
    let signal: AbortSignal | undefined;
    try {
      const current = await loadProject(record.projectId, record.createdBy);
      const admitted = await readCurrentInspection(record.projectId);
      if (admitted?.id !== record.id || admitted.state !== "inspecting") return;
      const abort = new AbortController();
      aborts.set(record.id, abort);
      signal = abort.signal;
      const files = await input.forge.listFiles(current.repository, record.sourceCommit);
      const existing = files.map((f) => f.path);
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
    }
  }

  function assertInspectionReplayMatch(
    existing: SetupInspectionRecord,
    userID: string,
    command: { parentID?: string | undefined; answers?: Record<string, string> | undefined },
  ) {
    if (
      existing.createdBy !== userID ||
      (existing.parentId ?? undefined) !== (command.parentID ?? undefined) ||
      JSON.stringify(existing.answers ?? {}) !== JSON.stringify(command.answers ?? {})
    )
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
    const prior = await readCurrentInspection(projectID);
    if (prior?.id === commandID) {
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
      if (parsed.current?.id === commandID) {
        assertInspectionReplayMatch(parsed.current, userID, command);
        return undefined;
      }
      if (!command.parentID && parsed.current && ACTIVE_STATES.includes(parsed.current.state))
        throw new CommandError("conflict", "Continue the retained setup inspection");
      const next = command.parentID
        ? continueFromParent(parsed.current, projectID, head.headSha, {
            parentID: command.parentID,
            answers: command.answers,
          })
        : {
            answers: command.answers,
            context: [] as { question: string; answer: string }[],
            previousProposal: null as SetupInspectionOutput | null,
            configurationFeedback: null as string | null,
          };
      const model = complete ? undefined : await input.model(projectID, userID, transaction);
      await assertInstallationAdmittingIn(tx);
      if (model) {
        await assertSpendingBudgetIn(input.database, transaction, {
          projectID,
          userID,
          purpose: "setup",
          modelID: model.modelID,
          modelConnection:
            model.connectionID && model.connectionVersion !== null
              ? { connectionID: model.connectionID, version: model.connectionVersion }
              : undefined,
        });
      }
      const record = buildInspectionRecord(
        commandID,
        projectID,
        userID,
        head.headSha,
        complete,
        command.parentID,
        next,
        model,
      );
      await tx
        .update(projectTable)
        .set({ setupState: { ...parsed.raw, inspection: record } })
        .where(eq(projectTable.id, projectID));
      await notifyInvalidation(tx, { projectId: projectID, scope: "lifecycle" });
      return record;
    });
    if (created) {
      if (complete) await input.ready(projectID, userID);
      else
        executions.set(
          commandID,
          inspect(created).finally(() => executions.delete(commandID)),
        );
    }
    return view(projectID, userID);
  }

  async function stop(projectID: string, userID: string, id: string) {
    const current = await loadProject(projectID, userID);
    const record = await readCurrentInspection(projectID);
    if (!record || record.id !== id) throw new CommandError("not-found", "Inspection not found");
    if (ACTIVE_STATES.includes(record.state)) {
      if (confirmations.has(id))
        throw new CommandError("conflict", "Confirmation is already running");
      if (record.state === "confirming") {
        const [defaultBranch, setupBranch] = await Promise.all([
          input.forge.getBranch(current.repository, current.branch),
          input.forge.getBranch(current.repository, `kabiro/setup-${id}`),
        ]);
        if (
          !defaultBranch ||
          (setupBranch === null
            ? defaultBranch.headSha !== record.sourceCommit
            : defaultBranch.headSha === setupBranch.headSha)
        )
          throw new CommandError(
            "conflict",
            "Configuration was confirmed. Check its result before starting another inspection.",
          );
      }
      await updateInspection(projectID, id, ACTIVE_STATES, {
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
          ${projectTable.setupState}->'inspection'->>'state' = 'inspecting'
          OR (
            COALESCE(${projectTable.setupReadiness}->'configuration'->>'state', '') <> 'ready'
            AND ${projectTable.setupState}->'inspection'->>'state' IN ('confirmed', 'complete')
          )
        )`,
      );
    for (const row of rows) {
      const entry = parseSetupState(row.setupState).current;
      if (!entry) continue;
      if (
        (entry.state === "confirmed" || entry.state === "complete") &&
        row.setupReadiness?.["configuration"]?.state !== "ready"
      ) {
        await input.ready(row.id, entry.createdBy);
      } else if (entry.state === "inspecting" && !executions.has(entry.id)) {
        await createUsageJournal(input.database).abandon(`setup:${entry.id}`);
        await updateInspection(row.id, entry.id, ["inspecting"], {
          state: "failed",
          failure: "Inspection was interrupted. Retry explicitly; source is unchanged.",
          completedAt: new Date().toISOString(),
        });
      }
    }
  }

  return {
    start,
    view,
    confirm,
    stop,
    settle: async () => {
      await Promise.allSettled([...executions.values()]);
    },
    recover,
  };
}
