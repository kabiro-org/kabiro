import { eq, sql as expression } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { auditEvent, project as projectTable } from "#db/schema";
import {
  type SetupInspectionOutput,
  setupFeedbackKey,
  setupInspectionCommand,
  setupInspectionOutput,
  setupInspectionView,
} from "#domain/project";
import { SystemContractError } from "#domain/system-contract";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { SubstrateProjectTemplateError } from "#runtime-kubernetes/substrate-project-template";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import { createAccessController } from "../access/api";
import { projectAuthorityIn } from "../access/authority";
import { assertInstallationAdmittingIn } from "../installation/maintenance";
import { createUsageJournal } from "../usage/api";
import { recordedMastraUsage } from "../usage/record-mastra";
import {
  configurationPath,
  requiredConfiguration,
  SetupConfigurationError,
  setupConfigurationFeedback,
  setupInspectionTimeoutMS,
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

function readableSetupSource(path: string, isReadableCodePath: (path: string) => boolean) {
  const parts = path.split("/");
  if (parts.some((part) => /^\.env(?:$|\.)/i.test(part))) return false;
  if (isReadableCodePath(path) || configurationPath(path)) return true;
  return (
    /^(?:Dockerfile(?:\.[A-Za-z0-9._-]+)?|[A-Za-z0-9][A-Za-z0-9._-]*\.Dockerfile)$/i.test(
      parts.at(-1) ?? "",
    ) &&
    !parts.some((part) => /secret|credential|private[-_]?key/i.test(part)) &&
    isReadableCodePath(`${path}.sh`)
  );
}

function formatInspectionFailure(cause: unknown, signal: AbortSignal | undefined): string {
  const timedOut =
    (signal?.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError") ||
    (cause instanceof Error && cause.name === "TimeoutError");
  if (timedOut)
    return "Inspection timed out. Previous answers and source are unchanged. Retry explicitly when ready.";
  if (cause instanceof Error && cause.message === "Inspection model was not admitted")
    return "No planning model is connected. Ask a Kabiro administrator to connect one in Settings, then retry.";
  if (cause instanceof SetupConfigurationError) return cause.recovery;
  if (cause instanceof SystemContractError && cause.message.trim())
    return `Proposed System Contract was invalid (${cause.message}). Previous answers and source are unchanged; retry when ready.`;
  if (cause instanceof SubstrateProjectTemplateError && cause.message.trim())
    return `Proposed ActorTemplate was invalid (${cause.message}). Previous answers and source are unchanged; retry when ready.`;
  if (cause instanceof CommandError && cause.message.trim())
    return plainErrorMessage(cause.message, cause.reason);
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
  ) {
    const run = async (runner: InspectionDb) => {
      const [row] = await runner
        .select({ setupState: projectTable.setupState })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .for("no key update");
      if (!row) return;
      const parsed = parseSetupState(row.setupState);
      const now = new Date().toISOString();
      let changed = false;
      const next = parsed.inspections.map((entry) => {
        if (entry.id !== id || !fromStates.includes(entry.state)) return entry;
        changed = true;
        return { ...entry, ...patch, updatedAt: now };
      });
      if (!changed) return;
      await runner
        .update(projectTable)
        .set({ setupState: { ...parsed.raw, inspections: next.slice(-MAX_RETAINED_INSPECTIONS) } })
        .where(eq(projectTable.id, projectID));
      await notifyInvalidation(runner, { projectId: projectID, scope: "lifecycle" });
    };
    if (tx) await run(tx);
    else await sql.begin((transaction) => run(drizzleTransaction(transaction)));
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
      const head = await input.forge.getDefaultBranch(current.repository);
      await input.forge.ensureDefaultBranchProtection(current.repository, current.branch, false);
      if (record.state === "proposal" && head.headSha !== record.sourceCommit)
        throw new CommandError(
          "conflict",
          "Source changed. Inspect its current configuration again before confirming",
        );
      await sql.begin(async (transaction) => {
        const tx = drizzleTransaction(transaction);
        await tx
          .insert(auditEvent)
          .values({
            id: crypto.randomUUID(),
            kind: "projects.setup_confirmation",
            scopeType: "project",
            scopeId: projectID,
            dedupeKey: `projects.setup_confirmation:${id}`,
            actorId: userID,
            payload: { inspectionId: id },
          })
          .onConflictDoNothing({ target: auditEvent.dedupeKey });
        await updateInspection(projectID, id, ["proposal"], { state: "confirming" }, tx);
      });
      const branchName = `kabiro/setup-${id}`;
      const commit = await input.forge.applySetupFiles({
        repository: current.repository,
        branch: branchName,
        baseCommit: record.sourceCommit,
        files: output.files,
        proposalID: id,
      });
      await access.requireProject(userID, projectID, true);
      const observed = await input.forge.getDefaultBranch(current.repository);
      if (observed.headSha !== record.sourceCommit && observed.headSha !== commit)
        throw new CommandError("conflict", "Main branch changed; confirmed files were not merged");
      if (observed.headSha !== commit) {
        const hasWorkflow = output.files.some(
          (f) => f.path === ".forgejo/workflows/kabiro-verification.yml",
        );
        await mergeConfirmedPR(
          current.repository,
          current.branch,
          branchName,
          record.sourceCommit,
          commit,
          hasWorkflow,
        );
      }
      await input.forge.protectSetupWorkflow(current.repository, current.branch);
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
      const files = await input.forge.listFiles(current.repository, record.sourceCommit);
      const existing = files.map((file) => file.path);
      const availablePaths = files
        .filter((f) => f.size <= 64_000 && readableSetupSource(f.path, input.isReadableCodePath))
        .map((f) => f.path);
      const available = new Set(availablePaths);
      if (!record.modelId) throw new Error("Inspection model was not admitted");
      const connection = await input.connection({
        connectionID: record.connectionId,
        connectionVersion: record.connectionVersion,
      });
      signal = AbortSignal.any([abort.signal, AbortSignal.timeout(setupInspectionTimeoutMS)]);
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
        read: async (path) => {
          if (!available.has(path)) throw new Error("Source is not available for setup inspection");
          await access.requireProject(record.createdBy, record.projectId, true);
          const row = (await readInspections(record.projectId)).find((e) => e.id === record.id);
          if (row?.state !== "inspecting") throw new Error("Inspection was stopped");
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
        failure: formatInspectionFailure(cause, signal),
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
    await loadProject(projectID, userID);
    const record = (await readInspections(projectID)).find((e) => e.id === id);
    if (!record) throw new CommandError("not-found", "Inspection not found");
    if (record.state === "confirming")
      throw new CommandError(
        "conflict",
        "Configuration was confirmed. Check its result before starting another inspection.",
      );
    if (record.state === "inspecting" || record.state === "proposal") {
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
      .select({ id: projectTable.id, setupState: projectTable.setupState })
      .from(projectTable)
      .where(
        expression`EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(${projectTable.setupState}->'inspections', '[]'::jsonb)) AS item
          WHERE item->>'state' IN ('confirmed', 'complete', 'inspecting')
        )`,
      );
    for (const row of rows) {
      for (const entry of parseSetupState(row.setupState).inspections) {
        if (entry.state === "confirmed" || entry.state === "complete") {
          await input.ready(row.id, entry.createdBy);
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
