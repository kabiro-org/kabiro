import { and, desc, eq, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  developmentWorkspace,
  modelSettings as modelSettingsTable,
  runtimeAttempt,
  workspaceCodingSession,
} from "#db/schema";
import { projectDevelopmentAuthorityIn } from "../access/authority";
import { workspaceAuthorityIn } from "../access/workspace";
import { createOpenCodeClient, readOpenCodeWorkspace } from "../agent/api";
import { CommandError } from "../command-error";
import { createModelSettingsController } from "../models/api";
import type { RuntimeHub } from "../runtime/transport-api";
import type { PersonalCodingMessage, PersonalCodingTool, PersonalCodingView } from "./contracts";

export const personalCodingPromptInput = z.strictObject({
  text: z.string().trim().min(1).max(32_000),
  mode: z.enum(["build", "plan"]).default("build"),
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
    role: string;
    time?: { created?: number };
    parts?: ReadonlyArray<Record<string, unknown>>;
  }>,
): PersonalCodingMessage[] {
  const out: PersonalCodingMessage[] = [];
  for (const item of raw) {
    if (item.role !== "user" && item.role !== "assistant") continue;
    const textParts: string[] = [];
    const tools: PersonalCodingTool[] = [];
    for (const part of item.parts ?? []) {
      if (part["type"] === "text" && typeof part["text"] === "string") {
        textParts.push(part["text"]);
      } else if (part["type"] === "tool" && typeof part["tool"] === "string") {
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
          name: part["tool"],
          status: typeof stateObj?.["status"] === "string" ? stateObj["status"] : "completed",
          ...(filePath ? { filePath } : {}),
        });
      }
    }
    const text = textParts.join("\n").trim();
    if (!text && tools.length === 0) continue;
    out.push({
      id: item.id,
      role: item.role,
      text,
      tools,
      createdAt: item.time?.created ?? Date.now(),
    });
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request">,
) {
  const modelSettings = createModelSettingsController(database);

  async function resolveWorkspace(workspaceID: string, userID: string, write = false) {
    await database.client.begin((sql) => workspaceAuthorityIn(sql, workspaceID, userID, write));
    const [row] = await database.db
      .select({
        workspaceID: developmentWorkspace.id,
        projectID: developmentWorkspace.projectId,
        attemptID: runtimeAttempt.id,
      })
      .from(developmentWorkspace)
      .innerJoin(
        runtimeAttempt,
        and(
          eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
          eq(runtimeAttempt.state, "ready"),
          isNull(runtimeAttempt.stopIntendedAt),
        ),
      )
      .where(
        and(eq(developmentWorkspace.id, workspaceID), eq(developmentWorkspace.kind, "personal")),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    if (!row) return null;
    await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, row.projectID));
    return row;
  }

  function clientFor(attemptID: string) {
    return createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path));
  }

  async function syncRunningState(
    workspaceID: string,
    attemptID: string,
    sessionID: string,
  ): Promise<"idle" | "working" | "failed"> {
    try {
      const client = clientFor(attemptID);
      const active = await client.session.active({
        signal: AbortSignal.timeout(4_000),
      });
      const busy = Boolean(active[sessionID]);
      if (!busy) {
        await database.db
          .update(workspaceCodingSession)
          .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
          .where(
            and(
              eq(workspaceCodingSession.workspaceId, workspaceID),
              eq(workspaceCodingSession.opencodeSessionId, sessionID),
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

  return {
    async view(userID: string, workspaceID: string): Promise<PersonalCodingView> {
      const target = await resolveWorkspace(workspaceID, userID, false);
      if (!target || !hub.connected(target.attemptID)) {
        return {
          workspaceID,
          state: "unavailable",
          sessionID: null,
          modelId: null,
          lastError: null,
          messages: [],
        };
      }
      const [session] = await database.db
        .select()
        .from(workspaceCodingSession)
        .where(eq(workspaceCodingSession.workspaceId, workspaceID));
      if (!session) {
        return {
          workspaceID,
          state: "idle",
          sessionID: null,
          modelId: null,
          lastError: null,
          messages: [],
        };
      }
      let state: "idle" | "working" | "failed" = session.state;
      if (state === "working") {
        state = await syncRunningState(workspaceID, target.attemptID, session.opencodeSessionId);
      }
      let messages: PersonalCodingMessage[] = [];
      try {
        const client = clientFor(target.attemptID);
        const listed = await client.message.list(
          { sessionID: session.opencodeSessionId, limit: 80, order: "desc" },
          { signal: AbortSignal.timeout(5_000) },
        );
        messages = projectMessages(listed.data as never);
      } catch {
        // Session may not be created on this container generation yet.
      }
      return {
        workspaceID,
        state,
        sessionID: session.opencodeSessionId,
        modelId: session.modelId,
        lastError: session.lastError,
        messages,
      };
    },

    async prompt(
      userID: string,
      workspaceID: string,
      raw: z.infer<typeof personalCodingPromptInput>,
    ): Promise<PersonalCodingView> {
      const input = personalCodingPromptInput.parse(raw);
      const target = await resolveWorkspace(workspaceID, userID, true);
      if (!target || !hub.connected(target.attemptID)) {
        throw new CommandError("unavailable", "Open your Personal Workspace before coding");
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

      const [existing] = await database.db
        .select()
        .from(workspaceCodingSession)
        .where(eq(workspaceCodingSession.workspaceId, workspaceID));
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
          "Coding Agent is starting in your Personal Workspace. Restart or reopen the workspace if this persists.",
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
            title: "Personal Workspace Coding",
            location,
            model: { providerID: "kabiro", id: resolvedModel.modelId },
            permissions,
          },
          { signal: AbortSignal.timeout(8_000) },
        );
      }

      await database.db
        .insert(workspaceCodingSession)
        .values({
          workspaceId: workspaceID,
          runtimeAttemptId: target.attemptID,
          opencodeSessionId: sessionID,
          state: "working",
          activePromptId: promptID,
          modelId: resolvedModel.modelId,
          modelConnection: resolvedModel.modelConnection,
          lastError: null,
        })
        .onConflictDoUpdate({
          target: workspaceCodingSession.workspaceId,
          set: {
            runtimeAttemptId: target.attemptID,
            opencodeSessionId: sessionID,
            state: "working",
            activePromptId: promptID,
            modelId: resolvedModel.modelId,
            modelConnection: resolvedModel.modelConnection,
            lastError: null,
            updatedAt: query`now()`,
          },
        });

      try {
        await client.session.prompt(
          {
            sessionID,
            id: promptID,
            text: input.text,
            delivery: "queue",
            resume: true,
          },
          { signal: AbortSignal.timeout(10_000) },
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not send coding prompt";
        await database.db
          .update(workspaceCodingSession)
          .set({ state: "failed", lastError: message, updatedAt: query`now()` })
          .where(eq(workspaceCodingSession.workspaceId, workspaceID));
        throw new CommandError("unavailable", message);
      }

      return this.view(userID, workspaceID);
    },

    async stop(userID: string, workspaceID: string): Promise<PersonalCodingView> {
      const target = await resolveWorkspace(workspaceID, userID, true);
      const [session] = await database.db
        .select()
        .from(workspaceCodingSession)
        .where(eq(workspaceCodingSession.workspaceId, workspaceID));
      if (target && session && hub.connected(target.attemptID)) {
        try {
          await clientFor(target.attemptID).session.interrupt(
            { sessionID: session.opencodeSessionId },
            { signal: AbortSignal.timeout(5_000) },
          );
        } catch {
          // Best-effort abort.
        }
      }
      if (session) {
        await database.db
          .update(workspaceCodingSession)
          .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
          .where(eq(workspaceCodingSession.workspaceId, workspaceID));
      }
      return this.view(userID, workspaceID);
    },

    async reset(userID: string, workspaceID: string): Promise<PersonalCodingView> {
      await resolveWorkspace(workspaceID, userID, true);
      const nextID = newSessionID();
      await database.db
        .insert(workspaceCodingSession)
        .values({
          workspaceId: workspaceID,
          opencodeSessionId: nextID,
          state: "idle",
          activePromptId: null,
          lastError: null,
        })
        .onConflictDoUpdate({
          target: workspaceCodingSession.workspaceId,
          set: {
            opencodeSessionId: nextID,
            state: "idle",
            activePromptId: null,
            lastError: null,
            updatedAt: query`now()`,
          },
        });
      return this.view(userID, workspaceID);
    },
  };
}
