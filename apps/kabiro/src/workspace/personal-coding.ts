import { createHash } from "node:crypto";
import { and, desc, eq, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  change,
  developmentWorkspace,
  modelSettings as modelSettingsTable,
  project as projectTable,
  requirementApproval,
  requirementRevision,
  runtimeAttempt,
  ticket,
  workspaceCodingSession,
} from "#db/schema";
import { type StudioFocus, studioFocusInput } from "#domain/conversation/conversation";
import { projectDevelopmentAuthorityIn } from "../access/authority";
import { workspaceAuthorityIn } from "../access/workspace";
import { createOpenCodeClient, readOpenCodeWorkspace } from "../agent/api";
import { CommandError } from "../command-error";
import { createModelSettingsController } from "../models/api";
import type { RuntimeHub } from "../runtime/transport-api";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingMessage,
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
  PersonalCodingView,
} from "./contracts";
import { createPersonalGit } from "./personal-git";

export type {
  PersonalCodingDirtyFile,
  PersonalCodingMessage,
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
  PersonalCodingView,
} from "./contracts";

export const personalCodingSpaceInput = z.enum(["ide", "system", "agents"]);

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

type Database = ReturnType<typeof createDatabase>;

function newSessionID() {
  return `ses_${crypto.randomUUID().replaceAll("-", "")}`;
}

function newPromptID() {
  return `msg_${crypto.randomUUID().replaceAll("-", "")}`;
}

function projectMessages(
  raw: ReadonlyArray<{
    id: string;
    type?: string;
    role?: string;
    text?: string;
    time?: { created?: number };
    error?: { message?: string; name?: string; data?: { message?: string } };
    content?: ReadonlyArray<Record<string, unknown>>;
    parts?: ReadonlyArray<Record<string, unknown>>;
  }>,
  previousCached?: readonly PersonalCodingMessage[],
): PersonalCodingMessage[] {
  const focusByUserText = new Map<string, StudioFocus>();
  for (const prev of previousCached ?? []) {
    if (prev.role === "user" && prev.studioFocus) {
      focusByUserText.set(prev.text.trim(), prev.studioFocus);
    }
  }
  const out: PersonalCodingMessage[] = [];
  for (const item of raw) {
    const role = item.type ?? item.role;
    if (role !== "user" && role !== "assistant") continue;
    const textParts: string[] = [];
    const tools: PersonalCodingMessage["tools"] = [];
    if (role === "user" && typeof item.text === "string" && item.text.trim()) {
      textParts.push(item.text);
    }
    for (const part of item.content ?? item.parts ?? []) {
      if (part["type"] === "text" && typeof part["text"] === "string") {
        textParts.push(part["text"]);
      } else if (part["type"] === "tool") {
        const toolName =
          typeof part["name"] === "string"
            ? part["name"]
            : typeof part["tool"] === "string"
              ? part["tool"]
              : undefined;
        if (!toolName) continue;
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
        tools.push({
          name: toolName,
          status: typeof stateObj?.["status"] === "string" ? stateObj["status"] : "completed",
          ...(filePath ? { title: filePath, filePath } : {}),
        });
      }
    }
    const rawText = textParts.join("\n").trim();
    const errorText =
      role === "assistant" && !rawText
        ? (item.error?.data?.message ?? item.error?.message ?? "")
        : "";
    const strippedText =
      role === "user"
        ? rawText.replace(/^\[Kabiro Focus:[^\]]+\]\n\n/, "").trim()
        : rawText || (errorText ? `Error: ${errorText}` : "");
    if (!strippedText && tools.length === 0) continue;
    const focus = role === "user" ? focusByUserText.get(strippedText) : undefined;
    out.push({
      id: item.id,
      role,
      text: strippedText,
      ...(focus ? { studioFocus: focus } : {}),
      tools,
      createdAt: item.time?.created ?? Date.now(),
    });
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

function deriveSessionTitle(text: string, focus?: StudioFocus): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (focus?.label && clean.length > 48) return `${focus.label}: ${clean.slice(0, 36)}…`;
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || focus?.label || "Session";
}

function parseDirtyFiles(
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

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
) {
  const modelSettings = createModelSettingsController(database);
  const git = createPersonalGit(database, hub);
  const watchers = new Map<string, AbortController>();

  function stopWatcher(rowID: string) {
    const existing = watchers.get(rowID);
    if (!existing) return;
    watchers.delete(rowID);
    existing.abort();
  }

  /**
   * Event-driven server-side OpenCode SSE subscriber for an active Personal Coding turn.
   * Mirrors tool/message progress & idle transitions into `workspace_coding_session`,
   * triggering Postgres `read_version` so Zero pushes live updates with zero client polling.
   */
  function startWatcher(
    rowID: string,
    attemptID: string,
    opencodeSessionID: string,
    previousCached: readonly PersonalCodingMessage[],
  ) {
    stopWatcher(rowID);
    const controller = new AbortController();
    watchers.set(rowID, controller);
    const deadline = setTimeout(() => stopWatcher(rowID), 10 * 60_000);

    void (async () => {
      let lastSyncAt = 0;
      let cached = [...previousCached];
      const flush = async (markIdle: boolean) => {
        try {
          const client = clientFor(attemptID);
          const listed = await client.message.list(
            { sessionID: opencodeSessionID, limit: 80, order: "desc" },
            { signal: AbortSignal.timeout(5_000) },
          );
          const live = projectMessages(listed.data as never, cached);
          if (live.length > 0) cached = live;
          const lastUser = [...cached].reverse().find((m) => m.role === "user");
          await database.db
            .update(workspaceCodingSession)
            .set({
              ...(markIdle ? { state: "idle", activePromptId: null } : {}),
              cachedMessages: cached as unknown as Array<Record<string, unknown>>,
              ...(lastUser?.id ? { lastCheckpointTree: lastUser.id } : {}),
              updatedAt: query`now()`,
            })
            .where(eq(workspaceCodingSession.id, rowID));
          lastSyncAt = Date.now();
        } catch {
          if (markIdle) {
            await database.db
              .update(workspaceCodingSession)
              .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
              .where(eq(workspaceCodingSession.id, rowID))
              .catch(() => {});
          }
        }
      };

      try {
        const client = clientFor(attemptID);
        for await (const event of client.event.subscribe({ signal: controller.signal })) {
          if (controller.signal.aborted) break;
          const type: string = typeof event.type === "string" ? event.type : "";
          const isTerminal =
            type === "session.idle" ||
            type === "session.failed" ||
            type === "session.error" ||
            type === "session.aborted";
          if (isTerminal) {
            await flush(true);
            break;
          }
          if (Date.now() - lastSyncAt >= 450) {
            await flush(false);
          }
        }
      } catch {
        /* Stream closed or aborted — reconcile final state once if not explicitly cancelled */
        if (!controller.signal.aborted) {
          const finalState = await syncRunningState(rowID, attemptID, opencodeSessionID);
          await flush(finalState === "idle");
        }
      } finally {
        clearTimeout(deadline);
        if (watchers.get(rowID) === controller) watchers.delete(rowID);
      }
    })();
  }

  async function resolveWorkspace(workspaceID: string, userID: string, write = false) {
    await database.client.begin((sql) => workspaceAuthorityIn(sql, workspaceID, userID, write));
    const [row] = await database.db
      .select({
        workspaceID: developmentWorkspace.id,
        projectID: developmentWorkspace.projectId,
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
      .where(
        and(eq(developmentWorkspace.id, workspaceID), eq(developmentWorkspace.kind, "personal")),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    if (!row) {
      throw new CommandError("not-found", "Personal workspace not found");
    }
    await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, row.projectID));
    return row;
  }

  function clientFor(attemptID: string) {
    return createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path));
  }

  async function loadSessions(workspaceID: string, space: PersonalCodingSpace) {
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

  async function syncRunningState(
    sessionRowID: string,
    attemptID: string,
    opencodeSessionID: string,
  ): Promise<"idle" | "working"> {
    try {
      const client = clientFor(attemptID);
      const active = await client.session.active({ signal: AbortSignal.timeout(4_000) });
      const busy = Boolean(active[opencodeSessionID]);
      if (!busy) {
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

  async function readGitStatus(workspaceID: string, userID: string) {
    const raw = await git.read(workspaceID, userID).catch(() => null);
    if (!raw || !("files" in raw)) return null;
    return raw;
  }

  return {
    async view(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(workspaceID, userID, false);
      const connected = Boolean(
        target.attemptID && target.attemptState === "ready" && hub.connected(target.attemptID),
      );
      const workspaceState: "ready" | "waking" | "stopped" = connected
        ? "ready"
        : target.attemptState === "create-intended" || target.attemptState === "resuming"
          ? "waking"
          : "stopped";

      const sessions = await loadSessions(workspaceID, space);
      const activeRow =
        (options.sessionId ? sessions.find((s) => s.id === options.sessionId) : undefined) ??
        sessions[0];

      const sessionSummaries: PersonalCodingSessionSummary[] = sessions.map((s) => ({
        id: s.id,
        space: s.space,
        title: s.title || "New session",
        state: s.state,
        updatedAt: s.updatedAt.toISOString(),
      }));

      // 0ms Postgres cached history even while the workspace is asleep/waking!
      if (!connected || !target.attemptID) {
        return {
          workspaceID,
          space,
          sessionId: activeRow?.id ?? null,
          sessionTitle: activeRow?.title || "",
          sessions: sessionSummaries,
          available: false,
          workspaceState,
          state: activeRow?.state ?? "idle",
          lastError: activeRow?.lastError ?? null,
          messages: activeRow ? parseCachedMessages(activeRow.cachedMessages) : [],
          dirtyFiles: [],
          branch: null,
          canUndoLast: Boolean(activeRow?.lastCheckpointTree),
        };
      }

      let state: "idle" | "working" | "failed" = activeRow?.state ?? "idle";
      let messages: PersonalCodingMessage[] = activeRow
        ? parseCachedMessages(activeRow.cachedMessages)
        : [];
      let checkpoint = activeRow?.lastCheckpointTree ?? null;

      if (activeRow) {
        if (state === "working") {
          state = await syncRunningState(
            activeRow.id,
            target.attemptID,
            activeRow.opencodeSessionId,
          );
        }
        try {
          const client = clientFor(target.attemptID);
          const listed = await client.message.list(
            { sessionID: activeRow.opencodeSessionId, limit: 80, order: "desc" },
            { signal: AbortSignal.timeout(5_000) },
          );
          const liveMessages = projectMessages(listed.data as never, messages);
          if (liveMessages.length > 0) {
            const lastUser = [...liveMessages].reverse().find((m) => m.role === "user");
            const nextCheckpoint = lastUser?.id ?? checkpoint;
            if (liveMessages.length !== messages.length || nextCheckpoint !== checkpoint) {
              await database.db
                .update(workspaceCodingSession)
                .set({
                  cachedMessages: liveMessages as unknown as Array<Record<string, unknown>>,
                  ...(nextCheckpoint ? { lastCheckpointTree: nextCheckpoint } : {}),
                  updatedAt: query`now()`,
                })
                .where(eq(workspaceCodingSession.id, activeRow.id));
            }
            messages = liveMessages;
            checkpoint = nextCheckpoint;
          }
        } catch {
          /* Container generation may be fresh; cached Postgres messages remain visible! */
        }
      }

      const gitStatus = await readGitStatus(workspaceID, userID);
      return {
        workspaceID,
        space,
        sessionId: activeRow?.id ?? null,
        sessionTitle: activeRow?.title || "",
        sessions: sessionSummaries,
        available: true,
        workspaceState: "ready",
        state,
        lastError: activeRow?.lastError ?? null,
        messages,
        dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
        branch: gitStatus?.branch ?? null,
        canUndoLast: Boolean(checkpoint),
      };
    },

    async prompt(
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingPromptInput>,
    ): Promise<PersonalCodingView> {
      const input = personalCodingPromptInput.parse(raw);
      const space: PersonalCodingSpace = input.space ?? "ide";
      const target = await resolveWorkspace(workspaceID, userID, true);
      if (
        !target.attemptID ||
        target.attemptState !== "ready" ||
        !hub.connected(target.attemptID)
      ) {
        throw new CommandError("unavailable", "Workspace is waking up — please retry in a moment.");
      }

      const resolvedModel = await database.client.begin(async (sql) => {
        const modelId = await modelSettings.resolve("build", sql, {
          projectID: target.projectID,
          userID,
          personal: true,
        });
        const db = drizzleTransaction(sql);
        const [conn] = await db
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

      if (!resolvedModel.modelConnection) {
        throw new CommandError(
          "unavailable",
          "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.",
        );
      }

      const existingList = await loadSessions(workspaceID, space);
      const existing =
        (input.sessionId ? existingList.find((s) => s.id === input.sessionId) : undefined) ??
        existingList[0];

      const rowID = existing?.id ?? crypto.randomUUID();
      const sessionID = existing?.opencodeSessionId ?? newSessionID();
      const promptID = newPromptID();
      const client = clientFor(target.attemptID);

      let location: { directory: string };
      try {
        const ws = await readOpenCodeWorkspace(client);
        location = ws.location;
      } catch {
        throw new CommandError(
          "unavailable",
          "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
        );
      }

      const permissions =
        input.mode === "plan"
          ? [
              { action: "read", resource: "*", effect: "allow" as const },
              { action: "glob", resource: "*", effect: "allow" as const },
              { action: "grep", resource: "*", effect: "allow" as const },
              { action: "list", resource: "*", effect: "allow" as const },
              { action: "*", resource: "*", effect: "deny" as const },
            ]
          : [{ action: "*", resource: "*", effect: "allow" as const }];

      // OpenCode in Personal Workspaces registers a static `kabiro` provider slot (typically `kabiro-coding-model`),
      // while Kabiro's Model Relay rewrites the upstream request to `workspace_coding_session.model_id` (`resolvedModel.modelId`).
      let openCodeModelID = resolvedModel.modelId;
      try {
        const listedModels = await client.model.list(undefined, {
          signal: AbortSignal.timeout(4_000),
        });
        const kabiroModels = listedModels.data.filter((m) => m.providerID === "kabiro");
        if (!kabiroModels.some((m) => m.id === resolvedModel.modelId)) {
          openCodeModelID = kabiroModels[0]?.id ?? "kabiro-coding-model";
        }
      } catch {
        openCodeModelID = "kabiro-coding-model";
      }

      try {
        await client.session.get({ sessionID }, { signal: AbortSignal.timeout(4_000) });
        await client.session.update(
          { sessionID, permissions },
          { signal: AbortSignal.timeout(4_000) },
        );
      } catch {
        await client.session.create(
          {
            id: sessionID,
            title: existing?.title || `Kabiro ${space}`,
            location,
            model: { providerID: "kabiro", id: openCodeModelID },
            permissions,
          },
          { signal: AbortSignal.timeout(8_000) },
        );
      }

      const prevCached = existing ? parseCachedMessages(existing.cachedMessages) : [];
      const optimisticUserMsg: PersonalCodingMessage = {
        id: promptID,
        role: "user",
        text: input.text,
        ...(input.studioFocus ? { studioFocus: input.studioFocus } : {}),
        tools: [],
        createdAt: Date.now(),
      };
      const nextCached = [...prevCached, optimisticUserMsg].slice(-50);
      const nextTitle = existing?.title || deriveSessionTitle(input.text, input.studioFocus);

      if (existing) {
        await database.db
          .update(workspaceCodingSession)
          .set({
            runtimeAttemptId: target.attemptID,
            opencodeSessionId: sessionID,
            title: nextTitle,
            state: "working",
            activePromptId: promptID,
            modelId: resolvedModel.modelId,
            modelConnection: resolvedModel.modelConnection,
            lastError: null,
            lastCheckpointTree: promptID,
            cachedMessages: nextCached as unknown as Array<Record<string, unknown>>,
            updatedAt: query`now()`,
          })
          .where(eq(workspaceCodingSession.id, rowID));
      } else {
        await database.db.insert(workspaceCodingSession).values({
          id: rowID,
          workspaceId: workspaceID,
          space,
          title: nextTitle,
          runtimeAttemptId: target.attemptID,
          opencodeSessionId: sessionID,
          state: "working",
          activePromptId: promptID,
          modelId: resolvedModel.modelId,
          modelConnection: resolvedModel.modelConnection,
          lastError: null,
          lastCheckpointTree: promptID,
          cachedMessages: nextCached as unknown as Array<Record<string, unknown>>,
        });
      }

      const focusPrefix = input.studioFocus
        ? `[Kabiro Focus: studio=${input.studioFocus.studio}, kind=${input.studioFocus.kind}, label="${input.studioFocus.label}"${input.studioFocus.subtitle ? `, detail="${input.studioFocus.subtitle}"` : ""}${input.studioFocus.meta ? `, meta=${JSON.stringify(input.studioFocus.meta)}` : ""}]\n\n`
        : "";

      try {
        await client.session.prompt(
          {
            sessionID,
            id: promptID,
            text: `${focusPrefix}${input.text}`,
            delivery: "queue",
            resume: true,
          },
          { signal: AbortSignal.timeout(10_000) },
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not send coding prompt";
        await database.db
          .update(workspaceCodingSession)
          .set({
            state: "failed",
            activePromptId: null,
            lastError: message,
            updatedAt: query`now()`,
          })
          .where(eq(workspaceCodingSession.id, rowID));
        throw new CommandError("unavailable", message);
      }

      startWatcher(rowID, target.attemptID, sessionID, nextCached);
      return this.view(userID, workspaceID, { space, sessionId: rowID });
    },

    async stop(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(workspaceID, userID, true);
      const sessions = await loadSessions(workspaceID, space);
      const session =
        (options.sessionId ? sessions.find((s) => s.id === options.sessionId) : undefined) ??
        sessions[0];
      if (session) {
        stopWatcher(session.id);
        if (target.attemptID && hub.connected(target.attemptID)) {
          try {
            await clientFor(target.attemptID).session.interrupt(
              { sessionID: session.opencodeSessionId },
              { signal: AbortSignal.timeout(4_000) },
            );
          } catch {
            /* Ignore if already idle */
          }
        }
        await database.db
          .update(workspaceCodingSession)
          .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
          .where(eq(workspaceCodingSession.id, session.id));
      }
      return this.view(userID, workspaceID, {
        space,
        ...(session?.id ? { sessionId: session.id } : {}),
      });
    },

    async reset(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(workspaceID, userID, true);
      const newRowID = crypto.randomUUID();
      await database.db.insert(workspaceCodingSession).values({
        id: newRowID,
        workspaceId: workspaceID,
        space,
        title: "",
        runtimeAttemptId: target.attemptID ?? null,
        opencodeSessionId: newSessionID(),
        state: "idle",
        cachedMessages: [],
      });
      return this.view(userID, workspaceID, { space, sessionId: newRowID });
    },

    async undoLast(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(workspaceID, userID, true);
      if (!target.attemptID || !hub.connected(target.attemptID)) {
        throw new CommandError("unavailable", "Workspace must be awake to undo the last turn.");
      }
      const sessions = await loadSessions(workspaceID, space);
      const session =
        (options.sessionId ? sessions.find((s) => s.id === options.sessionId) : undefined) ??
        sessions[0];
      if (!session?.lastCheckpointTree) {
        throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
      }
      const client = clientFor(target.attemptID);
      await client.session.revert.stage(
        {
          sessionID: session.opencodeSessionId,
          messageID: session.lastCheckpointTree,
        },
        { signal: AbortSignal.timeout(10_000) },
      );
      await client.session.revert.commit(
        { sessionID: session.opencodeSessionId },
        { signal: AbortSignal.timeout(10_000) },
      );
      await database.db
        .update(workspaceCodingSession)
        .set({ lastCheckpointTree: null, updatedAt: query`now()` })
        .where(eq(workspaceCodingSession.id, session.id));
      await database.client`SELECT kabiro.touch_read_version(${target.projectID}::uuid, 'system', ${target.projectID}::uuid), kabiro.touch_read_version(${target.projectID}::uuid, 'agents', ${target.projectID}::uuid)`;
      return this.view(userID, workspaceID, { space, sessionId: session.id });
    },

    async diffFile(
      userID: string,
      workspaceID: string,
      path: string,
    ): Promise<{ path: string; diff: string }> {
      await resolveWorkspace(workspaceID, userID, false);
      const res = await git.diff(workspaceID, userID, path);
      return { path, diff: res.diff };
    },

    async discard(
      userID: string,
      workspaceID: string,
      path?: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(workspaceID, userID, true);
      if (path) {
        await git.mutate(workspaceID, userID, "discard", {
          commandID: crypto.randomUUID(),
          path,
        });
      } else {
        const status = await readGitStatus(workspaceID, userID);
        for (const item of status?.files ?? []) {
          await git.mutate(workspaceID, userID, "discard", {
            commandID: crypto.randomUUID(),
            path: item.path,
          });
        }
      }
      await database.client`SELECT kabiro.touch_read_version(${target.projectID}::uuid, 'system', ${target.projectID}::uuid), kabiro.touch_read_version(${target.projectID}::uuid, 'agents', ${target.projectID}::uuid)`;
      return this.view(userID, workspaceID, {
        space,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      });
    },

    async shipToReview(
      userID: string,
      workspaceID: string,
      rawInput?: z.input<typeof personalCodingShipInput>,
    ): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
      const input = personalCodingShipInput.parse(rawInput ?? {});
      const space: PersonalCodingSpace = input.space ?? "system";
      const target = await resolveWorkspace(workspaceID, userID, true);
      if (!target.attemptID || !hub.connected(target.attemptID)) {
        throw new CommandError("unavailable", "Workspace must be awake to ship changes.");
      }

      const status = await readGitStatus(workspaceID, userID);
      if (!status) {
        throw new CommandError("unavailable", "Could not read Git status from workspace.");
      }
      const onDefaultBranch =
        !status.branch || status.branch === "main" || status.branch === "master";
      if (status.files.length === 0 && (onDefaultBranch || (status.commits?.length ?? 0) === 0)) {
        throw new CommandError("conflict", "There are no workspace changes to ship.");
      }

      const spaceLabel =
        space === "system" ? "System Studio" : space === "agents" ? "Agents Studio" : "Workspace";
      const title =
        input.title?.trim() ||
        `${spaceLabel}: update ${
          status.files
            .slice(0, 2)
            .map((c) => c.path)
            .join(", ") || status.branch
        }`.slice(0, 180);

      const shortId = crypto.randomUUID().slice(0, 6);
      const expectedHead = status.head;
      let branch = status.branch;
      if (onDefaultBranch || branch.startsWith("kabiro/")) {
        branch = `studio/${space}-${shortId}`;
        await git.mutate(workspaceID, userID, "branch-create", {
          commandID: crypto.randomUUID(),
          targetBranch: branch,
          ...(expectedHead ? { expectedHead } : {}),
        });
      }

      if (status.files.length > 0) {
        for (const item of status.files) {
          await git.mutate(workspaceID, userID, "stage", {
            commandID: crypto.randomUUID(),
            path: item.path,
            ...(expectedHead ? { expectedHead } : {}),
          });
        }
        await git.mutate(workspaceID, userID, "commit", {
          commandID: crypto.randomUUID(),
          message: title,
          ...(expectedHead ? { expectedHead } : {}),
        });
      }
      const postCommitStatus = (await readGitStatus(workspaceID, userID)) ?? status;
      const commitSha = postCommitStatus.head || status.head || "0".repeat(40);
      await git.mutate(workspaceID, userID, "push", {
        commandID: crypto.randomUUID(),
        ...(postCommitStatus.head ? { expectedHead: postCommitStatus.head } : {}),
      });
      const baseSha = status.head || commitSha;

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
          .where(eq(projectTable.id, target.projectID))
          .limit(1);
        const now = new Date();

        await db.insert(ticket).values({
          id: ticketId,
          projectId: target.projectID,
          title,
          description: `Live ${spaceLabel} change on branch \`${branch}\` (${proj?.slug ?? "project"}).`,
          state: "ready",
          createdBy: userID,
          createdAt: now,
          updatedAt: now,
        });

        await db.insert(requirementRevision).values({
          id: revisionId,
          ticketId,
          ordinal: 1,
          canonicalContent: canonicalSpec,
          contentDigest,
          createdBy: userID,
          createdAt: now,
        });

        await db.insert(requirementApproval).values({
          id: approvalId,
          ticketId,
          requirementRevisionId: revisionId,
          approvedBy: userID,
          approvedAt: now,
        });

        await db.insert(change).values({
          id: changeId,
          projectId: target.projectID,
          ticketId,
          requirementApprovalId: approvalId,
          branchName: branch,
          baseSha,
          state: "active",
          createdBy: userID,
          createdAt: now,
        });

        await tx`SELECT kabiro.touch_read_version(${target.projectID}::uuid, 'system', ${target.projectID}::uuid), kabiro.touch_read_version(${target.projectID}::uuid, 'agents', ${target.projectID}::uuid), kabiro.touch_read_version(${target.projectID}::uuid, 'review', ${ticketId}::uuid)`;
      });

      return { ticketId, changeId, branch, commitSha };
    },
  };
}
