import { and, desc, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  notifyPersonalWorkspaceInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { project as projectTable, ticket, workspace, workspaceCodingSession } from "#db/schema";
import { type CodingAdmission, codingAdmissionInput } from "#domain/agent-execution";
import { contextItemInput } from "#domain/conversation";
import { canonicalRequirementContent, countAcceptanceCriteria } from "#domain/requirement";
import {
  connectOpenCodeBrowser,
  createAttemptOpenCodeClient,
  type createBuildBrowserController,
  createOpenCodeSessions,
  createWorkspaceDispatch,
  projectOpenCodeSession,
} from "../../agents/agent/api";
import {
  type AgentMessage,
  type AgentTodoItem,
  sliceIncrementalMessages,
} from "../../agents/agent/contracts";
import { extractOpenCodeTodos } from "../../agents/agent/message-projection";
import type { createModelsController } from "../../agents/models/api";
import {
  createSkillController,
  nativeInputSkills,
  nativeSkillManifest,
} from "../../agents/skills/api";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { admitTokenUsageIn, prepareOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { sha256Hex } from "../delivery/provenance";
import {
  createKeyedQueue,
  createLiveTTLCache,
  withRuntimeSingleflight,
} from "../../shared/singleflight";
import { readWorkspaceCompute } from "../runtime/actor-lifecycle";
import type { RuntimeHub } from "../runtime/api";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingPendingForm,
  PersonalCodingView,
} from "./contracts";
import { createPersonalGit } from "./personal-git";

export type { PersonalCodingView } from "./contracts";

const ALLOWED_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const formBase = { sessionId: z.string().min(1).optional(), formID: z.string().min(1) };
const nativeConfigQueue = createKeyedQueue();

export const personalCodingPromptInput = z.strictObject({
  text: z.string().trim().min(1).max(32_000),
  mode: z.enum(["build", "plan"]).default("build"),
  reasoning: z.enum(["low", "medium", "high"]).optional(),
  modelId: z.string().trim().min(1).max(200).optional(),
  files: z.array(z.string().trim().min(1).max(400)).max(8).optional(),
  contextItems: z.array(contextItemInput).max(6).optional(),
  images: z
    .array(
      z.strictObject({
        dataUrl: z
          .string()
          .min(1)
          .max(500_000)
          .regex(
            ALLOWED_IMAGE_DATA_URL,
            "Only PNG, JPEG, WebP, or GIF base64 image data URLs are allowed",
          ),
        name: z.string().trim().min(1).max(120).optional(),
      }),
    )
    .max(4)
    .refine(
      (imgs) => imgs.reduce((sum, img) => sum + img.dataUrl.length, 0) <= 1_600_000,
      "Total image attachments must stay under 1.6 MB",
    )
    .optional(),
  sessionId: z.uuid().optional(),
  delivery: z.enum(["steer", "queue"]).optional(),
});
export const personalCodingRevertInput = z.strictObject({
  sessionId: z.uuid().optional(),
  messageId: z.string().min(1).max(200).optional(),
});
export const personalCodingRenameInput = z.strictObject({
  sessionId: z.uuid(),
  title: z.string().trim().min(1).max(120),
});
export const personalCodingDeleteInput = z.strictObject({ sessionId: z.uuid() });
export const personalCodingViewInput = z.strictObject({
  sessionId: z.uuid().optional(),
  afterMessageId: z.string().min(1).max(200).optional(),
});
export const personalCodingShipInput = z.strictObject({
  title: z.string().trim().min(1).max(180).optional(),
});
export const personalCodingFormReplyInput = z
  .object({
    ...formBase,
    answer: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
      .optional(),
    message: z.string().max(400).optional(),
  })
  .refine((v) => !(v.answer !== undefined && v.message !== undefined), {
    message: "Provide either form answers or a dismissal message, not both",
  });

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createAttemptOpenCodeClient>;
type PersonalGit = ReturnType<typeof createPersonalGit>;
type GitAction = Parameters<PersonalGit["mutate"]>[2];
type GitStatus = NonNullable<Awaited<ReturnType<typeof readGitStatus>>>;
type ViewInput = z.output<typeof personalCodingViewInput>;
type FormReplyInput = z.output<typeof personalCodingFormReplyInput>;

export type ShippedWorkspaceRecord = {
  projectID: string;
  userID: string;
  title: string;
  branch: string;
  baseSha: string;
  commitSha: string;
  ticketId: string;
  canonicalSpec: string;
};

const NO_MODEL_ERR =
  "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.";
const INJECTED_CONTEXT_RE =
  /^(?:Context files:\n(?:- @[^\n]+\n?)+(?:\n\n)?|Referenced project context:\n(?:- \[[^\n]+\n?)+(?:\n\n)?)+/;
const SESSION_COLS = {
  id: workspaceCodingSession.id,
  offlineTitle: workspaceCodingSession.offlineTitle,
  opencodeSessionId: workspaceCodingSession.opencodeSessionId,
  admission: workspaceCodingSession.admission,
  updatedAt: workspaceCodingSession.updatedAt,
};

const sig = (ms: number) => ({ signal: AbortSignal.timeout(ms) });
const errMsg = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const allow = (action: string) => ({ action, resource: "*", effect: "allow" as const });
const stripInjectedContext = (raw: string) => raw.replace(INJECTED_CONTEXT_RE, "").trim() || raw;
type NativeSessionView = Awaited<ReturnType<ReturnType<typeof createOpenCodeSessions>["read"]>>;
const nonEmptyTodos = (todos: AgentTodoItem[]) => (todos.length ? todos : undefined);
function projectPersonalSession(snapshot: NativeSessionView | null | undefined) {
  if (!snapshot)
    return {
      state: "unavailable" as const,
      messages: [] as AgentMessage[],
      todos: [] as AgentTodoItem[],
      checkpoint: null,
      contextTokens: null as number | null,
      pendingForm: null,
      error: null as string | null,
    };
  const projected = projectOpenCodeSession(snapshot.page, {
    limit: 50,
    includeReasoning: true,
    stripUserPrefix: stripInjectedContext,
  });
  return {
    ...projected,
    todos: extractOpenCodeTodos(snapshot.page),
    state: snapshot.state,
    checkpoint: snapshot.page.data.find((m) => m.type === "user")?.id ?? null,
    pendingForm: projectPendingForm(snapshot.forms),
    error:
      snapshot.outcome.state === "failed"
        ? errMsg(snapshot.outcome.error, "Coding agent execution failed")
        : null,
  };
}

export const sessionPermissionsForMode = (mode: "build" | "plan") =>
  mode === "plan"
    ? [
        ...["read", "glob", "grep", "list", "question"].map(allow),
        { action: "*", resource: "*", effect: "deny" as const },
      ]
    : [allow("*")];

export const offlineWorkspaceState = (state: string | null) =>
  state === "starting" || state === "ready"
    ? ("waking" as const)
    : state === "failed"
      ? ("failed" as const)
      : ("stopped" as const);

export const parseDirtyFiles = (
  files: ReadonlyArray<{
    path: string;
    status: string;
    additions?: number | undefined;
    deletions?: number | undefined;
  }>,
): PersonalCodingDirtyFile[] =>
  files.slice(0, 80).map(({ path, status: s, additions, deletions }) => ({
    path,
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    status: s.includes("?")
      ? "untracked"
      : s.includes("A")
        ? "added"
        : s.includes("D")
          ? "deleted"
          : "modified",
  }));

async function readGitStatus(git: PersonalGit, wsID: string, userID: string) {
  const raw = await git.read(wsID, userID).catch(() => null);
  return raw && "files" in raw ? raw : null;
}

const mutateGit = (
  git: PersonalGit,
  wsID: string,
  userID: string,
  action: GitAction,
  payload?: Record<string, unknown>,
) =>
  git.mutate(wsID, userID, action, {
    commandID: crypto.randomUUID(),
    skipEnrich: true,
    ...payload,
  });

export function projectPendingForm(
  forms: Awaited<ReturnType<OpenCodeClient["session"]["form"]["list"]>>,
): PersonalCodingPendingForm | null {
  for (const form of forms) {
    const fields = form.fields
      .filter((f) => f.type !== "external" && !f.hidden)
      .map((f): PersonalCodingFormField => {
        const out = { ...(f as unknown as PersonalCodingFormField) };
        if (
          (f.type === "number" || f.type === "integer") &&
          !(typeof f.default === "number" && Number.isFinite(f.default))
        )
          delete out.default;
        return out;
      });
    if (fields.length) return { id: form.id, sessionId: form.sessionID, title: form.title, fields };
  }
  return null;
}

function resolveBaseSha(status: GitStatus, commitSha: string): string {
  if (status.files.length > 0 && status.head && status.head !== commitSha) return status.head;
  if (status.baseSha && status.baseSha !== commitSha) return status.baseSha;
  return (
    status.commits?.findLast((c) => c.sha && c.sha !== commitSha)?.sha ?? status.head ?? commitSha
  );
}

export async function shipWorkspaceToReview(
  database: Database,
  git: PersonalGit,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    requestedTitle?: string | undefined;
  },
  persist?: (record: ShippedWorkspaceRecord) => Promise<void>,
): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
  const { userID, workspaceID, projectID, requestedTitle } = params;
  const status = await readGitStatus(git, workspaceID, userID);
  if (!status) throw new CommandError("unavailable", "Could not read Git status from workspace.");
  const onDefault =
    !status.branch || [status.defaultBranch, "main", "master"].includes(status.branch);
  if (!status.files.length && (onDefault || !(status.commits?.length ?? 0)))
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  const names = status.files
    .slice(0, 2)
    .map((c) => c.path)
    .join(", ");
  const title =
    requestedTitle?.trim() || `Workspace: update ${names || status.branch}`.slice(0, 180);
  const headOpt = status.head ? { expectedHead: status.head } : {};
  const gitOp = (action: GitAction, payload?: Record<string, unknown>) =>
    mutateGit(git, workspaceID, userID, action, payload);
  const branch = `kabiro/change-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await gitOp("branch-create", { targetBranch: branch, ...headOpt });
  let committedHead = status.head;
  if (status.files.length) {
    await gitOp("stage", headOpt);
    const committed = (await gitOp("commit", { message: title, ...headOpt })) as
      | { head?: string }
      | undefined;
    committedHead =
      committed?.head || (await readGitStatus(git, workspaceID, userID))?.head || status.head;
  }
  const commitSha = committedHead || "0".repeat(40);
  await gitOp("push", committedHead ? { expectedHead: committedHead } : {});
  const changed = status.files.slice(0, 30).map((c) => c.path);
  const canonicalSpec = canonicalRequirementContent({
    summary: [
      `${title} — shipped directly from Workspace live workspace on branch \`${branch}\`.`,
      ...(changed.length ? ["", "Changed files:", ...changed.map((f) => `- \`${f}\``)] : []),
    ].join("\n"),
    acceptanceCriteria: [
      changed.length
        ? `All ${status.files.length} workspace file change(s) (${changed.slice(0, 3).join(", ")}${status.files.length > 3 ? ", …" : ""}) are committed on branch ${branch} and pass Verification checks.`
        : `All commits on branch ${branch} pass Verification checks and Candidate Review.`,
      "Candidate Review confirms the changes match the intended workspace update without unintended regressions.",
    ],
    nonGoals: [],
  });
  const ticketId = crypto.randomUUID();
  const record: ShippedWorkspaceRecord = {
    projectID,
    userID,
    title,
    branch,
    baseSha: resolveBaseSha(status, commitSha),
    commitSha,
    ticketId,
    canonicalSpec,
  };
  if (persist) {
    await persist(record);
  } else {
    await database.db.transaction(async (tx) => {
      const [proj] = await tx
        .select({ slug: projectTable.slug })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .limit(1);
      const now = new Date();
      await tx.insert(ticket).values({
        id: ticketId,
        projectId: projectID,
        title,
        description: `Live Workspace change on branch \`${branch}\` (${proj?.slug ?? "project"}).`,
        currentContent: canonicalSpec,
        criteriaCount: countAcceptanceCriteria(canonicalSpec),
        state: "in-progress",
        requirementApprovedAt: now,
        requirementApprovedBy: userID,
        requirementDigest: sha256Hex(canonicalSpec),
        lastExecutionReceipt: {
          runId: ticketId,
          kind: "personal",
          commitSha,
          userId: userID,
          modelId: null,
          provider: null,
          connectionId: null,
          connectionLabel: null,
          skillRevisionIds: [],
          completedAt: now.toISOString(),
        },
        branchName: branch,
        baseSha: record.baseSha,
        headSha: commitSha,
        codingStoppedAt: null,
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
      });
      await notifyInvalidation(tx, [
        ...ticketInvalidationEvents({
          projectId: projectID,
          ticketId,
          planning: true,
          conversation: true,
        }),
        ...changeInvalidationEvents({ projectId: projectID, changeId: ticketId, ticketId }),
        { projectId: projectID, scope: "review", resourceId: ticketId },
        { projectId: projectID, scope: "system" },
      ]);
    });
  }
  return { ticketId, changeId: ticketId, branch, commitSha };
}

function composeCodingPromptText(input: z.output<typeof personalCodingPromptInput>): string {
  const uniqueFiles = [
    ...new Set([
      ...(input.files ?? []),
      ...(input.contextItems ?? []).filter((c) => c.kind === "file").map((c) => c.id),
    ]),
  ];
  const otherContext = (input.contextItems ?? []).filter((c) => c.kind !== "file");
  const sections: string[] = [];
  if (uniqueFiles.length)
    sections.push(
      `Context files:\n${uniqueFiles
        .map((f) => {
          const lines = input.contextItems?.find((c) => c.kind === "file" && c.id === f)?.meta?.[
            "lines"
          ];
          return `- @${f}${lines ? ` (lines ${lines})` : ""}`;
        })
        .join("\n")}`,
    );
  if (otherContext.length)
    sections.push(
      `Referenced project context:\n${otherContext
        .map((c) => `- [${c.kind}] ${c.label}${c.subtitle ? ` (${c.subtitle})` : ""} (id: ${c.id})`)
        .join("\n")}`,
    );
  return sections.length ? `${sections.join("\n\n")}\n\n${input.text}` : input.text;
}

const withOptimisticUserMessage = (
  view: PersonalCodingView,
  id: string,
  text: string,
  extra?: Partial<PersonalCodingView>,
): PersonalCodingView => ({
  ...view,
  state: "working",
  ...extra,
  messages: view.messages.some((m) => m.id === id)
    ? view.messages
    : [...view.messages, { id, role: "user", text, at: Date.now() }],
});

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation"> &
    Partial<Pick<RuntimeHub, "onConnectivityChange">>,
  models: ReturnType<typeof createModelsController>,
  git: PersonalGit = createPersonalGit(database, hub),
  sharedSessions?: ReturnType<typeof createOpenCodeSessions>,
  onShipped?: (ticketID: string) => void,
  browser?: Pick<ReturnType<typeof createBuildBrowserController>, "prepare" | "closeTurn">,
) {
  const { db } = database;
  const sess = workspaceCodingSession;
  const clientFor = (attemptID: string) => createAttemptOpenCodeClient(hub, attemptID);
  const ownsSessions = !sharedSessions;
  const nativeSessions = sharedSessions ?? createOpenCodeSessions(clientFor);
  const dispatchWorkspace = createWorkspaceDispatch(database, hub, nativeSessions);
  const skills = createSkillController(database);
  const browserWorkspaces = new Set<string>();
  const connectedBrowserActors = new Map<string, string | null>();
  const removeBrowser = (workspaceID: string) =>
    clientFor(workspaceID)
      .experimental.mcp.remove({ server: "kabiro_browser" }, sig(5_000))
      .catch((cause) => {
        if (
          cause &&
          typeof cause === "object" &&
          "_tag" in cause &&
          cause._tag === "McpServerNotFoundError"
        )
          return;
        reportFailure("Personal Coding browser registration cleanup")(cause);
      });
  const closeWorkspaceBrowser = async (workspaceID: string) => {
    connectedBrowserActors.delete(workspaceID);
    await removeBrowser(workspaceID);
    await browser?.closeTurn(workspaceID).catch(reportFailure("Personal Coding browser cleanup"));
    browserWorkspaces.delete(workspaceID);
  };
  const closeIdleBrowser = (workspaceID: string, force = false) =>
    withRuntimeSingleflight(`personal-browser:${workspaceID}`, async () => {
      if (!browser || (!force && (await loadSessions(workspaceID)).some((s) => s.admission)))
        return;
      await closeWorkspaceBrowser(workspaceID);
    });
  const observing = new AbortController();
  let closed = false;
  const newId = (p: "ses" | "msg") => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
  const opKey = (id: string, promptId: string) => `personal:${id}:${promptId}`;
  const inputID = (admission: CodingAdmission) => `msg_kabiro_${admission.id.replaceAll("-", "")}`;
  const resolveWs = async (workspaceID: string, userID: string) => {
    const r = await resolveAuthorizedWorkspaceIn(
      db,
      { workspaceID, userID },
      { kind: "personal", notFoundMessage: "Personal workspace not found" },
    );
    const compute =
      hub.connected(r.workspaceID) || !r.attemptReadable
        ? null
        : await readWorkspaceCompute(db, r.workspaceID, undefined, observing.signal);
    return {
      userID,
      workspaceID: r.workspaceID,
      projectID: r.projectID,
      attemptID: r.attemptID,
      workspaceActorUID: r.workspaceActorUID,
      computeState: compute?.state ?? null,
    };
  };
  type Target = Awaited<ReturnType<typeof resolveWs>>;
  const prepareBrowser = (t: Target, client: OpenCodeClient) =>
    withRuntimeSingleflight(`personal-browser:${t.workspaceID}`, async () => {
      if (!browser || closed) return;
      browserWorkspaces.add(t.workspaceID);
      let connecting = false;
      try {
        const grant = await browser.prepare(t.workspaceID);
        if (closed) return void (await closeWorkspaceBrowser(t.workspaceID));
        if (
          connectedBrowserActors.has(t.workspaceID) &&
          connectedBrowserActors.get(t.workspaceID) === t.workspaceActorUID
        )
          return;
        connecting = true;
        await connectOpenCodeBrowser(client, grant.runtimeEndpoint, grant.runtimeBearer);
        if (closed) await closeWorkspaceBrowser(t.workspaceID);
        else {
          browserWorkspaces.add(t.workspaceID);
          connectedBrowserActors.set(t.workspaceID, t.workspaceActorUID);
        }
      } catch (cause) {
        reportFailure("Personal Coding browser connection")(cause);
        if (connecting) {
          connectedBrowserActors.delete(t.workspaceID);
          await removeBrowser(t.workspaceID);
        }
        if (closed) await closeWorkspaceBrowser(t.workspaceID);
      }
    });
  const isReady = (t: Target, _strict = true): t is Target & { attemptID: string } =>
    Boolean(t.attemptID && hub.connected(t.attemptID));
  const requireReady = async (wsID: string, userID: string, msg: string, strict = true) => {
    const target = await resolveWs(wsID, userID);
    if (!isReady(target, strict)) throw new CommandError("unavailable", msg);
    return target;
  };
  const loadSessions = (wsID: string, exactId?: string, executor: DbExecutor = db) =>
    executor
      .select(SESSION_COLS)
      .from(sess)
      .where(
        exactId
          ? and(eq(sess.workspaceId, wsID), eq(sess.id, exactId))
          : eq(sess.workspaceId, wsID),
      )
      .orderBy(desc(sess.updatedAt));
  const requireSession = async (wsID: string, id?: string) => {
    const s = (await loadSessions(wsID, id))[0];
    if (!s) throw new CommandError("not-found", "Coding session not found.");
    return s;
  };
  const pick = <T extends { id: string; opencodeSessionId: string }>(
    rows: readonly T[],
    id?: string,
    matchOC = false,
  ) =>
    !id
      ? rows[0]
      : (rows.find((s) => s.id === id || (matchOC && s.opencodeSessionId === id)) ?? rows[0]);
  const updateSession = (id: string, values: Partial<typeof sess.$inferInsert>) =>
    db
      .update(sess)
      .set({ ...values, updatedAt: query`now()` })
      .where(eq(sess.id, id));
  const admitSession = (
    wsID: string,
    values: typeof sess.$inferInsert & { id: string; admission: CodingAdmission },
    existing: boolean,
  ) =>
    db.transaction(async (tx) => {
      await tx.update(workspace).set({ updatedAt: query`now()` }).where(eq(workspace.id, wsID));
      const sessions = await loadSessions(wsID, undefined, tx);
      const next = values.admission;
      if (
        next &&
        sessions.some(
          (session) =>
            session.admission &&
            (session.admission.subagentModelId ?? session.admission.modelId) !==
              (next.subagentModelId ?? next.modelId),
        )
      )
        throw new CommandError(
          "conflict",
          "Stop the active coding sessions before changing the fast model.",
        );
      if (existing)
        await tx
          .update(sess)
          .set({ admission: next, updatedAt: query`now()` })
          .where(eq(sess.id, values.id));
      else await tx.insert(sess).values(values);
    });
  const configureSubagents = (
    t: Target,
    rowID: string,
    admission: CodingAdmission,
    client: OpenCodeClient,
  ) =>
    nativeConfigQueue.run(t.workspaceID, async () => {
      const [current] = await loadSessions(t.workspaceID, rowID);
      if (current?.admission?.id !== admission.id)
        throw new CommandError("conflict", "Coding admission was revoked before dispatch");
      if (admission.subagentModelId)
        await client.experimental.config
          .update(
            {
              agents: {
                explore: { model: `kabiro/${admission.subagentModelId}` },
                general: { model: `kabiro/${admission.subagentModelId}` },
              },
            },
            sig(5_000),
          )
          .catch(reportFailure("Personal Coding subagent config update unavailable"));
      const [claimed] = await db
        .update(sess)
        .set({ updatedAt: query`now()` })
        .where(and(eq(sess.id, rowID), eq(query<string>`${sess.admission}->>'id'`, admission.id)))
        .returning({ id: sess.id });
      if (!claimed)
        throw new CommandError("conflict", "Coding admission was revoked before dispatch");
    });
  const notifyCoding = (t: Target, includeSystem = false) =>
    notifyInvalidation(db, [
      ...(includeSystem ? [{ projectId: t.projectID, scope: "system" as const }] : []),
      {
        projectId: t.projectID,
        scope: "personal-coding",
        resourceId: t.workspaceID,
        audience: t.userID,
      },
    ]);
  const resolveBuildModel = async (projectID: string, userID: string) => {
    const model = await models.resolveRole("build", db, { projectID, userID, personal: true });
    const { modelConnection } = model;
    if (!modelConnection) throw new CommandError("unavailable", NO_MODEL_ERR);
    return { ...model, modelConnection };
  };
  async function resolveThreadModel(
    t: Target & { attemptID: string },
    session: Awaited<ReturnType<typeof loadSessions>>[number] | undefined,
    fallback: Awaited<ReturnType<typeof resolveBuildModel>>,
    selected?: string,
  ) {
    const { models: approved } = await models.get(db);
    if (
      (selected && !approved.includes(selected)) ||
      (fallback.subagentModelId && !approved.includes(fallback.subagentModelId))
    )
      throw new CommandError("conflict", "Choose a model from the approved catalogue");
    const current =
      session?.admission?.modelId ??
      (session
        ? await nativeSessions.get(t.attemptID, session.opencodeSessionId).then(
            (s) => s.model?.id,
            () => undefined,
          )
        : undefined);
    const modelId =
      selected ?? (current && approved.includes(current) ? current : fallback.modelId);
    if (!approved.includes(modelId))
      throw new CommandError("conflict", "Choose a model from the approved catalogue");
    return {
      modelId,
      modelConnection: await models.resolveConnectionForModel(
        db,
        modelId,
        modelId === session?.admission?.modelId
          ? (session.admission.modelConnection ?? fallback.modelConnection)
          : fallback.modelConnection,
      ),
    };
  }

  const gitStatusCache = createLiveTTLCache<Awaited<ReturnType<typeof readGitStatus>>>();
  const nativeListCache = createLiveTTLCache<Awaited<ReturnType<typeof nativeSessions.list>>>();
  const modelMetaCache = createLiveTTLCache<{
    availableModels: readonly string[];
    personalModelId: string | null;
  }>();
  const cachedGitStatus = (workspaceID: string, userID: string, watching: boolean) =>
    gitStatusCache.get(
      workspaceID,
      watching ? 2_500 : 800,
      () => readGitStatus(git, workspaceID, userID),
      (res) => res === null,
    );
  const cachedNativeList = (attemptID: string) =>
    nativeListCache.get(attemptID, 5_000, () => nativeSessions.list(attemptID).catch(() => []));
  const cachedModelMeta = (projectID: string, userID: string) =>
    modelMetaCache.get(`${projectID}:${userID}`, 5_000, async () => {
      const [catalogue, personalModel] = await Promise.all([
        models.get(db),
        models.resolveRole("build", db, { projectID, userID, personal: true }).catch(() => null),
      ]);
      return {
        availableModels: catalogue.models,
        personalModelId: personalModel?.modelId ?? null,
      };
    });
  const invalidateWorkspaceCaches = (workspaceID: string, includeGit = true) => {
    nativeSessions.invalidate(workspaceID);
    nativeListCache.delete(workspaceID);
    if (includeGit) gitStatusCache.delete(workspaceID);
  };

  const readLiveWorkspaceData = async (
    t: Target,
    active: Awaited<ReturnType<typeof loadSessions>>[number] | undefined,
  ) => {
    if (!isReady(t, true)) return [null, null, null, []] as const;
    const [snapshot, fallbackActive, gitStatus, nativeList] = await Promise.all([
      active
        ? nativeSessions
            .read(
              t.attemptID,
              active.opencodeSessionId,
              active.admission ? inputID(active.admission) : undefined,
            )
            .catch(() => null)
        : null,
      active ? null : nativeSessions.active(t.attemptID).catch(() => null),
      cachedGitStatus(t.workspaceID, t.userID, Boolean(active?.admission)),
      cachedNativeList(t.attemptID),
    ]);
    return [
      snapshot,
      snapshot ? snapshot.work.activeSessions : fallbackActive,
      gitStatus,
      nativeList,
    ] as const;
  };

  async function buildView(
    t: Target,
    sessionId?: string,
    afterMessageId?: string,
  ): Promise<PersonalCodingView> {
    const sessions = await loadSessions(t.workspaceID);
    const active = pick(sessions, sessionId);
    const available = isReady(t, true);
    const [[snapshot, nativeActive, gitStatus, nativeList], modelMeta] = await Promise.all([
      readLiveWorkspaceData(t, active),
      cachedModelMeta(t.projectID, t.userID),
    ]);
    const nativeTitles = new Map(nativeList.map((s) => [s.id, s.title]));
    const live = projectPersonalSession(snapshot);
    const r = active?.admission?.codingReasoning ?? snapshot?.work.session.model?.variant;
    const sliced = sliceIncrementalMessages(live.messages, afterMessageId);
    return {
      workspaceID: t.workspaceID,
      sessionId: active?.id ?? null,
      sessionTitle: snapshot?.work.session.title ?? active?.offlineTitle ?? "",
      modelId:
        active?.admission?.modelId ??
        snapshot?.work.session.model?.id ??
        modelMeta.personalModelId ??
        null,
      availableModels: modelMeta.availableModels,
      sessions: sessions.map((s) => ({
        id: s.id,
        title: nativeTitles.get(s.opencodeSessionId) ?? (s.offlineTitle || "New session"),
        state: summaryState(s, active?.id, live.state, nativeActive),
        updatedAt: s.updatedAt.toISOString(),
      })),
      lastError: live.error,
      available,
      workspaceState: available ? "ready" : offlineWorkspaceState(t.computeState),
      state: available && !snapshot && !active?.admission ? "idle" : live.state,
      messages: sliced.messages,
      ...(sliced.incremental
        ? { incremental: true as const, afterMessageId: sliced.afterMessageId }
        : {}),
      todos: nonEmptyTodos(live.todos),
      pendingForm: live.pendingForm,
      dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
      branch: gitStatus?.branch ?? null,
      canUndoLast: Boolean(live.checkpoint),
      codingReasoning: personalCodingPromptInput.shape.reasoning.safeParse(r).data ?? null,
      contextTokens: live.contextTokens,
    };
  }

  function summaryState(
    session: Awaited<ReturnType<typeof loadSessions>>[number],
    selected: string | undefined,
    selectedState: NativeSessionView["state"],
    active: Awaited<ReturnType<ReturnType<typeof createOpenCodeSessions>["active"]>> | null,
  ) {
    if (!active) return "unavailable" as const;
    if (active[session.opencodeSessionId]) return "working" as const;
    if (selected === session.id) return selectedState;
    return "idle" as const;
  }

  const notifyAndRead = async (t: Target, sessionId?: string, includeSystem = false) => {
    invalidateWorkspaceCaches(t.workspaceID, true);
    await notifyCoding(t, includeSystem);
    return buildView(t, sessionId);
  };

  function execute(
    t: Target & { attemptID: string },
    rowID: string,
    sessionID: string,
    admission: CodingAdmission,
    dispatch?: (signal: AbortSignal) => Promise<unknown>,
    previous?: CodingAdmission | null,
  ) {
    if (browser) browserWorkspaces.add(t.workspaceID);
    return nativeSessions.dispatch(t.attemptID, sessionID, inputID(admission), {
      signal: observing.signal,
      ...(dispatch && { dispatch }),
      onNotify: () => void notifyCoding(t).catch(() => {}),
      onError: reportFailure("Personal Coding observation is unavailable"),
      onSettled: async () => {
        gitStatusCache.delete(t.workspaceID);
        await closeIdleBrowser(t.workspaceID);
      },
      release: async (rejected?: boolean) => {
        await db
          .update(sess)
          .set({ admission: rejected ? (previous ?? null) : null, updatedAt: query`now()` })
          .where(
            and(eq(sess.id, rowID), eq(query<string>`${sess.admission}->>'id'`, admission.id)),
          );
        await closeIdleBrowser(t.workspaceID);
        await notifyCoding(t, true);
        if (rejected && previous) await execute(t, rowID, sessionID, previous);
      },
    });
  }

  async function recoverWorkspace(workspaceID?: string) {
    const rows = await db
      .select({
        id: sess.id,
        workspaceID: sess.workspaceId,
        sessionID: sess.opencodeSessionId,
        admission: sess.admission,
        userID: workspace.ownerUserId,
      })
      .from(sess)
      .innerJoin(workspace, eq(workspace.id, sess.workspaceId))
      .where(
        and(
          eq(workspace.kind, "personal"),
          isNotNull(sess.admission),
          workspaceID ? eq(workspace.id, workspaceID) : undefined,
        ),
      );
    for (const row of rows) {
      if (closed || !row.userID || !row.admission) continue;
      const target = await resolveWs(row.workspaceID, row.userID);
      if (!closed && isReady(target))
        void execute(target, row.id, row.sessionID, row.admission).catch(
          reportFailure("Personal Coding recovery"),
        );
    }
  }
  const detachRecovery = nativeSessions.recoverOnReady(
    hub,
    recoverWorkspace,
    reportFailure("Personal Coding recovery"),
  );

  return {
    recover: () => recoverWorkspace(),
    async shutdown() {
      closed = true;
      detachRecovery?.();
      observing.abort();
      await Promise.all([...browserWorkspaces].map((id) => closeIdleBrowser(id, true)));
      if (ownsSessions) await nativeSessions.shutdown();
    },
    view: async (userID: string, wsID: string, options?: ViewInput) =>
      buildView(await resolveWs(wsID, userID), options?.sessionId, options?.afterMessageId),
    async prompt(userID: string, wsID: string, input: z.output<typeof personalCodingPromptInput>) {
      const t = await requireReady(
        wsID,
        userID,
        "Workspace is waking up — please retry in a moment.",
      );
      const [model, sessions, assigned] = await Promise.all([
        resolveBuildModel(t.projectID, userID),
        loadSessions(wsID),
        skills.resolveAssignment("build", db, { projectID: t.projectID, userID, personal: true }),
      ]);
      await admitTokenUsageIn(db, t.projectID);
      const existing = pick(sessions, input.sessionId);
      const { modelId, modelConnection } = await resolveThreadModel(
        t,
        existing,
        model,
        input.modelId,
      );
      const rowID = existing?.id ?? crypto.randomUUID();
      const sessionID = existing?.opencodeSessionId ?? newId("ses");
      const admission = codingAdmissionInput.parse({
        mode: input.mode,
        id: crypto.randomUUID(),
        commandId: rowID,
        kind: "build",
        userId: userID,
        modelId,
        modelConnection,
        subagentModelId: model.subagentModelId,
        subagentModelConnection: model.subagentModelConnection,
        subagentReasoning: model.subagentReasoning,
        codingReasoning:
          input.reasoning ??
          existing?.admission?.codingReasoning ??
          model.reasoning.build ??
          "medium",
        skillRevisionIds: assigned.revisionIds,
      });
      const promptID = inputID(admission);
      const clean = input.text.replace(/\s+/g, " ").trim();
      const title =
        (existing
          ? await nativeSessions.get(t.attemptID, sessionID).then(
              (s) => s.title,
              () => null,
            )
          : null) ||
        existing?.offlineTitle ||
        (clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || "Session");
      await admitSession(
        wsID,
        {
          id: rowID,
          workspaceId: wsID,
          opencodeSessionId: sessionID,
          offlineTitle: title,
          admission,
        },
        Boolean(existing),
      );
      await notifyPersonalWorkspaceInvalidation(db, { workspaceId: wsID });
      await execute(
        t,
        rowID,
        sessionID,
        admission,
        (signal) =>
          dispatchWorkspace({
            personal: true,
            mode: input.mode,
            workspaceID: t.attemptID,
            workspaceActorUID: t.workspaceActorUID,
            signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
            authorized: () => !closed && !signal.aborted,
            skillManifest: { ...nativeSkillManifest(assigned.revisions), replace: true },
            session: {
              hasSession: Boolean(existing),
              sessionID,
              title,
              modelID: admission.modelId,
              variant: admission.codingReasoning,
              permissions: sessionPermissionsForMode(input.mode),
            },
            afterEnsure: async (client) => {
              await configureSubagents(t, rowID, admission, client);
              await prepareBrowser(t, client);
            },
            usage: {
              operationID: opKey(rowID, promptID),
              projectID: t.projectID,
              userID,
              modelID: admission.modelId,
              modelConnection: admission.modelConnection,
            },
            beforePrompt: async () => {
              const row = await requireSession(wsID, rowID);
              if (row.admission?.id !== admission.id)
                throw new CommandError("conflict", "Coding admission was revoked before dispatch");
            },
            prompt: {
              sessionID,
              id: promptID,
              text: composeCodingPromptText(input),
              skills: nativeInputSkills(input.text, assigned.revisions),
              ...(input.images?.length
                ? {
                    files: input.images.map((img, i) => ({
                      uri: img.dataUrl,
                      name: img.name ?? `paste-${i + 1}.png`,
                      source: { type: "inline" as const },
                    })),
                  }
                : {}),
              delivery: input.delivery ?? "queue",
              resume: true,
            },
          }),
        existing?.admission,
      );
      return withOptimisticUserMessage(await notifyAndRead(t, rowID), promptID, input.text, {
        canUndoLast: true,
      });
    },
    async replyForm(userID: string, wsID: string, input: FormReplyInput) {
      const t = await requireReady(
        wsID,
        userID,
        `Workspace must be awake to ${input.answer !== undefined ? "answer" : "dismiss"} this question.`,
        true,
      );
      const session = pick(await loadSessions(wsID), input.sessionId, true);
      if (!session) throw new CommandError("not-found", "Coding session not found.");
      const form = clientFor(t.attemptID).session.form;
      const base = { sessionID: session.opencodeSessionId, formID: input.formID };
      if (input.answer !== undefined)
        await form.reply({ ...base, answer: input.answer }, sig(10_000));
      else
        await form.cancel(
          { ...base, ...(input.message !== undefined ? { message: input.message } : {}) },
          sig(10_000),
        );
      if (session.admission)
        await execute(t, session.id, session.opencodeSessionId, session.admission);
      return notifyAndRead(t, session.id);
    },
    async stop(userID: string, wsID: string, options?: ViewInput) {
      const t = await resolveWs(wsID, userID);
      const session = pick(await loadSessions(wsID), options?.sessionId);
      if (!session) return buildView(t);
      if (
        isReady(t, false) &&
        (await nativeSessions.interrupt(t.attemptID, session.opencodeSessionId)) === "unconfirmed"
      )
        throw new CommandError(
          "unavailable",
          "Coding agent stop is not confirmed. Its execution remains observable.",
        );
      await db.transaction(async (tx) => {
        await tx.update(workspace).set({ updatedAt: query`now()` }).where(eq(workspace.id, wsID));
        const claimed = await tx
          .update(sess)
          .set({ admission: null, updatedAt: query`now()` })
          .where(
            and(
              eq(sess.id, session.id),
              session.admission
                ? eq(query<string>`${sess.admission}->>'id'`, session.admission.id)
                : isNull(sess.admission),
            ),
          )
          .returning({ id: sess.id });
        if (!claimed.length) return;
      });
      await closeIdleBrowser(wsID);
      return notifyAndRead(t, session.id);
    },
    async reset(userID: string, wsID: string) {
      const t = await resolveWs(wsID, userID);
      const id = crypto.randomUUID();
      await db.insert(sess).values({
        id,
        workspaceId: wsID,
        opencodeSessionId: newId("ses"),
      });
      return notifyAndRead(t, id);
    },
    async revertToMessage(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRevertInput>,
    ) {
      const t = await requireReady(
        wsID,
        userID,
        `Workspace must be awake to ${input.messageId ? "revert to this checkpoint" : "undo the last turn"}.`,
      );
      const session = await requireSession(wsID, input.sessionId);
      await nativeSessions.revert(t.attemptID, session.opencodeSessionId, input.messageId);
      return notifyAndRead(t, session.id, true);
    },
    async renameSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRenameInput>,
    ) {
      const t = await requireReady(wsID, userID, "Workspace must be awake to rename this session.");
      const session = await requireSession(wsID, input.sessionId);
      await nativeSessions.rename(t.attemptID, session.opencodeSessionId, input.title);
      await updateSession(session.id, { offlineTitle: input.title });
      return notifyAndRead(t, session.id);
    },
    async deleteSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingDeleteInput>,
    ) {
      const t = await requireReady(wsID, userID, "Workspace must be awake to delete this session.");
      const session = await requireSession(wsID, input.sessionId);
      await nativeSessions.remove(t.attemptID, session.opencodeSessionId);
      await db.delete(sess).where(eq(sess.id, session.id));
      await closeIdleBrowser(wsID);
      return notifyAndRead(t);
    },
    async compactSession(userID: string, wsID: string, options?: ViewInput) {
      const t = await requireReady(
        wsID,
        userID,
        "Workspace must be awake to compact this session.",
      );
      const session = await requireSession(wsID, options?.sessionId);
      await admitTokenUsageIn(db, t.projectID);
      const model = await resolveBuildModel(t.projectID, userID);
      const { modelId, modelConnection } = await resolveThreadModel(t, session, model);
      const admission = codingAdmissionInput.parse({
        id: crypto.randomUUID(),
        commandId: session.id,
        kind: "build",
        userId: userID,
        modelId,
        modelConnection,
        subagentModelId: model.subagentModelId,
        subagentModelConnection: model.subagentModelConnection,
        subagentReasoning: model.subagentReasoning,
        skillRevisionIds: [],
      });
      await admitSession(
        wsID,
        {
          id: session.id,
          workspaceId: wsID,
          opencodeSessionId: session.opencodeSessionId,
          admission,
        },
        true,
      );
      await prepareOpenCodeUsage(database, {
        operationID: opKey(session.id, inputID(admission)),
        projectID: t.projectID,
        userID,
        modelID: admission.modelId,
        modelConnection: admission.modelConnection,
      }).catch(() => {});
      await execute(
        t,
        session.id,
        session.opencodeSessionId,
        admission,
        (signal) =>
          nativeSessions.compact(
            t.attemptID,
            session.opencodeSessionId,
            inputID(admission),
            admission.modelId,
            signal,
          ),
        session.admission,
      );
      return notifyAndRead(t, session.id);
    },
    async diffFile(userID: string, wsID: string, path: string) {
      await resolveWs(wsID, userID);
      return { path, diff: (await git.diff(wsID, userID, path)).diff };
    },
    async discard(userID: string, wsID: string, path?: string, options?: ViewInput) {
      const t = await resolveWs(wsID, userID);
      const status = await readGitStatus(git, wsID, userID);
      const items = path
        ? (status?.files.filter((i) => i.path === path) ?? [{ path, status: " M" }])
        : (status?.files ?? []);
      const staged = items
        .filter((i) => i.status[0] && i.status[0] !== " " && i.status[0] !== "?")
        .map((i) => i.path);
      if (staged.length)
        await mutateGit(git, wsID, userID, "unstage", path ? { paths: staged } : {});
      if (items.length)
        await mutateGit(git, wsID, userID, "discard", {
          paths: items.map((i) => i.path),
          ...(status?.head ? { expectedHead: status.head } : {}),
        });
      return notifyAndRead(t, options?.sessionId, true);
    },
    async shipToReview(
      userID: string,
      wsID: string,
      input?: z.output<typeof personalCodingShipInput>,
    ) {
      const t = await requireReady(wsID, userID, "Workspace must be awake to ship changes.", false);
      const shipped = await shipWorkspaceToReview(database, git, {
        userID,
        workspaceID: wsID,
        projectID: t.projectID,
        requestedTitle: input?.title,
      });
      onShipped?.(shipped.ticketId);
      return shipped;
    },
  };
}
