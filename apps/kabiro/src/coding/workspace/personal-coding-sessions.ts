import { createHash } from "node:crypto";
import type { FormField, FormInfo, FormOption } from "@opencode/client";
import { and, desc, eq, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  change,
  developmentWorkspace,
  modelSettings as modelSettingsTable,
  project as projectTable,
  requirementRevision,
  runtimeAttempt,
  ticket,
  workspaceCodingSession,
} from "#db/schema";
import { type StudioFocus, studioFocusInput } from "#domain/conversation";
import type { createOpenCodeClient } from "../../agents/agent/api";
import type { createModelSettingsController } from "../../agents/models/api";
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
});

export const personalCodingViewInput = z.strictObject({
  space: personalCodingSpaceInput.optional(),
  sessionId: z.uuid().optional(),
});

export const personalCodingShipInput = z.strictObject({
  title: z.string().trim().min(1).max(180).optional(),
  space: personalCodingSpaceInput.optional(),
});

const personalCodingFormAnswerValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);

export const personalCodingFormReplyInput = z.object({
  space: personalCodingSpaceInput.optional(),
  sessionId: z.string().min(1).optional(),
  formID: z.string().min(1),
  answer: z.record(z.string(), personalCodingFormAnswerValue),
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
]);

const FORM_EVENT_TYPES = new Set(["form.created", "form.replied", "form.cancelled"]);
const FILESYSTEM_NOTIFY_THROTTLE_MS = 1_500;

export type WatcherScope = {
  workspaceID: string;
  projectID: string;
  userID: string;
};

function mapFormOptions(options: ReadonlyArray<FormOption>): PersonalCodingFormOption[] {
  return options.map((opt) => ({
    value: opt.value,
    label: opt.label,
    ...(opt.description !== undefined ? { description: opt.description } : {}),
  }));
}

function mapFormField(field: FormField): PersonalCodingFormField | null {
  if (field.type === "external" || field.hidden) return null;
  const base = {
    key: field.key,
    ...(field.title !== undefined ? { title: field.title } : {}),
    ...(field.description !== undefined ? { description: field.description } : {}),
    ...(field.required !== undefined ? { required: field.required } : {}),
  };
  switch (field.type) {
    case "string":
      return {
        ...base,
        type: "string",
        ...(field.options ? { options: mapFormOptions(field.options) } : {}),
        ...(field.default !== undefined ? { default: field.default } : {}),
        ...(field.placeholder !== undefined ? { placeholder: field.placeholder } : {}),
        ...(field.custom !== undefined ? { custom: field.custom } : {}),
      };
    case "multiselect":
      return {
        ...base,
        type: "multiselect",
        options: mapFormOptions(field.options),
        ...(field.default !== undefined ? { default: [...field.default] } : {}),
        ...(field.custom !== undefined ? { custom: field.custom } : {}),
      };
    case "boolean":
      return {
        ...base,
        type: "boolean",
        ...(field.default !== undefined ? { default: field.default } : {}),
      };
    case "number":
    case "integer":
      return {
        ...base,
        type: field.type,
        ...(typeof field.default === "number" && Number.isFinite(field.default)
          ? { default: field.default }
          : {}),
      };
  }
}

export function mapPendingForm(form: FormInfo): PersonalCodingPendingForm | null {
  const fields = form.fields
    .map(mapFormField)
    .filter((item): item is PersonalCodingFormField => item !== null);
  if (fields.length === 0) return null;
  return {
    id: form.id,
    sessionId: form.sessionID,
    title: form.title,
    fields,
  };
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
    for (const form of forms) {
      const mapped = mapPendingForm(form);
      if (mapped) return mapped;
    }
    return null;
  } catch {
    return null;
  }
}

function eventMatchesSession(event: unknown, opencodeSessionID: string): boolean {
  if (!event || typeof event !== "object") return true;
  const data = (event as { data?: unknown }).data;
  if (!data || typeof data !== "object") return true;
  const direct = (data as { sessionID?: unknown }).sessionID;
  if (typeof direct === "string") return direct === opencodeSessionID;
  const form = (data as { form?: unknown }).form;
  if (form && typeof form === "object") {
    const nested = (form as { sessionID?: unknown }).sessionID;
    if (typeof nested === "string") return nested === opencodeSessionID;
  }
  return true;
}

async function notifyPersonalCodingInvalidation(database: Database, scope: WatcherScope) {
  try {
    await database.client`
      SELECT kabiro.notify_read_invalidation(
        ${scope.projectID}::uuid,
        'personal-coding',
        ${scope.workspaceID}::uuid,
        ${scope.userID}::text
      )
    `;
  } catch (cause) {
    console.warn("personal-coding: personal-coding read invalidation failed", cause);
  }
}

async function notifyStudioInvalidation(database: Database, projectID: string) {
  try {
    await database.client`
      SELECT kabiro.notify_read_invalidation(
        ${projectID}::uuid,
        s,
        ${projectID}::uuid,
        'shared'
      )
      FROM unnest(ARRAY['agents', 'system']) AS s
    `;
  } catch (cause) {
    console.warn("personal-coding: studio read invalidation failed", cause);
  }
}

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
  const stateObj =
    part["state"] && typeof part["state"] === "object"
      ? (part["state"] as Record<string, unknown>)
      : undefined;
  const inputObj =
    stateObj?.["input"] && typeof stateObj["input"] === "object"
      ? (stateObj["input"] as Record<string, unknown>)
      : undefined;
  const filePath =
    typeof inputObj?.["filePath"] === "string"
      ? inputObj["filePath"]
      : typeof inputObj?.["path"] === "string"
        ? inputObj["path"]
        : undefined;
  return {
    name: toolName,
    status: typeof stateObj?.["status"] === "string" ? stateObj["status"] : "completed",
    ...(filePath ? { title: filePath, filePath } : {}),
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
  const out: PersonalCodingMessage[] = [];
  for (const item of raw) {
    const projected = projectSingleMessage(item, focusByUserText);
    if (projected) out.push(projected);
  }
  return out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).slice(-50);
}

function parseCachedMessages(raw: unknown): PersonalCodingMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is PersonalCodingMessage =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        ((item as { role?: unknown }).role === "user" ||
          (item as { role?: unknown }).role === "assistant") &&
        typeof (item as { text?: unknown }).text === "string",
    )
    .slice(-50);
}

export async function readCachedMessages(raw: unknown): Promise<PersonalCodingMessage[]> {
  return parseCachedMessages(await readJsonBlob(raw));
}

export function deriveSessionTitle(text: string, focus?: StudioFocus): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (focus?.label && clean.length > 48) return `${focus.label}: ${clean.slice(0, 36)}…`;
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || focus?.label || "Session";
}

export function parseDirtyFiles(
  files: ReadonlyArray<{ path: string; status: string }>,
): PersonalCodingDirtyFile[] {
  return files.slice(0, 80).map((c) => ({
    path: c.path,
    status: c.status.includes("?")
      ? "untracked"
      : c.status.includes("A")
        ? "added"
        : c.status.includes("D")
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
        isNull(runtimeAttempt.stopIntendedAt),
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

export function loadPersonalSessions(
  database: Database,
  workspaceID: string,
  space: PersonalCodingSpace,
) {
  return database.db
    .select()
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
    return {
      modelId,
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
  return { modelId: resolved.modelId, modelConnection: resolved.modelConnection };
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
  const permissions =
    options.mode === "plan"
      ? [
          { action: "read", resource: "*", effect: "allow" as const },
          { action: "glob", resource: "*", effect: "allow" as const },
          { action: "grep", resource: "*", effect: "allow" as const },
          { action: "list", resource: "*", effect: "allow" as const },
          { action: "question", resource: "*", effect: "allow" as const },
          { action: "*", resource: "*", effect: "deny" as const },
        ]
      : [{ action: "*", resource: "*", effect: "allow" as const }];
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
      await database.db
        .update(workspaceCodingSession)
        .set({
          ...(options.markIdle ? { state: "idle", activePromptId: null } : {}),
          cachedMessages: storedMessages as unknown as Array<Record<string, unknown>>,
          ...(nextCheckpoint ? { lastCheckpointTree: nextCheckpoint } : {}),
          updatedAt: query`now()`,
        })
        .where(eq(workspaceCodingSession.id, rowID));
    }
    return { messages: nextCached, checkpoint: nextCheckpoint };
  } catch {
    if (options.markIdle) {
      try {
        await database.db
          .update(workspaceCodingSession)
          .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
          .where(eq(workspaceCodingSession.id, rowID));
      } catch (cause) {
        console.warn("personal-coding: fallback idle update failed", cause);
      }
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
      if (!active[opencodeSessionID]) {
        await database.db
          .update(workspaceCodingSession)
          .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
          .where(
            and(
              eq(workspaceCodingSession.id, sessionRowID),
              eq(workspaceCodingSession.state, "working"),
            ),
          );
        return "idle";
      }
      return "working";
    } catch {
      return "working";
    }
  }

  async function handleWatcherEvent(
    event: { type?: unknown },
    state: {
      rowID: string;
      opencodeSessionID: string;
      client: OpenCodeClient;
      cached: PersonalCodingMessage[];
      lastStudioNotifyAt: number;
      scope: WatcherScope | undefined;
    },
  ): Promise<boolean> {
    const type = typeof event.type === "string" ? event.type : "";
    if (FORM_EVENT_TYPES.has(type)) {
      if (state.scope && eventMatchesSession(event, state.opencodeSessionID)) {
        await notifyPersonalCodingInvalidation(database, state.scope);
      }
      return false;
    }
    if (type === "filesystem.changed") {
      if (state.scope) {
        const timestamp = now();
        if (timestamp - state.lastStudioNotifyAt >= FILESYSTEM_NOTIFY_THROTTLE_MS) {
          state.lastStudioNotifyAt = timestamp;
          await notifyStudioInvalidation(database, state.scope.projectID);
        }
      }
      return false;
    }
    if (!TERMINAL_EVENT_TYPES.has(type) || !eventMatchesSession(event, state.opencodeSessionID)) {
      return false;
    }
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
    if (state.scope) await notifyStudioInvalidation(database, state.scope.projectID);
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
    const state = {
      rowID,
      opencodeSessionID,
      client: clientFor(attemptID),
      cached: [...previousCached],
      lastStudioNotifyAt: Number.NEGATIVE_INFINITY,
      scope,
    };
    try {
      for await (const event of state.client.event.subscribe({ signal: controller.signal })) {
        if (controller.signal.aborted) break;
        if (await handleWatcherEvent(event, state)) break;
      }
    } catch {
      if (!controller.signal.aborted) {
        const finalState = await syncRunningState(rowID, attemptID, opencodeSessionID);
        await syncSessionMessages(database, state.client, rowID, opencodeSessionID, state.cached, {
          markIdle: finalState === "idle",
        });
        if (finalState === "idle" && scope) {
          await notifyStudioInvalidation(database, scope.projectID);
        }
      }
    } finally {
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
}

export async function readPersonalGitStatus(git: PersonalGit, workspaceID: string, userID: string) {
  const raw = await git.read(workspaceID, userID).catch(() => null);
  return raw && "files" in raw ? raw : null;
}

const SPACE_LABEL: Record<PersonalCodingSpace, string> = {
  system: "System Studio",
  agents: "Agents Studio",
  ide: "Workspace",
};

export async function shipWorkspaceToReview(
  database: Database,
  git: PersonalGit,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    space: PersonalCodingSpace;
    requestedTitle?: string | undefined;
  },
): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
  const status = await readPersonalGitStatus(git, params.workspaceID, params.userID);
  if (!status) throw new CommandError("unavailable", "Could not read Git status from workspace.");
  const onDefaultBranch = !status.branch || status.branch === "main" || status.branch === "master";
  if (status.files.length === 0 && (onDefaultBranch || (status.commits?.length ?? 0) === 0))
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  const spaceLabel = SPACE_LABEL[params.space];
  const fileSummary =
    status.files
      .slice(0, 2)
      .map((c) => c.path)
      .join(", ") || status.branch;
  const title =
    params.requestedTitle?.trim() || `${spaceLabel}: update ${fileSummary}`.slice(0, 180);

  const expectedHead = status.head;
  let branch = status.branch;
  if (onDefaultBranch || branch.startsWith("kabiro/")) {
    branch = `studio/${params.space}-${crypto.randomUUID().slice(0, 6)}`;
    await git.mutate(params.workspaceID, params.userID, "branch-create", {
      commandID: crypto.randomUUID(),
      targetBranch: branch,
      ...(expectedHead ? { expectedHead } : {}),
    });
  }
  if (status.files.length > 0) {
    for (const item of status.files) {
      await git.mutate(params.workspaceID, params.userID, "stage", {
        commandID: crypto.randomUUID(),
        path: item.path,
        ...(expectedHead ? { expectedHead } : {}),
      });
    }
    await git.mutate(params.workspaceID, params.userID, "commit", {
      commandID: crypto.randomUUID(),
      message: title,
      ...(expectedHead ? { expectedHead } : {}),
    });
  }
  const postCommitStatus =
    (await readPersonalGitStatus(git, params.workspaceID, params.userID)) ?? status;
  const commitSha = postCommitStatus.head || status.head || "0".repeat(40);
  const baseSha = status.head || commitSha;
  await git.mutate(params.workspaceID, params.userID, "push", {
    commandID: crypto.randomUUID(),
    ...(postCommitStatus.head ? { expectedHead: postCommitStatus.head } : {}),
  });

  const ticketId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const approvalId = crypto.randomUUID();
  const changeId = crypto.randomUUID();
  const canonicalSpec = [
    `# ${title}`,
    "",
    `Shipped directly from ${spaceLabel} live workspace.`,
    "",
    "## Changed files",
    ...status.files.slice(0, 30).map((c) => `- \`${c.path}\``),
  ].join("\n");
  const contentDigest = createHash("sha256").update(canonicalSpec, "utf8").digest("hex");

  await database.client.begin(async (tx) => {
    const db = drizzleTransaction(tx);
    const [proj] = await db
      .select({ slug: projectTable.slug })
      .from(projectTable)
      .where(eq(projectTable.id, params.projectID))
      .limit(1);
    const now = new Date();
    const description = `Live ${spaceLabel} change on branch \`${branch}\` (${proj?.slug ?? "project"}).`;
    await db.insert(ticket).values({
      id: ticketId,
      projectId: params.projectID,
      title,
      description,
      state: "ready",
      createdBy: params.userID,
      createdAt: now,
      updatedAt: now,
    });
    await bindAttachmentReferencesIn(db, {
      projectId: params.projectID,
      actorId: params.userID,
      kind: "ticket",
      referenceId: ticketId,
      content: description,
      shared: true,
    });
    await db.insert(requirementRevision).values({
      id: revisionId,
      ticketId,
      ordinal: 1,
      canonicalContent: canonicalSpec,
      contentDigest,
      createdBy: params.userID,
      createdAt: now,
    });
    await bindAttachmentReferencesIn(db, {
      projectId: params.projectID,
      actorId: params.userID,
      kind: "requirement",
      referenceId: revisionId,
      content: canonicalSpec,
      shared: true,
    });
    await db
      .update(ticket)
      .set({
        requirementApprovalId: approvalId,
        approvedRequirementRevisionId: revisionId,
        requirementApprovedBy: params.userID,
        requirementApprovedAt: now,
      })
      .where(eq(ticket.id, ticketId));
    await db.insert(change).values({
      id: changeId,
      projectId: params.projectID,
      ticketId,
      requirementApprovalId: approvalId,
      branchName: branch,
      baseSha,
      state: "active",
      createdBy: params.userID,
      createdAt: now,
    });
    await tx`SELECT kabiro.notify_read_invalidation(${params.projectID}::uuid, 'review', ${ticketId}::uuid)`;
  });

  return { ticketId, changeId, branch, commitSha };
}
