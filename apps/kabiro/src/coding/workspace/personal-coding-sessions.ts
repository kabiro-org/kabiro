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
const PROGRESS_NOTIFY_THROTTLE_MS = 1_200;
const FILESYSTEM_NOTIFY_THROTTLE_MS = 1_500;

export type WatcherScope = {
  workspaceID: string;
  projectID: string;
  userID: string;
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
  switch (field.type) {
    case "string":
      return {
        ...base,
        type: "string",
        ...(field.options && { options: mapFormOptions(field.options) }),
        ...(field.default !== undefined && { default: field.default }),
        ...(field.placeholder !== undefined && { placeholder: field.placeholder }),
        ...(field.custom !== undefined && { custom: field.custom }),
      };
    case "multiselect":
      return {
        ...base,
        type: "multiselect",
        options: mapFormOptions(field.options),
        ...(field.default !== undefined && { default: [...field.default] }),
        ...(field.custom !== undefined && { custom: field.custom }),
      };
    case "boolean":
      return {
        ...base,
        type: "boolean",
        ...(field.default !== undefined && { default: field.default }),
      };
    default:
      return {
        ...base,
        type: field.type,
        ...(typeof field.default === "number" &&
          Number.isFinite(field.default) && { default: field.default }),
      };
  }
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

async function notifyWatcherInvalidation(
  database: Database,
  events: Parameters<typeof notifyInvalidation>[1],
  label: string,
) {
  try {
    await notifyInvalidation(database.client, events);
  } catch (cause) {
    console.warn(`personal-coding: ${label} read invalidation failed`, cause);
  }
}

const notifyPersonalCodingInvalidation = (database: Database, scope: WatcherScope) =>
  notifyWatcherInvalidation(
    database,
    {
      projectId: scope.projectID,
      scope: "personal-coding",
      resourceId: scope.workspaceID,
      audience: scope.userID,
    },
    "personal-coding",
  );

const notifyStudioInvalidation = (database: Database, projectID: string) =>
  notifyWatcherInvalidation(
    database,
    [
      { projectId: projectID, scope: "agents" },
      { projectId: projectID, scope: "system" },
    ],
    "studio",
  );

function extractToolCall(
  part: Record<string, unknown>,
): PersonalCodingMessage["tools"][number] | null {
  const toolName =
    typeof part["name"] === "string"
      ? part["name"]
      : typeof part["tool"] === "string"
        ? part["tool"]
        : undefined;
  if (!toolName) return null;
  const stateObj = (
    part["state"] && typeof part["state"] === "object" ? part["state"] : undefined
  ) as Record<string, unknown> | undefined;
  const inputObj = (
    stateObj?.["input"] && typeof stateObj["input"] === "object" ? stateObj["input"] : undefined
  ) as Record<string, unknown> | undefined;
  const filePath =
    typeof inputObj?.["filePath"] === "string"
      ? inputObj["filePath"]
      : typeof inputObj?.["path"] === "string"
        ? inputObj["path"]
        : undefined;
  return {
    name: toolName,
    status: typeof stateObj?.["status"] === "string" ? stateObj["status"] : "completed",
    ...(filePath && { title: filePath, filePath }),
  };
}

function projectSingleMessage(
  item: RawOpenCodeMessage,
  focusByUserText: ReadonlyMap<string, StudioFocus>,
): PersonalCodingMessage | null {
  const role = item.type ?? item.role;
  if (role !== "user" && role !== "assistant") return null;
  const textParts: string[] = [];
  const tools: PersonalCodingMessage["tools"] = [];
  if (role === "user" && typeof item.text === "string" && item.text.trim())
    textParts.push(item.text);
  for (const part of item.content ?? item.parts ?? []) {
    if (part["type"] === "text" && typeof part["text"] === "string") textParts.push(part["text"]);
    else if (part["type"] === "tool") {
      const tool = extractToolCall(part);
      if (tool) tools.push(tool);
    }
  }
  const rawText = textParts.join("\n").trim();
  const errorText = item.error?.data?.message ?? item.error?.message ?? "";
  const strippedText =
    role === "user"
      ? rawText.replace(/^\[Kabiro Focus:[^\]]+\]\n\n/, "").trim()
      : rawText || (errorText ? `Error: ${errorText}` : "");
  if (!strippedText && tools.length === 0) return null;
  const focus = role === "user" ? focusByUserText.get(strippedText) : undefined;
  return {
    id: item.id,
    role,
    text: strippedText,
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
    .map((item) => projectSingleMessage(item, focusByUserText))
    .filter((m): m is PersonalCodingMessage => m !== null)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .slice(-50);
}

async function readCachedMessages(raw: unknown): Promise<PersonalCodingMessage[]> {
  const value = await readJsonBlob(raw);
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is PersonalCodingMessage => {
      if (!item || typeof item !== "object") return false;
      const m = item as Record<string, unknown>;
      return (
        typeof m["id"] === "string" &&
        (m["role"] === "user" || m["role"] === "assistant") &&
        typeof m["text"] === "string"
      );
    })
    .slice(-50);
}

export function deriveSessionTitle(text: string, focus?: StudioFocus): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (focus?.label && clean.length > 48) return `${focus.label}: ${clean.slice(0, 36)}…`;
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || focus?.label || "Session";
}

export function parseDirtyFiles(
  files: ReadonlyArray<{ path: string; status: string }>,
): PersonalCodingDirtyFile[] {
  return files.slice(0, 80).map(({ path, status: s }) => ({
    path,
    status: s.includes("?")
      ? "untracked"
      : s.includes("A")
        ? "added"
        : s.includes("D")
          ? "deleted"
          : "modified",
  }));
}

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
  if (write) {
    await database.client.begin((sql) =>
      projectDevelopmentAuthorityIn(sql, userID, row.projectID, true),
    );
  } else {
    await projectDevelopmentAuthorityIn(database.client, userID, row.projectID, false);
  }
  if (row.ownerID !== userID) throw new CommandError("not-found", "Workspace not found");
  return {
    workspaceID: row.workspaceID,
    projectID: row.projectID,
    attemptID: row.attemptID,
    attemptState: row.attemptState,
  };
}

const personalSessionSummaryColumns = {
  id: workspaceCodingSession.id,
  workspaceId: workspaceCodingSession.workspaceId,
  space: workspaceCodingSession.space,
  title: workspaceCodingSession.title,
  opencodeSessionId: workspaceCodingSession.opencodeSessionId,
  state: workspaceCodingSession.state,
  lastError: workspaceCodingSession.lastError,
  lastCheckpointTree: workspaceCodingSession.lastCheckpointTree,
  updatedAt: workspaceCodingSession.updatedAt,
};

export function loadPersonalSessions(
  database: Database,
  workspaceID: string,
  space: PersonalCodingSpace,
) {
  return database.db
    .select(personalSessionSummaryColumns)
    .from(workspaceCodingSession)
    .where(
      and(
        eq(workspaceCodingSession.workspaceId, workspaceID),
        eq(workspaceCodingSession.space, space),
      ),
    )
    .orderBy(desc(workspaceCodingSession.updatedAt))
    .limit(20);
}

export function loadAllPersonalSessions(database: Database, workspaceID: string) {
  return database.db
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
}

export async function loadSessionCachedMessages(
  database: Database,
  row: { id: string; cachedMessages?: unknown },
): Promise<PersonalCodingMessage[]> {
  if ("cachedMessages" in row && row.cachedMessages !== undefined) {
    return readCachedMessages(row.cachedMessages);
  }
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
  return {
    modelId: resolved.modelId,
    codingReasoning: resolved.codingReasoning,
    modelConnection: resolved.modelConnection,
  };
}

export async function resolveOpenCodeModelID(
  client: OpenCodeClient,
  resolvedModelId: string,
): Promise<string> {
  try {
    const listedModels = await client.model.list(undefined, {
      signal: AbortSignal.timeout(4_000),
    });
    const kabiroModels = listedModels.data.filter((m) => m.providerID === "kabiro");
    if (kabiroModels.some((m) => m.id === resolvedModelId)) return resolvedModelId;
    return kabiroModels[0]?.id ?? "kabiro-coding-model";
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

export function sessionPermissionsForMode(mode: "build" | "plan") {
  return mode === "plan"
    ? PLAN_MODE_PERMISSIONS
    : [{ action: "*", resource: "*", effect: "allow" as const }];
}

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
  const whereClause = onlyWorking
    ? and(eq(workspaceCodingSession.id, rowID), eq(workspaceCodingSession.state, "working"))
    : eq(workspaceCodingSession.id, rowID);
  const [idled] = await database.db
    .update(workspaceCodingSession)
    .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
    .where(whereClause)
    .returning({ workspaceId: workspaceCodingSession.workspaceId });
  if (idled) {
    await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: idled.workspaceId });
  }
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
    const lastUser = [...nextCached].reverse().find((m) => m.role === "user");
    const nextCheckpoint = lastUser?.id ?? fallbackCheckpoint;
    const changed =
      !options.skipIfUnchanged ||
      live.length !== cached.length ||
      nextCheckpoint !== fallbackCheckpoint ||
      live.at(-1)?.text !== cached.at(-1)?.text ||
      live.at(-1)?.tools.length !== cached.at(-1)?.tools.length;
    const shouldPersist = options.persist !== false || Boolean(options.markIdle);
    if (shouldPersist && (live.length > 0 || options.markIdle) && (changed || options.markIdle)) {
      const storedMessages = await storeJsonBlob("workspace-coding-messages", nextCached);
      const [updatedSession] = await database.db
        .update(workspaceCodingSession)
        .set({
          ...(options.markIdle ? { state: "idle", activePromptId: null } : {}),
          cachedMessages: storedMessages as unknown as Array<Record<string, unknown>>,
          ...(nextCheckpoint ? { lastCheckpointTree: nextCheckpoint } : {}),
          updatedAt: query`now()`,
        })
        .where(eq(workspaceCodingSession.id, rowID))
        .returning({ workspaceId: workspaceCodingSession.workspaceId });
      if (updatedSession && (options.markIdle || nextCheckpoint)) {
        await notifyPersonalWorkspaceInvalidation(database.db, {
          workspaceId: updatedSession.workspaceId,
        });
      }
    }
    return { messages: nextCached, checkpoint: nextCheckpoint };
  } catch {
    if (options.markIdle) {
      await markSessionIdle(database, rowID).catch((cause) => {
        console.warn("personal-coding: fallback idle update failed", cause);
      });
    }
    return { messages: cached, checkpoint: fallbackCheckpoint };
  }
}

export function createPersonalCodingStream(
  database: Database,
  clientFor: (attemptID: string) => OpenCodeClient,
  now: () => number = Date.now,
) {
  const watchers = new Map<string, AbortController>();

  function stopWatcher(rowID: string) {
    const existing = watchers.get(rowID);
    if (!existing) return;
    watchers.delete(rowID);
    existing.abort();
  }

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

  type WatcherState = {
    rowID: string;
    opencodeSessionID: string;
    client: OpenCodeClient;
    cached: PersonalCodingMessage[];
    lastNotifyAt: { progress: number; studio: number };
    scope: WatcherScope | undefined;
  };

  async function settleTerminal(state: WatcherState) {
    state.cached = (
      await syncSessionMessages(
        database,
        state.client,
        state.rowID,
        state.opencodeSessionID,
        state.cached,
        { markIdle: true },
      )
    ).messages;
    if (state.scope) {
      await notifyPersonalCodingInvalidation(database, state.scope);
      await notifyStudioInvalidation(database, state.scope.projectID);
    }
  }

  async function notifyThrottled(
    state: WatcherState,
    slot: "progress" | "studio",
    intervalMs: number,
    fn: (scope: WatcherScope) => Promise<void>,
  ) {
    if (!state.scope) return;
    const ts = now();
    if (ts - state.lastNotifyAt[slot] < intervalMs) return;
    state.lastNotifyAt[slot] = ts;
    await fn(state.scope);
  }

  async function handleWatcherEvent(
    event: { type?: unknown },
    state: WatcherState,
  ): Promise<boolean> {
    const type = typeof event.type === "string" ? event.type : "";
    if (type === "filesystem.changed") {
      await notifyThrottled(state, "studio", FILESYSTEM_NOTIFY_THROTTLE_MS, (scope) =>
        notifyStudioInvalidation(database, scope.projectID),
      );
      return false;
    }
    if (!eventMatchesSession(event, state.opencodeSessionID)) return false;
    if (FORM_EVENT_TYPES.has(type)) {
      if (state.scope) await notifyPersonalCodingInvalidation(database, state.scope);
      return false;
    }
    if (PROGRESS_EVENT_TYPES.has(type)) {
      await notifyThrottled(state, "progress", PROGRESS_NOTIFY_THROTTLE_MS, (scope) =>
        notifyPersonalCodingInvalidation(database, scope),
      );
      return false;
    }
    if (!TERMINAL_EVENT_TYPES.has(type)) return false;
    await settleTerminal(state);
    return true;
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
    const state: WatcherState = {
      rowID,
      opencodeSessionID,
      client: clientFor(attemptID),
      cached: [...previousCached],
      lastNotifyAt: { progress: Number.NEGATIVE_INFINITY, studio: Number.NEGATIVE_INFINITY },
      scope,
    };
    const settleIfIdle = async () => {
      if ((await syncRunningState(rowID, attemptID, opencodeSessionID)) !== "idle") return false;
      await settleTerminal(state);
      return true;
    };
    const stream = state.client.event.subscribe({ signal: controller.signal });
    // Guard against fast terminal events emitted between session.prompt() and event.subscribe().
    const initialCheck = setTimeout(() => {
      if (controller.signal.aborted) return;
      void settleIfIdle().then((done) => {
        if (done) controller.abort();
      });
    }, 1_500);
    try {
      for await (const event of stream) {
        if (controller.signal.aborted || (await handleWatcherEvent(event, state))) break;
      }
    } catch {
      if (!controller.signal.aborted) await settleIfIdle();
    } finally {
      clearTimeout(initialCheck);
      clearTimeout(deadline);
      if (watchers.get(rowID) === controller) watchers.delete(rowID);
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
