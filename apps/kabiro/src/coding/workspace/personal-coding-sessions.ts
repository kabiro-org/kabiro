import type { FormField, FormInfo, FormOption } from "@opencode/client";
import { and, desc, eq, notInArray, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation, notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import {
  developmentWorkspace,
  modelSettings as modelSettingsTable,
  runtimeAttempt,
  workspaceCodingSession,
} from "#db/schema";
import { type StudioFocus, studioFocusInput } from "#domain/conversation";
import type { createOpenCodeClient } from "../../agents/agent/api";
import { codingReasoningIn, type createModelSettingsController } from "../../agents/models/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { readJsonBlob, storeJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingFormOption,
  PersonalCodingMessage,
  PersonalCodingPendingForm,
  PersonalCodingSpace,
} from "./contracts";
import type { createPersonalGit } from "./personal-git";

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type ModelSettings = ReturnType<typeof createModelSettingsController>;
type PersonalGit = ReturnType<typeof createPersonalGit>;

const personalCodingSpaceInput = z.enum(["ide", "system", "agents"]);

export const personalCodingPromptInput = z.strictObject({
  text: z.string().trim().min(1).max(32_000),
  mode: z.enum(["build", "plan"]).default("build"),
  space: personalCodingSpaceInput.optional(),
  sessionId: z.uuid().optional(),
  studioFocus: studioFocusInput.optional(),
  delivery: z.enum(["steer", "queue"]).optional(),
});
export const personalCodingViewInput = z.strictObject({
  space: personalCodingSpaceInput.optional(),
  sessionId: z.uuid().optional(),
});
export const personalCodingShipInput = z.strictObject({
  title: z.string().trim().min(1).max(180).optional(),
  space: personalCodingSpaceInput.optional(),
});
export const personalCodingFormReplyInput = z.object({
  space: personalCodingSpaceInput.optional(),
  sessionId: z.string().min(1).optional(),
  formID: z.string().min(1),
  answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])),
});
export const personalCodingFormCancelInput = z.object({
  space: personalCodingSpaceInput.optional(),
  sessionId: z.string().min(1).optional(),
  formID: z.string().min(1),
  message: z.string().max(400).optional(),
});

type RawOpenCodeMessage = {
  id: string;
  type?: string;
  role?: string;
  text?: string;
  time?: { created?: number };
  error?: { message?: string; name?: string; data?: { message?: string } };
  content?: ReadonlyArray<Record<string, unknown>>;
  parts?: ReadonlyArray<Record<string, unknown>>;
};

export const newSessionID = () => `ses_${crypto.randomUUID().replaceAll("-", "")}`;
export const newPromptID = () => `msg_${crypto.randomUUID().replaceAll("-", "")}`;

const TERMINAL_EVENT_TYPES = new Set([
  "session.idle",
  "session.failed",
  "session.error",
  "session.aborted",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);
const FORM_EVENT_TYPES = new Set(["form.created", "form.replied", "form.cancelled"]);
const PROGRESS_EVENT_TYPES = new Set([
  "message.part.updated",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.delta",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.completed",
  "session.tool.success",
  "session.tool.failed",
]);

export type WatcherScope = {
  workspaceID: string;
  projectID: string;
  userID: string;
  usageOperationID?: string | undefined;
};

const mapFormOptions = (options: ReadonlyArray<FormOption>): PersonalCodingFormOption[] =>
  options.map(({ value, label, description }) => ({
    value,
    label,
    ...(description !== undefined && { description }),
  }));

function mapFormField(field: FormField): PersonalCodingFormField | null {
  if (field.type === "external" || field.hidden) return null;
  const base = {
    key: field.key,
    ...(field.title !== undefined && { title: field.title }),
    ...(field.description !== undefined && { description: field.description }),
    ...(field.required !== undefined && { required: field.required }),
  };
  if (field.type === "string")
    return {
      ...base,
      type: "string",
      ...(field.options && { options: mapFormOptions(field.options) }),
      ...(field.default !== undefined && { default: field.default }),
      ...(field.placeholder !== undefined && { placeholder: field.placeholder }),
      ...(field.custom !== undefined && { custom: field.custom }),
    };
  if (field.type === "multiselect")
    return {
      ...base,
      type: "multiselect",
      options: mapFormOptions(field.options),
      ...(field.default !== undefined && { default: [...field.default] }),
      ...(field.custom !== undefined && { custom: field.custom }),
    };
  if (field.type === "boolean")
    return {
      ...base,
      type: "boolean",
      ...(field.default !== undefined && { default: field.default }),
    };
  return {
    ...base,
    type: field.type,
    ...(typeof field.default === "number" &&
      Number.isFinite(field.default) && { default: field.default }),
  };
}

export function mapPendingForm(form: FormInfo): PersonalCodingPendingForm | null {
  const fields = form.fields
    .map(mapFormField)
    .filter((f): f is PersonalCodingFormField => f !== null);
  return fields.length === 0
    ? null
    : { id: form.id, sessionId: form.sessionID, title: form.title, fields };
}

export async function readPendingForm(
  client: OpenCodeClient,
  opencodeSessionID: string,
): Promise<PersonalCodingPendingForm | null> {
  try {
    const forms = await client.session.form.list(
      { sessionID: opencodeSessionID },
      { signal: AbortSignal.timeout(3_000) },
    );
    return (
      forms.map(mapPendingForm).find((item): item is PersonalCodingPendingForm => item !== null) ??
      null
    );
  } catch {
    return null;
  }
}

function eventMatchesSession(event: unknown, opencodeSessionID: string): boolean {
  const data =
    event && typeof event === "object"
      ? (event as { data?: Record<string, unknown> }).data
      : undefined;
  if (!data || typeof data !== "object") return true;
  for (const candidate of [data, data["form"], data["part"]]) {
    const id =
      candidate && typeof candidate === "object"
        ? (candidate as { sessionID?: unknown }).sessionID
        : undefined;
    if (typeof id === "string") return id === opencodeSessionID;
  }
  return true;
}

const safeInvalidate = (
  database: Database,
  events: Parameters<typeof notifyInvalidation>[1],
  label: string,
) =>
  notifyInvalidation(database.client, events).catch((cause) =>
    console.warn(`personal-coding: ${label} read invalidation failed`, cause),
  );

export const notifyPersonalCoding = (
  database: Database,
  projectId: string,
  workspaceId: string,
  userId: string,
) =>
  notifyInvalidation(database.db, {
    projectId,
    scope: "personal-coding",
    resourceId: workspaceId,
    audience: userId,
  });

const notifyWatcherPersonalCoding = (database: Database, s: WatcherScope) =>
  safeInvalidate(
    database,
    {
      projectId: s.projectID,
      scope: "personal-coding",
      resourceId: s.workspaceID,
      audience: s.userID,
    },
    "personal-coding",
  );

const notifyStudioInvalidation = (database: Database, projectId: string) =>
  safeInvalidate(
    database,
    [
      { projectId, scope: "agents" },
      { projectId, scope: "system" },
    ],
    "studio",
  );

const asRecord = (v: unknown) =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function extractTool(part: Record<string, unknown>): PersonalCodingMessage["tools"][number] | null {
  const name = str(part["name"]) ?? str(part["tool"]);
  if (!name) return null;
  const stateObj = asRecord(part["state"]);
  const inputObj = asRecord(stateObj?.["input"]);
  const filePath = str(inputObj?.["filePath"]) ?? str(inputObj?.["path"]);
  return {
    name,
    status: str(stateObj?.["status"]) ?? "completed",
    ...(filePath && { title: filePath, filePath }),
  };
}

function projectMessage(
  item: RawOpenCodeMessage,
  focusByUserText: ReadonlyMap<string, StudioFocus>,
): PersonalCodingMessage | null {
  const role = item.type ?? item.role;
  if (role !== "user" && role !== "assistant") return null;
  const textParts: string[] =
    role === "user" && typeof item.text === "string" && item.text.trim() ? [item.text] : [];
  const tools: PersonalCodingMessage["tools"] = [];
  for (const part of item.content ?? item.parts ?? []) {
    if (part["type"] === "text" && typeof part["text"] === "string") textParts.push(part["text"]);
    else if (part["type"] === "tool") {
      const tool = extractTool(part);
      if (tool) tools.push(tool);
    }
  }
  const rawText = textParts.join("\n").trim();
  const err = item.error?.data?.message ?? item.error?.message ?? "";
  const text =
    role === "user"
      ? rawText.replace(/^\[Kabiro Focus:[^\]]+\]\n\n/, "").trim()
      : rawText || (err ? `Error: ${err}` : "");
  if (!text && tools.length === 0) return null;
  const focus = role === "user" ? focusByUserText.get(text) : undefined;
  return {
    id: item.id,
    role,
    text,
    ...(focus ? { studioFocus: focus } : {}),
    tools,
    createdAt: item.time?.created ?? Date.now(),
  };
}

function projectMessages(
  raw: ReadonlyArray<RawOpenCodeMessage>,
  previousCached?: readonly PersonalCodingMessage[],
): PersonalCodingMessage[] {
  const focusByUserText = new Map<string, StudioFocus>();
  for (const prev of previousCached ?? [])
    if (prev.role === "user" && prev.studioFocus)
      focusByUserText.set(prev.text.trim(), prev.studioFocus);
  return raw
    .map((item) => projectMessage(item, focusByUserText))
    .filter((m): m is PersonalCodingMessage => m !== null)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .slice(-50);
}

async function readCachedMessages(raw: unknown): Promise<PersonalCodingMessage[]> {
  const value = await readJsonBlob(raw);
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is PersonalCodingMessage => {
      const m = asRecord(item);
      return Boolean(
        m &&
          typeof m["id"] === "string" &&
          (m["role"] === "user" || m["role"] === "assistant") &&
          typeof m["text"] === "string",
      );
    })
    .slice(-50);
}

export function deriveSessionTitle(text: string, focus?: StudioFocus): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (focus?.label && clean.length > 48) return `${focus.label}: ${clean.slice(0, 36)}…`;
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || focus?.label || "Session";
}

export const parseDirtyFiles = (
  files: ReadonlyArray<{ path: string; status: string }>,
): PersonalCodingDirtyFile[] =>
  files.slice(0, 80).map(({ path, status: s }) => ({
    path,
    status: s.includes("?")
      ? "untracked"
      : s.includes("A")
        ? "added"
        : s.includes("D")
          ? "deleted"
          : "modified",
  }));

export function buildFocusPrefix(focus?: StudioFocus): string {
  if (!focus) return "";
  const detail = focus.subtitle ? `, detail="${focus.subtitle}"` : "";
  const meta = focus.meta ? `, meta=${JSON.stringify(focus.meta)}` : "";
  return `[Kabiro Focus: studio=${focus.studio}, kind=${focus.kind}, label="${focus.label}"${detail}${meta}]\n\n`;
}

export async function resolvePersonalWorkspace(
  database: Database,
  workspaceID: string,
  userID: string,
  write = false,
) {
  const [row] = await database.db
    .select({
      workspaceID: developmentWorkspace.id,
      projectID: developmentWorkspace.projectId,
      ownerID: developmentWorkspace.ownerUserId,
      attemptID: runtimeAttempt.id,
      attemptState: runtimeAttempt.state,
    })
    .from(developmentWorkspace)
    .leftJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        notInArray(runtimeAttempt.state, ["provisioning", "stopping", "stopped"]),
      ),
    )
    .where(and(eq(developmentWorkspace.id, workspaceID), eq(developmentWorkspace.kind, "personal")))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  if (!row) throw new CommandError("not-found", "Personal workspace not found");
  if (write)
    await database.client.begin((sql) =>
      projectDevelopmentAuthorityIn(sql, userID, row.projectID, true),
    );
  else await projectDevelopmentAuthorityIn(database.client, userID, row.projectID, false);
  if (row.ownerID !== userID) throw new CommandError("not-found", "Workspace not found");
  return {
    workspaceID: row.workspaceID,
    projectID: row.projectID,
    attemptID: row.attemptID,
    attemptState: row.attemptState,
  };
}

export const loadPersonalSessions = (
  database: Database,
  workspaceID: string,
  space: PersonalCodingSpace,
) =>
  database.db
    .select({
      id: workspaceCodingSession.id,
      workspaceId: workspaceCodingSession.workspaceId,
      space: workspaceCodingSession.space,
      title: workspaceCodingSession.title,
      opencodeSessionId: workspaceCodingSession.opencodeSessionId,
      state: workspaceCodingSession.state,
      lastError: workspaceCodingSession.lastError,
      lastCheckpointTree: workspaceCodingSession.lastCheckpointTree,
      updatedAt: workspaceCodingSession.updatedAt,
    })
    .from(workspaceCodingSession)
    .where(
      and(
        eq(workspaceCodingSession.workspaceId, workspaceID),
        eq(workspaceCodingSession.space, space),
      ),
    )
    .orderBy(desc(workspaceCodingSession.updatedAt))
    .limit(20);

export const loadAllPersonalSessions = (database: Database, workspaceID: string) =>
  database.db
    .select({
      id: workspaceCodingSession.id,
      space: workspaceCodingSession.space,
      title: workspaceCodingSession.title,
      state: workspaceCodingSession.state,
      updatedAt: workspaceCodingSession.updatedAt,
    })
    .from(workspaceCodingSession)
    .where(eq(workspaceCodingSession.workspaceId, workspaceID))
    .orderBy(desc(workspaceCodingSession.updatedAt))
    .limit(40);

export async function loadSessionCachedMessages(
  database: Database,
  row: { id: string; cachedMessages?: unknown },
): Promise<PersonalCodingMessage[]> {
  if ("cachedMessages" in row && row.cachedMessages !== undefined)
    return readCachedMessages(row.cachedMessages);
  const [found] = await database.db
    .select({ cachedMessages: workspaceCodingSession.cachedMessages })
    .from(workspaceCodingSession)
    .where(eq(workspaceCodingSession.id, row.id))
    .limit(1);
  return found ? readCachedMessages(found.cachedMessages) : [];
}

export async function resolveCodingModel(
  database: Database,
  modelSettings: ModelSettings,
  projectID: string,
  userID: string,
) {
  const resolved = await database.client.begin(async (sql) => {
    const modelId = await modelSettings.resolve("build", sql, {
      projectID,
      userID,
      personal: true,
    });
    const [conn] = await drizzleTransaction(sql)
      .select({
        connectionID: modelSettingsTable.connectionId,
        version: modelSettingsTable.connectionVersion,
      })
      .from(modelSettingsTable)
      .where(
        and(
          eq(modelSettingsTable.scopeType, "role_connection"),
          eq(modelSettingsTable.scopeKey, "build"),
        ),
      )
      .limit(1);
    const codingReasoning = await codingReasoningIn(sql);
    return {
      modelId,
      codingReasoning,
      modelConnection:
        conn?.connectionID && conn.version != null
          ? { connectionID: conn.connectionID, version: conn.version }
          : null,
    };
  });
  if (!resolved.modelConnection)
    throw new CommandError(
      "unavailable",
      "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.",
    );
  return { ...resolved, modelConnection: resolved.modelConnection };
}

export async function resolveOpenCodeModelID(
  client: OpenCodeClient,
  resolvedModelId: string,
): Promise<string> {
  try {
    const kabiroModels = (
      await client.model.list(undefined, { signal: AbortSignal.timeout(4_000) })
    ).data.filter((m) => m.providerID === "kabiro");
    return kabiroModels.some((m) => m.id === resolvedModelId)
      ? resolvedModelId
      : (kabiroModels[0]?.id ?? "kabiro-coding-model");
  } catch {
    return "kabiro-coding-model";
  }
}

const PLAN_MODE_PERMISSIONS = [
  ...["read", "glob", "grep", "list", "question"].map((action) => ({
    action,
    resource: "*",
    effect: "allow" as const,
  })),
  { action: "*", resource: "*", effect: "deny" as const },
];

export const sessionPermissionsForMode = (mode: "build" | "plan") =>
  mode === "plan"
    ? PLAN_MODE_PERMISSIONS
    : [{ action: "*", resource: "*", effect: "allow" as const }];

export async function ensureOpenCodeSession(
  client: OpenCodeClient,
  options: {
    sessionID: string;
    title: string;
    location: { directory: string };
    modelID: string;
    mode: "build" | "plan";
  },
) {
  const permissions = sessionPermissionsForMode(options.mode);
  try {
    await client.session.get(
      { sessionID: options.sessionID },
      { signal: AbortSignal.timeout(4_000) },
    );
    await client.session.update(
      { sessionID: options.sessionID, permissions },
      { signal: AbortSignal.timeout(4_000) },
    );
  } catch {
    await client.session.create(
      {
        id: options.sessionID,
        title: options.title,
        location: options.location,
        model: { providerID: "kabiro", id: options.modelID },
        permissions,
      },
      { signal: AbortSignal.timeout(8_000) },
    );
  }
}

async function markSessionIdle(database: Database, rowID: string, onlyWorking = false) {
  const [idled] = await database.db
    .update(workspaceCodingSession)
    .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
    .where(
      onlyWorking
        ? and(eq(workspaceCodingSession.id, rowID), eq(workspaceCodingSession.state, "working"))
        : eq(workspaceCodingSession.id, rowID),
    )
    .returning({ workspaceId: workspaceCodingSession.workspaceId });
  if (idled)
    await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: idled.workspaceId });
}

export async function syncSessionMessages(
  database: Database,
  client: OpenCodeClient,
  rowID: string,
  opencodeSessionID: string,
  cached: PersonalCodingMessage[],
  options: {
    markIdle?: boolean;
    initialCheckpoint?: string | null;
    skipIfUnchanged?: boolean;
    persist?: boolean;
  } = {},
): Promise<{ messages: PersonalCodingMessage[]; checkpoint: string | null }> {
  const fallbackCheckpoint = options.initialCheckpoint ?? null;
  try {
    const listed = await client.message.list(
      { sessionID: opencodeSessionID, limit: 80, order: "desc" },
      { signal: AbortSignal.timeout(5_000) },
    );
    const live = projectMessages(
      listed.data as unknown as ReadonlyArray<RawOpenCodeMessage>,
      cached,
    );
    const nextCached = live.length > 0 ? live : cached;
    const nextCheckpoint =
      [...nextCached].reverse().find((m) => m.role === "user")?.id ?? fallbackCheckpoint;
    const changed =
      !options.skipIfUnchanged ||
      live.length !== cached.length ||
      nextCheckpoint !== fallbackCheckpoint ||
      live.at(-1)?.text !== cached.at(-1)?.text ||
      live.at(-1)?.tools.length !== cached.at(-1)?.tools.length;
    if (
      (options.persist !== false || options.markIdle) &&
      (live.length > 0 || options.markIdle) &&
      (changed || options.markIdle)
    ) {
      const storedMessages = await storeJsonBlob("workspace-coding-messages", nextCached);
      const [updated] = await database.db
        .update(workspaceCodingSession)
        .set({
          ...(options.markIdle ? { state: "idle", activePromptId: null } : {}),
          cachedMessages: storedMessages as unknown as Array<Record<string, unknown>>,
          ...(nextCheckpoint ? { lastCheckpointTree: nextCheckpoint } : {}),
          updatedAt: query`now()`,
        })
        .where(eq(workspaceCodingSession.id, rowID))
        .returning({ workspaceId: workspaceCodingSession.workspaceId });
      if (updated && (options.markIdle || nextCheckpoint))
        await notifyPersonalWorkspaceInvalidation(database.db, {
          workspaceId: updated.workspaceId,
        });
    }
    return { messages: nextCached, checkpoint: nextCheckpoint };
  } catch {
    if (options.markIdle)
      await markSessionIdle(database, rowID).catch((cause) =>
        console.warn("personal-coding: fallback idle update failed", cause),
      );
    return { messages: cached, checkpoint: fallbackCheckpoint };
  }
}

export function createPersonalCodingStream(
  database: Database,
  clientFor: (attemptID: string) => OpenCodeClient,
  now: () => number = Date.now,
  onSettleUsage?: (operationID: string, client: OpenCodeClient, sessionID: string) => Promise<void>,
) {
  const watchers = new Map<string, AbortController>();
  const stopWatcher = (rowID: string) => {
    const existing = watchers.get(rowID);
    if (!existing) return;
    watchers.delete(rowID);
    existing.abort();
  };

  async function syncRunningState(
    sessionRowID: string,
    attemptID: string,
    opencodeSessionID: string,
  ): Promise<"idle" | "working"> {
    try {
      const active = await clientFor(attemptID).session.active({
        signal: AbortSignal.timeout(4_000),
      });
      if (active[opencodeSessionID]) return "working";
      await markSessionIdle(database, sessionRowID, true);
      return "idle";
    } catch {
      return "working";
    }
  }

  function startWatcher(
    rowID: string,
    attemptID: string,
    opencodeSessionID: string,
    previousCached: readonly PersonalCodingMessage[],
    scope?: WatcherScope,
  ) {
    stopWatcher(rowID);
    const controller = new AbortController();
    watchers.set(rowID, controller);
    const deadline = setTimeout(() => stopWatcher(rowID), 10 * 60_000);
    deadline.unref?.();
    void runWatcher(
      rowID,
      attemptID,
      opencodeSessionID,
      controller,
      deadline,
      previousCached,
      scope,
    );
  }

  async function runWatcher(
    rowID: string,
    attemptID: string,
    opencodeSessionID: string,
    controller: AbortController,
    deadline: ReturnType<typeof setTimeout>,
    previousCached: readonly PersonalCodingMessage[],
    scope?: WatcherScope,
  ) {
    const client = clientFor(attemptID);
    let cached = [...previousCached];
    const lastNotifyAt = { progress: Number.NEGATIVE_INFINITY, studio: Number.NEGATIVE_INFINITY };
    const throttle = async (
      slot: "progress" | "studio",
      intervalMs: number,
      fn: (s: WatcherScope) => Promise<void>,
    ) => {
      if (!scope) return;
      const ts = now();
      if (ts - lastNotifyAt[slot] < intervalMs) return;
      lastNotifyAt[slot] = ts;
      await fn(scope);
    };
    const settleTerminal = async () => {
      cached = (
        await syncSessionMessages(database, client, rowID, opencodeSessionID, cached, {
          markIdle: true,
        })
      ).messages;
      if (scope?.usageOperationID && onSettleUsage)
        await onSettleUsage(scope.usageOperationID, client, opencodeSessionID).catch(() => {});
      if (scope) {
        await notifyWatcherPersonalCoding(database, scope);
        await notifyStudioInvalidation(database, scope.projectID);
      }
    };
    const handleEvent = async (event: { type?: unknown }): Promise<boolean> => {
      const type = str(event.type) ?? "";
      if (type === "filesystem.changed") {
        await throttle("studio", 1_500, (s) => notifyStudioInvalidation(database, s.projectID));
        return false;
      }
      if (!eventMatchesSession(event, opencodeSessionID)) return false;
      if (FORM_EVENT_TYPES.has(type)) {
        if (scope) await notifyWatcherPersonalCoding(database, scope);
        return false;
      }
      if (PROGRESS_EVENT_TYPES.has(type)) {
        await throttle("progress", 1_200, (s) => notifyWatcherPersonalCoding(database, s));
        return false;
      }
      if (!TERMINAL_EVENT_TYPES.has(type)) return false;
      await settleTerminal();
      return true;
    };
    const settleIfIdle = async () => {
      if ((await syncRunningState(rowID, attemptID, opencodeSessionID)) !== "idle") return false;
      await settleTerminal();
      return true;
    };
    const stream = client.event.subscribe({ signal: controller.signal });
    const initialCheck = setTimeout(() => {
      if (!controller.signal.aborted)
        void settleIfIdle().then((done) => {
          if (done) controller.abort();
        });
    }, 1_500);
    try {
      for await (const event of stream) {
        if (controller.signal.aborted || (await handleEvent(event))) break;
      }
    } catch {
      if (!controller.signal.aborted) await settleIfIdle();
    } finally {
      clearTimeout(initialCheck);
      clearTimeout(deadline);
      if (watchers.get(rowID) === controller) watchers.delete(rowID);
    }
  }

  return { stopWatcher, syncRunningState, startWatcher };
}

export async function upsertCodingSession(
  database: Database,
  params: {
    existing: boolean;
    rowID: string;
    workspaceID: string;
    space: PersonalCodingSpace;
    title: string;
    attemptID: string;
    sessionID: string;
    promptID: string;
    modelId: string;
    codingReasoning?: string | null | undefined;
    modelConnection: { connectionID: string; version: number };
    nextCached: PersonalCodingMessage[];
  },
) {
  const storedMessages = await storeJsonBlob("workspace-coding-messages", params.nextCached);
  const fields = {
    runtimeAttemptId: params.attemptID,
    opencodeSessionId: params.sessionID,
    title: params.title,
    state: "working" as const,
    activePromptId: params.promptID,
    modelId: params.modelId,
    codingReasoning: params.codingReasoning ?? "medium",
    modelConnection: params.modelConnection,
    lastError: null,
    lastCheckpointTree: params.promptID,
    cachedMessages: storedMessages as unknown as Array<Record<string, unknown>>,
  };
  if (params.existing)
    await database.db
      .update(workspaceCodingSession)
      .set({ ...fields, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, params.rowID));
  else
    await database.db.insert(workspaceCodingSession).values({
      id: params.rowID,
      workspaceId: params.workspaceID,
      space: params.space,
      ...fields,
    });
  await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: params.workspaceID });
}

export async function readPersonalGitStatus(git: PersonalGit, workspaceID: string, userID: string) {
  const raw = await git.read(workspaceID, userID).catch(() => null);
  return raw && "files" in raw ? raw : null;
}
