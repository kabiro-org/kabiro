import { eq, sql as expression } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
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
  setupQuestionRoundLimit,
  validateConfiguration,
  validateSetupProposal,
} from "./configuration";
import type { SetupInspectionInput, SetupInspectionModelConnection } from "./inspection-agent";

type InspectionProject = {
  url: string;
  branch: string;
  repository: { owner: string; name: string };
};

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
  if (cause instanceof SystemContractError && cause.message.trim().length > 0)
    return `Proposed System Contract was invalid (${cause.message}). Previous answers and source are unchanged; retry when ready.`;
  if (cause instanceof SubstrateProjectTemplateError && cause.message.trim().length > 0)
    return `Proposed ActorTemplate was invalid (${cause.message}). Previous answers and source are unchanged; retry when ready.`;
  if (cause instanceof CommandError && cause.message.trim().length > 0)
    return plainErrorMessage(cause.message, cause.reason);
  return "Inspection could not finish. Previous answers and source are unchanged; retry when ready.";
}

async function loadInspectionQuestionContext(
  db: InspectionDb,
  value: InspectionRow,
  signal: AbortSignal,
) {
  const inspections = await readProjectInspections(db, value.projectID);
  const byID = new Map(inspections.map((entry) => [entry.id, toInspectionRow(entry)]));
  const rounds: { question: string; answer: string }[][] = [];
  const seen = new Set([value.id]);
  let configurationFeedback: string | undefined;
  let previousProposal: SetupInspectionOutput | undefined;
  let questionRounds = 0;
  let child = value;
  while (child.parentID) {
    signal.throwIfAborted();
    if (seen.has(child.parentID)) throw new Error("Question context is unavailable");
    seen.add(child.parentID);
    const parent = byID.get(child.parentID);
    if (!parent || parent.projectID !== value.projectID)
      throw new Error("Question context is unavailable");
    if (child === value && parent.state === "failed")
      configurationFeedback = setupConfigurationFeedback(parent.failure);
    if (parent.state === "failed") {
      child = parent;
      continue;
    }
    const output = setupInspectionOutput.parse(parent.output);
    if (!previousProposal && output.files.length) previousProposal = output;
    if (output.questions.length && ++questionRounds > setupQuestionRoundLimit)
      throw new Error("Setup question round bound reached");
    const round =
      !output.questions.length && child.answers[setupFeedbackKey]
        ? [
            {
              question: "Requested configuration changes",
              answer: child.answers[setupFeedbackKey],
            },
          ]
        : output.questions.map((question) => ({
            question: question.question,
            answer: child.answers[question.id] ?? "",
          }));
    if (round.length) {
      // Explicit edits review a retained proposal; they are not another
      // discovery question round. The existing model-input bound still
      // covers all retained answers and the single latest draft.
      rounds.unshift(round);
    }
    child = parent;
  }
  return { confirmedAnswers: rounds.flat(), configurationFeedback, previousProposal };
}

function assertMatchingInspectionReplay(
  existing: SetupInspectionRecord,
  userID: string,
  command: { parentID?: string | undefined; answers: Record<string, string> },
) {
  const existingAnswers = existing.answers ?? {};
  const mismatched =
    existing.createdBy !== userID ||
    (existing.parentId ?? null) !== (command.parentID ?? null) ||
    Object.keys(existingAnswers).length !== Object.keys(command.answers).length ||
    Object.entries(command.answers).some(([key, value]) => existingAnswers[key] !== value);
  if (mismatched)
    throw new CommandError("conflict", "Inspection command belongs to different work");
}

function validateAndSupersedeParent(
  inspections: readonly SetupInspectionRecord[],
  projectID: string,
  headSha: string,
  command: { parentID: string; answers: Record<string, string> },
): SetupInspectionRecord[] {
  const parentRecord = inspections.find((entry) => entry.id === command.parentID);
  const parent = parentRecord ? toInspectionRow(parentRecord) : undefined;
  if (!parent || parent.projectID !== projectID || !["proposal", "failed"].includes(parent.state))
    throw new CommandError("conflict", "The setup question changed");
  // A failed inspection retained no proposal. A changed default branch is the usual
  // reason to retry, so only a proposal or open questions are bound to their commit.
  if (parent.sourceCommit !== headSha && parent.state !== "failed")
    throw new CommandError("conflict", "Source changed. Inspect the current configuration again.");
  if (parent.state === "failed") {
    if (Object.keys(command.answers).length)
      throw new CommandError("conflict", "Retry keeps the confirmed answers unchanged");
    return [...inspections];
  }
  const output = setupInspectionOutput.parse(parent.output);
  const refining = output.files.length > 0 && !output.questions.length;
  if (
    (refining && !command.answers[setupFeedbackKey]) ||
    output.questions.some((question) => !command.answers[question.id]) ||
    Object.keys(command.answers).some(
      (key) =>
        !(refining && key === setupFeedbackKey) &&
        !output.questions.some((question) => question.id === key),
    )
  ) {
    throw new CommandError(
      "conflict",
      refining
        ? "Describe the required configuration changes before continuing"
        : "Answer the current setup questions before continuing",
    );
  }
  const now = new Date().toISOString();
  return inspections.map((entry) =>
    entry.id === parent.id && entry.state === "proposal"
      ? { ...entry, state: "superseded" as const, updatedAt: now, completedAt: now }
      : entry,
  );
}

async function mergeSetupPullRequest(
  forge: ReturnType<typeof createForgejoClient>,
  params: {
    current: InspectionProject;
    branchName: string;
    sourceCommit: string;
    commit: string;
    hasVerificationWorkflow: boolean;
  },
): Promise<void> {
  const pull = await forge.ensurePullRequest({
    repository: params.current.repository,
    baseBranch: params.current.branch,
    headBranch: params.branchName,
    expectedHeadSha: params.commit,
    title: "Configure Project for Kabiro",
    body: "Exact human-confirmed Project setup. No application code changes.",
  });
  if (pull.baseSha !== params.sourceCommit)
    throw new CommandError("conflict", "Main branch changed before setup merge");
  if (params.hasVerificationWorkflow) {
    await forge.mergeInitialSetupWorkflow(
      params.current.repository,
      pull.number,
      params.commit,
      params.current.branch,
      params.sourceCommit,
    );
    return;
  }
  await forge.mergeFastForward(
    params.current.repository,
    pull.number,
    params.commit,
    params.current.branch,
  );
}

const activeSetupConfirmations = new Set<string>();
const activeSetupInspections = new Set<string>();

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
  const sql = input.database.client;
  const db = input.database.db;
  const access = input.access ?? createAccessController(input.database);
  const executions = new Map<string, Promise<void>>();
  const aborts = new Map<string, AbortController>();

  async function loadProject(projectID: string, userID: string): Promise<InspectionProject> {
    await access.requireProject(userID, projectID, true);
    const [value] = await db
      .select({ url: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!value) throw new CommandError("not-found", "Project not found");
    return {
      ...value,
      repository: input.resolveForgeSource(
        value.url,
        input.forgeURL,
        input.forgeOwner,
        input.forgePublicURL,
      ),
    };
  }

  async function view(projectID: string, userID: string) {
    await access.requireProject(userID, projectID, true);
    return loadLatestInspection(db, projectID);
  }

  async function confirm(projectID: string, userID: string, id: string) {
    const current = await loadProject(projectID, userID);
    if (activeSetupConfirmations.has(id)) {
      throw new CommandError("conflict", "Confirmation is already running");
    }
    activeSetupConfirmations.add(id);
    try {
      const value = await loadInspectionRow(db, projectID, id);
      if (
        !value ||
        value.projectID !== projectID ||
        !["proposal", "confirming", "confirmed"].includes(value.state)
      )
        throw new CommandError("conflict", "Setup proposal is unavailable");
      if (value.state === "confirmed") return view(projectID, userID);
      const output = setupInspectionOutput.parse(value.output);
      if (output.questions.length || !output.files.length)
        throw new CommandError("conflict", "Answer the remaining setup questions first");
      const head = await input.forge.getDefaultBranch(current.repository);
      await input.forge.ensureDefaultBranchProtection(current.repository, current.branch, false);
      const branchName = `kabiro/setup-${id}`;
      if (value.state === "proposal" && head.headSha !== value.sourceCommit) {
        throw new CommandError(
          "conflict",
          "Source changed. Inspect its current configuration again before confirming",
        );
      }
      await sql.begin(async (transaction) => {
        await transitionInspectionToConfirmingIn(
          drizzleTransaction(transaction),
          id,
          projectID,
          userID,
        );
      });
      const commit = await input.forge.applySetupFiles({
        repository: current.repository,
        branch: branchName,
        baseCommit: value.sourceCommit,
        files: output.files,
        proposalID: id,
      });
      await access.requireProject(userID, projectID, true);
      const observed = await input.forge.getDefaultBranch(current.repository);
      if (observed.headSha !== value.sourceCommit && observed.headSha !== commit) {
        throw new CommandError("conflict", "Main branch changed; confirmed files were not merged");
      }
      if (observed.headSha !== commit) {
        await mergeSetupPullRequest(input.forge, {
          current,
          branchName,
          sourceCommit: value.sourceCommit,
          commit,
          hasVerificationWorkflow: output.files.some(
            (file) => file.path === ".forgejo/workflows/kabiro-verification.yml",
          ),
        });
      }
      await input.forge.protectSetupWorkflow(current.repository, current.branch);
      await transitionInspectionToConfirmed(input.database, projectID, id);
      await input.ready(projectID, userID);
      return view(projectID, userID);
    } finally {
      activeSetupConfirmations.delete(id);
    }
  }

  async function inspect(value: InspectionRow): Promise<void> {
    if (activeSetupInspections.has(value.id)) return;
    activeSetupInspections.add(value.id);
    let signal: AbortSignal | undefined;
    try {
      const current = await loadProject(value.projectID, value.userID);
      const admitted = await loadInspectionRow(db, value.projectID, value.id);
      if (admitted?.state !== "inspecting") return;
      const abort = new AbortController();
      aborts.set(value.id, abort);
      const files = await input.forge.listFiles(current.repository, value.sourceCommit);
      const existing = files.map((file) => file.path);
      const availablePaths = files
        .filter(
          (file) => file.size <= 64000 && readableSetupSource(file.path, input.isReadableCodePath),
        )
        .map((file) => file.path);
      const available = new Set(availablePaths);
      if (!value.modelID) throw new Error("Inspection model was not admitted");
      const connection = await input.connection(value);
      signal = AbortSignal.any([abort.signal, AbortSignal.timeout(setupInspectionTimeoutMS)]);
      const history = await loadInspectionQuestionContext(db, value, signal);
      const output = await input.generate({
        modelID: value.modelID,
        connection,
        usageSink: recordedMastraUsage(input.database, {
          id: `setup:${value.id}`,
          projectID: value.projectID,
          userID: value.userID,
          purpose: "setup",
          provider: connection.provider ?? "openai",
          model: value.modelID,
        }),
        signal,
        answers: value.answers,
        context: history.confirmedAnswers,
        ...(history.configurationFeedback
          ? { configurationFeedback: history.configurationFeedback }
          : {}),
        ...(history.previousProposal ? { previousProposal: history.previousProposal } : {}),
        existingConfiguration: existing.filter(configurationPath),
        paths: availablePaths.slice(0, 2000),
        availablePaths,
        read: async (path) => {
          if (!available.has(path)) throw new Error("Source is not available for setup inspection");
          await access.requireProject(value.userID, value.projectID, true);
          const admittedRow = await loadInspectionRow(db, value.projectID, value.id);
          if (admittedRow?.state !== "inspecting") throw new Error("Inspection was stopped");
          return input.forge.getFile(current.repository, path, value.sourceCommit);
        },
      });
      validateSetupProposal(output, existing);
      await access.requireProject(value.userID, value.projectID, true);
      await transitionInspectionToProposal(input.database, value.projectID, value.id, output);
    } catch (cause) {
      await transitionInspectionToFailed(
        input.database,
        value.projectID,
        value.id,
        formatInspectionFailure(cause, signal),
      );
    } finally {
      aborts.delete(value.id);
      activeSetupInspections.delete(value.id);
    }
  }

  async function start(
    projectID: string,
    userID: string,
    commandID: string,
    continuation: { parentID?: string; answers?: Record<string, string> } = {},
  ) {
    const command = setupInspectionCommand.parse({ id: commandID, ...continuation });
    const current = await loadProject(projectID, userID);
    const previous = await findInspectionByID(db, commandID);
    if (previous) {
      if (
        previous.projectID !== projectID ||
        previous.userID !== userID ||
        previous.parentID !== (command.parentID ?? null) ||
        Object.keys(previous.answers).length !== Object.keys(command.answers).length ||
        Object.entries(command.answers).some(([key, value]) => previous.answers[key] !== value)
      )
        throw new CommandError("conflict", "Inspection command belongs to different work");
      return view(projectID, userID);
    }
    const head = await input.forge.getDefaultBranch(current.repository);
    const files = await input.forge.listFiles(current.repository, head.headSha);
    const complete = requiredConfiguration.every((path) =>
      files.some((file) => file.path === path),
    );
    if (complete) {
      validateConfiguration(
        await Promise.all(
          requiredConfiguration.map(async (path) => ({
            path,
            content: await input.forge.getFile(current.repository, path, head.headSha),
          })),
        ),
        files.map((file) => file.path),
      );
    }
    let replayed = false;
    await sql.begin(async (transaction) => {
      const tx = drizzleTransaction(transaction);
      const [projectRow] = await tx
        .select({ id: projectTable.id, setupState: projectTable.setupState })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .for("no key update");
      if (!projectRow) throw new CommandError("not-found", "Project not found");
      await projectAuthorityIn(transaction, userID, projectID, true);
      const parsedState = parseSetupState(projectRow.setupState);
      let inspections = parsedState.inspections;
      const existing = inspections.find((entry) => entry.id === commandID);
      if (existing) {
        assertMatchingInspectionReplay(existing, userID, command);
        replayed = true;
        return;
      }
      if (command.parentID) {
        inspections = validateAndSupersedeParent(inspections, projectID, head.headSha, {
          parentID: command.parentID,
          answers: command.answers,
        });
      }
      if (
        inspections.some((entry) =>
          (ACTIVE_INSPECTION_STATES as readonly string[]).includes(entry.state),
        )
      )
        throw new CommandError("conflict", "Continue the retained setup inspection");
      const model = complete ? undefined : await input.model(projectID, userID, transaction);
      const nextState: InspectionState = complete ? "complete" : "inspecting";
      await assertInstallationAdmittingIn(tx);
      const now = new Date().toISOString();
      const record: SetupInspectionRecord = {
        id: commandID,
        projectId: projectID,
        sourceCommit: head.headSha,
        state: nextState,
        output: null,
        failure: null,
        modelId: model?.modelID ?? null,
        connectionId: model?.connectionID ?? null,
        connectionVersion: model?.connectionVersion ?? null,
        parentId: command.parentID ?? null,
        answers: command.answers,
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
        completedAt: complete ? now : null,
      };
      await tx
        .update(projectTable)
        .set({
          setupState: {
            ...parsedState.raw,
            inspections: pruneInspections([...inspections, record]),
          },
        })
        .where(eq(projectTable.id, projectID));
    });
    if (replayed) return view(projectID, userID);
    if (complete) await input.ready(projectID, userID);
    else {
      const saved = await loadInspectionRow(db, projectID, commandID);
      if (saved) {
        const work = inspect(saved).finally(() => executions.delete(commandID));
        executions.set(commandID, work);
      }
    }
    return view(projectID, userID);
  }

  async function stop(projectID: string, userID: string, id: string) {
    await loadProject(projectID, userID);
    const value = await loadInspectionRow(db, projectID, id);
    if (!value || value.projectID !== projectID)
      throw new CommandError("not-found", "Inspection not found");
    if (["inspecting", "proposal"].includes(value.state)) {
      await transitionInspectionToSuperseded(
        input.database,
        projectID,
        id,
        ["inspecting", "proposal"],
        true,
      );
      aborts.get(id)?.abort(new DOMException("Inspection stopped", "AbortError"));
    } else if (value.state === "confirming") {
      throw new CommandError(
        "conflict",
        "Configuration was confirmed. Check its result before starting another inspection.",
      );
    }
    return view(projectID, userID);
  }

  return {
    start,
    view,
    confirm,
    stop,
    async settle() {
      await Promise.allSettled([...executions.values()]);
    },
    async recover() {
      for (const mapped of await listConfirmedOrCompleteInspections(db)) {
        await input.ready(mapped.projectID, mapped.userID);
      }
      for (const value of await listPendingInspections(db)) {
        if (activeSetupInspections.has(value.id)) continue;
        activeSetupInspections.add(value.id);
        try {
          await createUsageJournal(input.database).abandon(`setup:${value.id}`);
          await transitionInspectionToFailed(
            input.database,
            value.projectID,
            value.id,
            "Inspection was interrupted. Retry explicitly; source is unchanged.",
          );
        } finally {
          activeSetupInspections.delete(value.id);
        }
      }
    },
  };
}

type Database = ReturnType<typeof createDatabase>;
type InspectionDb = Database["db"] | ReturnType<typeof drizzleTransaction>;

const ACTIVE_INSPECTION_STATES = ["inspecting", "proposal", "confirming"] as const;
const MAX_RETAINED_INSPECTIONS = 50;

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
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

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

function pruneInspections(list: readonly SetupInspectionRecord[]): SetupInspectionRecord[] {
  if (list.length <= MAX_RETAINED_INSPECTIONS) return [...list];
  const byID = new Map(list.map((entry) => [entry.id, entry]));
  const keepIds = new Set<string>();
  const indexed = list.map((entry, index) => ({
    entry,
    index,
    time: Date.parse(entry.createdAt) || 0,
  }));
  for (const { entry } of indexed) {
    if ((ACTIVE_INSPECTION_STATES as readonly string[]).includes(entry.state))
      keepIds.add(entry.id);
  }
  for (const { entry } of [...indexed]
    .sort((a, b) => b.time - a.time || b.index - a.index)
    .slice(0, MAX_RETAINED_INSPECTIONS)) {
    keepIds.add(entry.id);
  }
  // Retain parentId ancestors of every kept inspection so question chains remain traversable.
  const queue = [...keepIds];
  while (queue.length > 0) {
    const id = queue.pop();
    const current = id ? byID.get(id) : undefined;
    const parentId = current?.parentId;
    if (parentId && byID.has(parentId) && !keepIds.has(parentId)) {
      keepIds.add(parentId);
      queue.push(parentId);
    }
  }
  return list.filter((entry) => keepIds.has(entry.id));
}

type InspectionRow = ReturnType<typeof toInspectionRow>;

function toInspectionRow(record: SetupInspectionRecord) {
  const rawVersion = record.connectionVersion;
  const connectionVersion =
    typeof rawVersion === "number"
      ? rawVersion
      : typeof rawVersion === "string" && String(rawVersion).length > 0
        ? Number(rawVersion)
        : null;
  const rawAnswers = record.answers;
  const answers =
    rawAnswers && typeof rawAnswers === "object" && !Array.isArray(rawAnswers)
      ? (rawAnswers as Record<string, string>)
      : {};
  return {
    id: record.id,
    projectID: record.projectId,
    sourceCommit: record.sourceCommit ?? "",
    state: record.state,
    output: record.output ?? null,
    failure: typeof record.failure === "string" ? record.failure : null,
    modelID: typeof record.modelId === "string" ? record.modelId : null,
    connectionID: typeof record.connectionId === "string" ? record.connectionId : null,
    connectionVersion,
    userID: typeof record.createdBy === "string" ? record.createdBy : "",
    parentID: typeof record.parentId === "string" ? record.parentId : null,
    answers,
  };
}

function toInspectionView(mapped: InspectionRow) {
  return setupInspectionView.parse({
    id: mapped.id,
    projectID: mapped.projectID,
    sourceCommit: mapped.sourceCommit,
    state: mapped.state,
    output: mapped.output,
    failure: mapped.failure,
  });
}

async function readProjectInspections(
  db: InspectionDb,
  projectID: string,
): Promise<SetupInspectionRecord[]> {
  const [row] = await db
    .select({ setupState: projectTable.setupState })
    .from(projectTable)
    .where(eq(projectTable.id, projectID));
  return parseSetupState(row?.setupState).inspections;
}

async function mutateProjectInspections(
  database: Database,
  projectID: string,
  mutate: (inspections: SetupInspectionRecord[]) => SetupInspectionRecord[] | null,
  tx?: InspectionDb,
): Promise<void> {
  const run = async (db: InspectionDb) => {
    const [row] = await db
      .select({ setupState: projectTable.setupState })
      .from(projectTable)
      .where(eq(projectTable.id, projectID))
      .for("no key update");
    if (!row) return;
    const parsed = parseSetupState(row.setupState);
    const next = mutate(parsed.inspections);
    if (!next) return;
    await db
      .update(projectTable)
      .set({
        setupState: {
          ...parsed.raw,
          inspections: pruneInspections(next),
        },
      })
      .where(eq(projectTable.id, projectID));
  };
  if (tx) await run(tx);
  else await database.client.begin((transaction) => run(drizzleTransaction(transaction)));
}

async function loadInspectionRow(
  db: InspectionDb,
  projectID: string,
  id: string,
): Promise<InspectionRow | undefined> {
  const inspections = await readProjectInspections(db, projectID);
  const found = inspections.find((entry) => entry.id === id);
  return found ? toInspectionRow(found) : undefined;
}

async function findInspectionByID(
  db: InspectionDb,
  id: string,
): Promise<InspectionRow | undefined> {
  const [row] = await db
    .select({ setupState: projectTable.setupState })
    .from(projectTable)
    .where(
      expression`EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(${projectTable.setupState}->'inspections', '[]'::jsonb)) AS item
        WHERE item->>'id' = ${id}
      )`,
    )
    .limit(1);
  if (!row) return undefined;
  const found = parseSetupState(row.setupState).inspections.find((entry) => entry.id === id);
  return found ? toInspectionRow(found) : undefined;
}

async function loadLatestInspection(db: InspectionDb, projectID: string) {
  const inspections = await readProjectInspections(db, projectID);
  let latest: SetupInspectionRecord | undefined;
  let latestTime = -Infinity;
  for (const entry of inspections) {
    const time = Date.parse(entry.createdAt) || 0;
    if (!latest || time >= latestTime) {
      latest = entry;
      latestTime = time;
    }
  }
  return latest ? toInspectionView(toInspectionRow(latest)) : null;
}

async function transitionInspectionToProposal(
  database: Database,
  projectID: string,
  id: string,
  output: SetupInspectionOutput,
) {
  await mutateProjectInspections(database, projectID, (inspections) => {
    const now = new Date().toISOString();
    let changed = false;
    const next = inspections.map((entry) => {
      if (entry.id !== id || entry.state !== "inspecting") return entry;
      changed = true;
      return { ...entry, state: "proposal" as const, output, updatedAt: now };
    });
    return changed ? next : null;
  });
}

async function transitionInspectionToFailed(
  database: Database,
  projectID: string,
  id: string,
  failure: string,
) {
  await mutateProjectInspections(database, projectID, (inspections) => {
    const now = new Date().toISOString();
    let changed = false;
    const next = inspections.map((entry) => {
      if (entry.id !== id || entry.state !== "inspecting") return entry;
      changed = true;
      return {
        ...entry,
        state: "failed" as const,
        failure,
        updatedAt: now,
        completedAt: now,
      };
    });
    return changed ? next : null;
  });
}

async function transitionInspectionToSuperseded(
  database: Database,
  projectID: string,
  id: string,
  fromStates: readonly ("inspecting" | "proposal")[],
  clearFailure = false,
) {
  await mutateProjectInspections(database, projectID, (inspections) => {
    const now = new Date().toISOString();
    let changed = false;
    const next = inspections.map((entry) => {
      if (entry.id !== id || !(fromStates as readonly string[]).includes(entry.state)) return entry;
      changed = true;
      return {
        ...entry,
        state: "superseded" as const,
        ...(clearFailure ? { failure: null } : {}),
        updatedAt: now,
        completedAt: now,
      };
    });
    return changed ? next : null;
  });
}

async function transitionInspectionToConfirmingIn(
  tx: InspectionDb,
  id: string,
  projectID: string,
  userID: string,
) {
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
  const [row] = await tx
    .select({ setupState: projectTable.setupState })
    .from(projectTable)
    .where(eq(projectTable.id, projectID))
    .for("no key update");
  if (!row) return;
  const parsed = parseSetupState(row.setupState);
  const now = new Date().toISOString();
  let changed = false;
  const next = parsed.inspections.map((entry) => {
    if (entry.id !== id || entry.state !== "proposal") return entry;
    changed = true;
    return { ...entry, state: "confirming" as const, updatedAt: now };
  });
  if (!changed) return;
  await tx
    .update(projectTable)
    .set({
      setupState: {
        ...parsed.raw,
        inspections: pruneInspections(next),
      },
    })
    .where(eq(projectTable.id, projectID));
}

async function transitionInspectionToConfirmed(database: Database, projectID: string, id: string) {
  await mutateProjectInspections(database, projectID, (inspections) => {
    const now = new Date().toISOString();
    let changed = false;
    const next = inspections.map((entry) => {
      if (entry.id !== id || entry.state !== "confirming") return entry;
      changed = true;
      return {
        ...entry,
        state: "confirmed" as const,
        failure: null,
        updatedAt: now,
        completedAt: now,
      };
    });
    return changed ? next : null;
  });
}

async function listConfirmedOrCompleteInspections(db: InspectionDb): Promise<InspectionRow[]> {
  const rows = await db
    .select({ setupState: projectTable.setupState })
    .from(projectTable)
    .where(
      expression`EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(${projectTable.setupState}->'inspections', '[]'::jsonb)) AS item
        WHERE item->>'state' IN ('confirmed', 'complete')
      )`,
    );
  return rows
    .flatMap((row) => parseSetupState(row.setupState).inspections)
    .filter((entry) => entry.state === "confirmed" || entry.state === "complete")
    .map(toInspectionRow);
}

async function listPendingInspections(
  db: InspectionDb,
): Promise<{ id: string; projectID: string }[]> {
  const rows = await db
    .select({ id: projectTable.id, setupState: projectTable.setupState })
    .from(projectTable)
    .where(
      expression`EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(${projectTable.setupState}->'inspections', '[]'::jsonb)) AS item
        WHERE item->>'state' = 'inspecting'
      )`,
    );
  return rows.flatMap((row) =>
    parseSetupState(row.setupState)
      .inspections.filter((entry) => entry.state === "inspecting")
      .map((entry) => ({ id: entry.id, projectID: row.id })),
  );
}
