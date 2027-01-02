import { describe, expect, spyOn, test } from "bun:test";
import type { FormInfo } from "@opencode/client";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import {
  authUser,
  installationSetting,
  libraryChoice,
  libraryItem,
  type ticket,
  usagePeriodTotal,
  workspace,
  workspaceCodingSession,
} from "#db/schema";
import { usageMonthPeriodKey } from "../../platform/usage/journal";
import type { CodingAdmission } from "#domain/agent-execution";
import { requirementContentInput } from "#domain/requirement";
import { runtimeBuildBrowserToken } from "#domain/runtime";
import { type createOpenCodeSessions, createWorkspaceDispatch } from "../../agents/agent/api";
import { createBuildBrowserController } from "../../agents/agent/browser-controller";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import type { createModelsController } from "../../agents/models/api";
import { nativeSkillManifest } from "../../agents/skills/api";
import { MCP_LIMITS } from "../../integrations/mcp/controller";
import {
  createPersonalCoding,
  offlineWorkspaceState,
  parseDirtyFiles,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  projectPendingForm,
  sessionPermissionsForMode,
} from "./personal-coding";
import type { createPersonalGit } from "./personal-git";
import { shipWorkspaceToReview } from "./ship-to-review";
import { mergePersonalCodingView } from "./personal-coding-state";
import type { PersonalCodingView } from "./contracts";

test.each(["incremental", "snapshot", "rewind", "switch"] as const)(
  "Personal history survives %s responses without retaining removed messages",
  (kind) => {
    const message = (id: string) => ({ id, role: "user" as const, text: id, at: 1 });
    const previous: PersonalCodingView = {
      workspaceID: "workspace",
      sessionId: "session",
      sessionTitle: "Title",
      modelId: null,
      availableModels: [],
      sessions: [],
      available: true,
      workspaceState: "ready",
      state: "idle",
      lastError: null,
      messages: [message("old"), message("middle"), message("tail")],
      hasMoreMessages: true,
      olderCursor: "older-native",
      pendingForm: null,
      dirtyFiles: [],
      branch: null,
      canUndoLast: false,
    };
    const next: PersonalCodingView = {
      ...previous,
      olderCursor: "head-native",
      messages:
        kind === "rewind"
          ? [message("middle")]
          : [message("middle"), message("tail"), message("new")],
      ...(kind === "incremental"
        ? {
            incremental: true,
            afterMessageId: "middle",
            messages: [message("tail"), message("new")],
          }
        : {}),
      ...(kind === "switch" ? { sessionId: "another" } : {}),
    };
    const merged = mergePersonalCodingView(previous, next);
    expect(merged.messages.map((m) => m.id)).toEqual(
      kind === "rewind"
        ? ["old", "middle"]
        : kind === "switch"
          ? ["middle", "tail", "new"]
          : ["old", "middle", "tail", "new"],
    );
    expect(merged.olderCursor).toBe(kind === "switch" ? "head-native" : "older-native");
    const older = mergePersonalCodingView(
      previous,
      { ...previous, messages: [message("ancient"), message("old")], olderCursor: "oldest-native" },
      { beforeCursor: "older-native" },
    );
    expect(older.messages.map((m) => m.id)).toEqual(["ancient", "old", "middle", "tail"]);
    expect(older.olderCursor).toBe("oldest-native");
  },
);

type Database = ReturnType<typeof createDatabase>;
type ShippedTicket = typeof ticket.$inferInsert;
function shipDatabase(records: ShippedTicket[], beforeInsert?: (record: ShippedTicket) => void) {
  const tx = {
    select: () => {
      let matched: ShippedTicket[] = [];
      const query = {
        from: () => query,
        where: (condition: SQL) => {
          const { params } = new PgDialect().sqlToQuery(condition);
          matched = records.filter(
            (record) => params.includes(record.id) || params.includes(record.branchName),
          );
          return query;
        },
        limit: async () =>
          matched.map((record) => ({
            id: record.id,
            head: record.headSha,
            branch: record.branchName,
            base: record.baseSha,
          })),
      };
      return query;
    },
    insert: () => ({
      values: async (record: ShippedTicket) => {
        beforeInsert?.(record);
        records.push(record);
      },
    }),
    execute: async () => [],
  };
  return {
    db: { ...tx, transaction: async (work: (db: typeof tx) => Promise<unknown>) => work(tx) },
  } as unknown as Database;
}

const [WORKSPACE_ID, PROJECT_ID, USER_ID, OC_SESSION_ID] = [
  "01994a7d-0000-7000-8000-000000000010",
  "01994a7d-0000-7000-8000-000000000020",
  "01994a7d-0000-7000-8000-000000000030",
  "ses_interview_001",
];

describe("personal coding schemas, permissions, forms, state & ship", () => {
  test.each(["personal", "ticket", "plan", "list-failed", "disconnect-failed", "many"] as const)(
    "workspace injects native and zero-secret MCPs for %s",
    async (kind) => {
      const additions: Array<{
        server: string;
        config: { url: string; headers: Record<string, string> };
      }> = [];
      const disconnected: string[] = [];
      const logs = spyOn(console, "error").mockImplementation(() => {});
      let libraryReads = 0;
      let inFlight = 0,
        peak = 0;
      const mcpId = "01994a7d-0000-7000-8000-000000000099";
      const ids = Array.from(
        { length: kind === "many" ? 8 : 1 },
        (_, index) => `01994a7d-0000-7000-8000-${String(99 + index).padStart(12, "0")}`,
      );
      const db = {
        select: () => {
          let table: unknown;
          const rows = () =>
            table === authUser
              ? [
                  {
                    projectId: PROJECT_ID,
                    disabledAt: null,
                    administratorSince: new Date(),
                    role: "developer",
                    manageProject: true,
                  },
                ]
              : table === libraryChoice
                ? ids.map((libraryId) => ({
                    libraryId,
                    scope: "system",
                    role: "build",
                    state: "enable",
                  }))
                : table === libraryItem
                  ? [
                      {
                        id: mcpId,
                        kind: "mcp",
                        scope: "system",
                        ownerId: null,
                        projectId: null,
                        latestRevision: 1,
                        currentContent: {
                          key: "external",
                          name: "External",
                          description: "External tools",
                          provider: "custom",
                          endpoint: "https://example.com/mcp",
                          roles: ["build"],
                          authType: "none",
                        },
                      },
                    ].flatMap((row) =>
                      ids.map((id, index) => ({
                        ...row,
                        id,
                        currentContent: {
                          ...row.currentContent,
                          key: index === 0 ? "external" : `external-${index}`,
                        },
                      })),
                    )
                  : [];
          const chain = {
            from: (value: unknown) => {
              table = value;
              if (value === libraryItem) libraryReads++;
              return chain;
            },
            innerJoin: () => chain,
            leftJoin: () => chain,
            where: () => chain,
            orderBy: () => chain,
            limit: () => chain,
            // biome-ignore lint/suspicious/noThenProperty: Match Drizzle's thenable query.
            then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows()).then(resolve),
          };
          return chain;
        },
      };
      const hub = {
        parentOperation: async () => ({ data: "" }),
        request: async (_id: string, _channel: string, req: Request, path: string) => {
          if (path === "/api/location")
            return Response.json({ directory: "/workspace", project: { directory: "/workspace" } });
          if (path === "/api/mcp") {
            if (kind === "list-failed") throw new Error("list offline");
            return Response.json({
              data: [{ name: "mcp_disabled", status: { status: "connected" } }],
            });
          }
          if (path.endsWith("/disconnect")) {
            disconnected.push(path);
            if (kind === "disconnect-failed") throw new Error("disconnect offline");
            return Response.json({});
          }
          if (path.startsWith("/api/experimental/mcp/")) {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await Promise.resolve();
            await Promise.resolve();
            additions.push({
              server: path.split("/").at(-1) as string,
              config: (await req.json()).config,
            });
            inFlight--;
            return new Response(null, { status: 204 });
          }
          return Response.json({ data: [{ providerID: "kabiro", id: "model" }] });
        },
      };
      const sessions = { ensure: async () => {}, prompt: async () => {} } as unknown as ReturnType<
        typeof createOpenCodeSessions
      >;
      try {
        await createWorkspaceDispatch(
          { db } as unknown as Database,
          hub,
          sessions,
        )({
          workspaceID: WORKSPACE_ID,
          workspaceActorUID: "actor",
          personal: kind !== "ticket",
          mode: kind === "plan" ? "plan" : "build",
          signal: AbortSignal.timeout(3000),
          authorized: () => true,
          session: { sessionID: OC_SESSION_ID, title: "Coding", modelID: "model", permissions: [] },
          prompt: { sessionID: OC_SESSION_ID, id: "prompt", text: "Build" },
          usage: { operationID: "turn", projectID: PROJECT_ID, userID: USER_ID, modelID: "model" },
        });
        expect(additions.map((a) => a.server).sort()).toEqual(
          kind === "plan"
            ? ["kabiro"]
            : [
                "kabiro",
                ...ids.map((_, index) => (index === 0 ? "mcp_external" : `mcp_external-${index}`)),
              ].sort(),
        );
        if (kind === "plan") expect(libraryReads).toBe(0);
        expect(additions.find((a) => a.server === "kabiro")?.config.url).toContain(
          `/internal/kabiro-mcp/${WORKSPACE_ID}`,
        );
        if (kind !== "plan")
          expect(additions.find((a) => a.server === "mcp_external")?.config.url).toContain(
            `/internal/mcp-proxy/${WORKSPACE_ID}/${mcpId}`,
          );
        expect(JSON.stringify(additions)).not.toContain("https://example.com");
        expect(disconnected).toHaveLength(kind === "list-failed" ? 0 : 1);
        if (kind === "list-failed" || kind === "disconnect-failed") expect(logs).toHaveBeenCalled();
        expect(peak).toBeLessThanOrEqual(MCP_LIMITS.concurrency);
        if (kind === "many") expect(peak).toBe(MCP_LIMITS.concurrency);
      } finally {
        logs.mockRestore();
      }
    },
  );
  test.each(["ticket-empty", "personal-empty", "ticket-skills"] as const)(
    "shared dispatch preserves skill installation contract: %s",
    async (kind) => {
      const manifest = nativeSkillManifest([]);
      expect(manifest.digest).toMatch(/^[a-f0-9]{64}$/);
      const installs: Array<Record<string, unknown>> = [];
      const hub = {
        parentOperation: async (_id: string, op: Record<string, unknown>) => {
          installs.push(JSON.parse(String(op["data"])));
          return { data: "" };
        },
        request: async (_id: string, _channel: string, _request: Request, path: string) => {
          if (path === "/api/location")
            return Response.json({ directory: "/workspace", project: { directory: "/workspace" } });
          return Response.json({ data: [{ providerID: "kabiro", id: "model" }] });
        },
      };
      const sessions = { ensure: async () => {}, prompt: async () => {} } as unknown as ReturnType<
        typeof createOpenCodeSessions
      >;
      const dispatch = createWorkspaceDispatch({ db: {} } as unknown as Database, hub, sessions);
      for (let i = 0; i < 2; i++)
        await dispatch({
          workspaceID: WORKSPACE_ID,
          workspaceActorUID: "actor",
          signal: AbortSignal.timeout(1_000),
          authorized: () => true,
          session: { sessionID: OC_SESSION_ID, title: "Coding", modelID: "model", permissions: [] },
          prompt: { sessionID: OC_SESSION_ID, id: `prompt-${i}`, text: "Build" },
          usage: { operationID: "turn", projectID: PROJECT_ID, userID: USER_ID, modelID: "model" },
          skillManifest: {
            ...manifest,
            ...(kind === "personal-empty" && { replace: true }),
            ...(kind === "ticket-skills" && { files: [{ path: "skill/SKILL.md", body: "skill" }] }),
          },
        });
      expect(installs).toHaveLength(kind === "ticket-empty" ? 0 : 1);
      if (kind === "personal-empty")
        expect(installs[0]).toMatchObject({ replace: true, files: [] });
      if (kind === "ticket-skills") expect(installs[0]?.["replace"]).toBeUndefined();
    },
  );
  test.each([false, true] as const)(
    "workspace dispatch skips redundant setup on warm actor and re-reconciles on disconnect=%s",
    async (disconnect) => {
      const paths: string[] = [];
      let listener:
        | ((id: string, ev: "connected" | "ready" | "source-ready" | "disconnected") => void)
        | undefined;
      const hub = {
        onConnectivityChange: (
          fn: (id: string, ev: "connected" | "ready" | "source-ready" | "disconnected") => void,
        ) => {
          listener = fn;
          return () => {
            listener = undefined;
            return undefined;
          };
        },
        parentOperation: async () => ({ data: "" }),
        request: async (_id: string, _channel: string, _req: Request, path: string) => {
          paths.push(path);
          if (path === "/api/location")
            return Response.json({ directory: "/workspace", project: { directory: "/workspace" } });
          if (path === "/api/mcp") return Response.json({ data: [] });
          if (path.startsWith("/api/experimental/mcp/")) return new Response(null, { status: 204 });
          if (path === "/api/experimental/config") return new Response(null, { status: 204 });
          return Response.json({ data: [{ providerID: "kabiro", id: "model" }] });
        },
      };
      const sessions = { ensure: async () => {}, prompt: async () => {} } as unknown as ReturnType<
        typeof createOpenCodeSessions
      >;
      const dispatch = createWorkspaceDispatch({ db: {} } as unknown as Database, hub, sessions);
      const runTurn = (id: string) =>
        dispatch({
          workspaceID: WORKSPACE_ID,
          workspaceActorUID: "actor-epoch-1",
          mode: "plan",
          subagentModelID: "fast",
          signal: AbortSignal.timeout(1_000),
          authorized: () => true,
          session: { sessionID: OC_SESSION_ID, title: "Coding", modelID: "model", permissions: [] },
          prompt: { sessionID: OC_SESSION_ID, id, text: "Inspect" },
          usage: { operationID: id, projectID: PROJECT_ID, userID: USER_ID, modelID: "model" },
        });
      await runTurn("turn-1");
      const firstCount = paths.length;
      expect(firstCount).toBeGreaterThanOrEqual(4);
      if (disconnect) listener?.(WORKSPACE_ID, "disconnected");
      await runTurn("turn-2");
      expect(paths.length).toBe(disconnect ? firstCount * 2 : firstCount);
    },
  );
  test.each(["queued", "concurrent", "no-apps", "no-admission"] as const)(
    "native personal browser admission: %s",
    async (scenario) => {
      let activeSessions = scenario === "no-admission" ? [] : [OC_SESSION_ID, "ses_second"];
      const turnID = WORKSPACE_ID;
      const closed: string[] = [];
      const record = {
        sessionID: OC_SESSION_ID,
        userID: USER_ID,
        projectID: PROJECT_ID,
        spec: {
          systemContract:
            scenario === "no-apps"
              ? null
              : {
                  version: 1,
                  primaryApp: "web",
                  apps: [
                    {
                      id: "web",
                      label: "Web",
                      command: ["bun", "run", "dev"],
                      port: 3000,
                      healthPath: "/",
                    },
                  ],
                },
        },
      };
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        limit: async () =>
          activeSessions.length ? [{ ...record, sessionID: activeSessions[0] }] : [],
      };
      let authorityReads = 0;
      const database = {
        db: {
          select: () => {
            authorityReads++;
            return query;
          },
          update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
        },
      } as unknown as Database;
      const native = {
        connectorURL: "http://kabiro.internal",
        prepare: async () => {},
        operation: async () => ({}),
        close: async (session: { turnID: string }) => {
          closed.push(session.turnID);
        },
      };
      const browser = createBuildBrowserController(database, "secret", native);
      try {
        const preparation = browser.prepare(turnID);
        if (scenario === "no-apps" || scenario === "no-admission") {
          await expect(preparation).rejects.toBeDefined();
          return;
        }
        const grant = await preparation;
        const bearer = `Bearer ${runtimeBuildBrowserToken("secret", WORKSPACE_ID, 1)}`;
        expect(grant.runtimeEndpoint).toContain(
          `/internal/build-browser/${WORKSPACE_ID}/${turnID}`,
        );
        expect(await browser.authorizeRuntime(WORKSPACE_ID, turnID, "Bearer invalid")).toBeNull();
        expect(
          (await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer))?.session.agentSessionID,
        ).toBe(OC_SESSION_ID);
        const first = (await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer))?.session;
        expect(authorityReads).toBe(1);
        if (first) first.app = "web";
        activeSessions = [scenario === "queued" ? OC_SESSION_ID : "ses_second"];
        expect(await browser.prepare(turnID)).toEqual(grant);
        expect((await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer))?.session).toBe(first);
        expect(first?.app).toBe("web");
        expect(authorityReads).toBe(2);
        expect(await browser.authorizeRuntime(WORKSPACE_ID, "other-turn", bearer)).toBeNull();
        if (scenario === "queued") await browser.revokeUser(USER_ID);
        else await browser.revokeProjectUser(PROJECT_ID, USER_ID);
        expect(await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer)).toBeNull();
        expect(authorityReads).toBe(2);
        await browser.closeTurn(turnID);
        expect(closed).toEqual([turnID]);
        expect(await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer, "facade")).toBeNull();
        activeSessions = ["ses_third"];
        expect(await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer, "facade")).toBeNull();
        await browser.prepare(turnID);
        expect(
          (await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer))?.session.agentSessionID,
        ).toBe("ses_third");
        await browser.revokeWorkspace(WORKSPACE_ID);
        expect(await browser.authorizeRuntime(WORKSPACE_ID, turnID, bearer, "facade")).toBeNull();
      } finally {
        browser.close();
      }
    },
  );
  test.each(["closeTurn", "recover"] as const)(
    "personal browser reopen waits for slow %s and rejects stray HTTP authorization",
    async (action) => {
      const closeStarted = Promise.withResolvers<void>();
      const finishClose = Promise.withResolvers<void>();
      const prepareRead = Promise.withResolvers<void>();
      let waitingForReopen = false;
      let closes = 0;
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        limit: async () => {
          if (waitingForReopen) prepareRead.resolve();
          return [
            {
              sessionID: OC_SESSION_ID,
              userID: USER_ID,
              spec: {
                systemContract: {
                  version: 1,
                  primaryApp: "web",
                  apps: [
                    {
                      id: "web",
                      label: "Web",
                      command: ["bun", "run", "dev"],
                      port: 3000,
                      healthPath: "/",
                    },
                  ],
                },
              },
            },
          ];
        },
      };
      const database = {
        db: {
          select: () => query,
          update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
        },
      } as unknown as Database;
      const browser = createBuildBrowserController(database, "secret", {
        connectorURL: "http://kabiro.internal",
        prepare: async () => {},
        operation: async () => ({}),
        close: async () => {
          if (++closes === 1) {
            closeStarted.resolve();
            await finishClose.promise;
          }
        },
      });
      const bearer = `Bearer ${runtimeBuildBrowserToken("secret", WORKSPACE_ID, 1)}`;
      try {
        await browser.prepare(WORKSPACE_ID);
        const original = (await browser.authorizeRuntime(WORKSPACE_ID, WORKSPACE_ID, bearer))
          ?.session;
        const closing =
          action === "closeTurn" ? browser.closeTurn(WORKSPACE_ID) : browser.recover();
        await closeStarted.promise;
        const duplicateClose = browser.closeTurn(WORKSPACE_ID);
        waitingForReopen = true;
        let reopened = false;
        const opening = browser.prepare(WORKSPACE_ID).then((grant) => {
          reopened = true;
          return grant;
        });
        await prepareRead.promise;
        expect(
          await browser.authorizeRuntime(WORKSPACE_ID, WORKSPACE_ID, bearer, "facade"),
        ).toBeNull();
        expect(reopened).toBe(false);
        finishClose.resolve();
        await Promise.all([closing, duplicateClose, opening]);
        expect(closes).toBe(1);
        const fresh = (await browser.authorizeRuntime(WORKSPACE_ID, WORKSPACE_ID, bearer))?.session;
        expect(fresh?.state).toBe("active");
        expect(fresh).not.toBe(original);
        expect((await browser.authorizeRuntime(WORKSPACE_ID, WORKSPACE_ID, bearer))?.session).toBe(
          fresh,
        );
        await browser.closeTurn(WORKSPACE_ID);
        expect(
          await browser.authorizeRuntime(WORKSPACE_ID, WORKSPACE_ID, bearer, "facade"),
        ).toBeNull();
      } finally {
        finishClose.resolve();
        browser.close();
      }
    },
  );
  test.each(
    (["connected", "absent", "unavailable", "connection-failed", "cold-start"] as const).flatMap(
      (state) => (["queued", "concurrent"] as const).map((layout) => [state, layout] as const),
    ),
  )(
    "personal dispatch syncs skills with browser %s and %s sessions",
    async (browserState, layout) => {
      let actorUID = "actor-1";
      let instructions = "Inspect and implement.";
      let enabled = true;
      let quotaReached = false;
      let fastModelId = "switched-model";
      let nativeModelId: string | undefined;
      let observedSnapshot:
        | Awaited<ReturnType<ReturnType<typeof createOpenCodeSessions>["read"]>>
        | undefined;
      const compactedModels: string[] = [];
      let revokeBeforeConfigure = false;
      const skillID = "01994a7d-0000-7000-8000-000000000040";
      const rows: Array<{
        id: string;
        opencodeSessionId: string;
        offlineTitle: string;
        admission: CodingAdmission | null;
        updatedAt: Date;
      }> = [];
      const admissions: CodingAdmission[] = [];
      const skillContent = () => ({
        key: "inspect",
        name: "Inspect",
        description: "Inspect code",
        roles: ["build"],
        manualOnly: true,
        instructions,
        references: [],
      });
      const db = {
        select: (cols: Record<string, unknown>) => {
          let table: unknown;
          let parameters: unknown[] = [];
          const results = () => {
            if (table === installationSetting)
              return [{ payload: { policy: { monthlyTokens: quotaReached ? 1 : null } } }];
            if (table === usagePeriodTotal) {
              const monthKey = usageMonthPeriodKey("UTC");
              return [
                { scopeKey: "global", periodKey: monthKey, tokens: "1", costMicroUsd: "0" },
                {
                  scopeKey: `project:${PROJECT_ID}`,
                  periodKey: monthKey,
                  tokens: "1",
                  costMicroUsd: "0",
                },
              ];
            }
            if (table === workspace)
              return [
                {
                  workspaceID: WORKSPACE_ID,
                  projectID: PROJECT_ID,
                  kind: "personal",
                  ownerID: USER_ID,
                  actorUid: actorUID,
                  disabledAt: null,
                  administratorSince: null,
                  role: "developer",
                  manageProject: false,
                  available: true,
                },
              ];
            if (table === authUser)
              return [
                {
                  projectId: PROJECT_ID,
                  disabledAt: null,
                  administratorSince: null,
                  role: "developer",
                  manageProject: false,
                },
              ];
            if (table === libraryChoice)
              return enabled
                ? [{ libraryId: skillID, scope: "personal", role: "build", state: "enable" }]
                : (admissions[0]?.skillRevisionIds ?? [skillID]).map((libraryId) => ({
                    libraryId,
                    scope: "personal",
                    role: "build",
                    state: "disable",
                  }));
            if (table === libraryItem)
              return [
                {
                  id: skillID,
                  scope: "personal",
                  ownerId: USER_ID,
                  projectId: null,
                  latestRevision: 1,
                  revision: 1,
                  currentContent: skillContent(),
                  content: skillContent(),
                },
              ];
            if (table === workspaceCodingSession)
              return rows
                .filter((r) => !parameters[1] || r.id === parameters[1])
                .map((r) =>
                  Object.fromEntries(Object.keys(cols).map((k) => [k, r[k as keyof typeof r]])),
                );
            return [];
          };
          const chain = {
            from: (t: unknown) => {
              table = t;
              return chain;
            },
            innerJoin: () => chain,
            leftJoin: () => chain,
            where: (condition: SQL) => {
              parameters = new PgDialect().sqlToQuery(condition).params;
              return chain;
            },
            orderBy: () => chain,
            limit: () => chain,
            // biome-ignore lint/suspicious/noThenProperty: Drizzle queries are intentionally thenable.
            then: (resolve: (value: unknown) => unknown) =>
              Promise.resolve(results()).then(resolve),
          };
          return chain;
        },
        insert: (table: unknown) => ({
          values: (value: (typeof rows)[number]) => {
            if (table === workspaceCodingSession) {
              rows.push({ ...value, updatedAt: new Date() });
              if (value.admission) admissions.push(value.admission);
            }
            return Object.assign(Promise.resolve(), {
              onConflictDoUpdate: () => ({ returning: async () => [] }),
            });
          },
        }),
        update: () => ({
          set: (values: Partial<(typeof rows)[number]>) => ({
            where: (condition: SQL) => {
              const parameters = new PgDialect().sqlToQuery(condition).params;
              const row = rows.find(
                (r) =>
                  r.id === parameters[0] && (!parameters[1] || r.admission?.id === parameters[1]),
              );
              if (row) Object.assign(row, values, { updatedAt: new Date() });
              if (values.admission) admissions.push(values.admission);
              const result = Promise.resolve([]);
              return Object.assign(result, {
                returning: async () => (row ? [{ id: row.id }] : []),
              });
            },
          }),
        }),
        execute: async () => [],
        transaction: async (work: (sql: unknown) => Promise<unknown>) => work(db),
      };
      const database = { db } as unknown as Database;
      const installs: string[] = [];
      const nativeCalls: string[] = [];
      const registrations: string[] = [];
      let modelReady = false;
      let firstProbe = true;
      const hub = {
        connected: () => true,
        parentOperation: async (_id: string, op: Record<string, unknown>) => {
          installs.push(String(op["data"]));
          return { data: "" };
        },
        request: async (_id: string, _channel: string, req: Request, path: string) => {
          nativeCalls.push(path);
          if (path.includes("/mcp/kabiro_browser") && req.method === "PUT")
            registrations.push(path);
          if (path === "/api/location")
            return Response.json({ directory: "/workspace", project: { directory: "/workspace" } });
          if (path === "/api/model") {
            if (browserState === "cold-start" && firstProbe) {
              firstProbe = false;
              return new Response("Agent is starting", { status: 503 });
            }
            modelReady = true;
            return Response.json({
              data: [
                { providerID: "kabiro", id: "personal-model" },
                { providerID: "kabiro", id: "switched-model" },
              ],
            });
          }
          if (path === "/api/mcp")
            return Response.json({
              data: [
                {
                  name: "kabiro_browser",
                  status: { status: browserState === "connection-failed" ? "failed" : "connected" },
                },
              ],
            });
          if (path.includes("/mcp")) return new Response(null, { status: 204 });
          if (path === "/api/info") return Response.json({});
          if (path === "/api/experimental/config" || path === "/api/config")
            return new Response(null, { status: 204 });
          throw new Error(`Unexpected native request ${req.method} ${path}`);
        },
      };
      const prompts: Array<Parameters<ReturnType<typeof createOpenCodeSessions>["prompt"]>[1]> = [];
      const ensured: Array<Parameters<ReturnType<typeof createOpenCodeSessions>["ensure"]>[1]> = [];
      const observations: Array<
        Parameters<ReturnType<typeof createOpenCodeSessions>["execute"]>[3]
      > = [];
      const sessions = {
        ensure: async (_id: string, options: (typeof ensured)[number]) => {
          expect(modelReady).toBe(true);
          ensured.push(options);
          if (revokeBeforeConfigure && rows[0]) rows[0].admission = null;
        },
        prompt: async (_id: string, input: (typeof prompts)[number]) => {
          prompts.push(input);
        },
        execute: async (
          _id: string,
          _sid: string,
          _pid: string,
          options: (typeof observations)[number],
        ) => {
          await options.dispatch?.(options.signal);
          observations.push(options);
          return { done: Promise.resolve() };
        },
        invalidate: () => {},
        recoverOnReady: () => () => {},
        read: async () => {
          if (observedSnapshot) return observedSnapshot;
          throw new Error("No observation yet");
        },
        active: async () => ({}),
        list: async () => [],
        get: async () => ({
          title: "Inspect",
          ...(nativeModelId ? { model: { id: nativeModelId, providerID: "kabiro" } } : {}),
        }),
        compact: async (_id: string, _sessionID: string, _inputID: string, modelId: string) => {
          compactedModels.push(modelId);
        },
        interrupt: async () => "interrupted",
      } as unknown as ReturnType<typeof createOpenCodeSessions>;
      const closedTurns: string[] = [];
      const browser =
        browserState === "absent"
          ? undefined
          : {
              prepare: async () => {
                if (browserState === "unavailable") throw new Error("No Apps available");
                return {
                  sessionID: "browser",
                  attemptID: WORKSPACE_ID,
                  runtimeEndpoint: "http://kabiro/browser",
                  runtimeBearer: "secret",
                };
              },
              closeTurn: async (id: string) => {
                closedTurns.push(id);
              },
            };
      const models = {
        get: async () => ({ models: ["personal-model", "switched-model"] }),
        resolveConnectionForModel: async (_sql: unknown, modelId: string) => ({
          connectionID: modelId === "switched-model" ? WORKSPACE_ID : PROJECT_ID,
        }),
        resolveRole: async () => ({
          modelId: "personal-model",
          modelConnection: { connectionID: PROJECT_ID },
          reasoning: { build: "medium" },
          subagentModelId: fastModelId,
          subagentModelConnection: { connectionID: WORKSPACE_ID },
        }),
      } as unknown as ReturnType<typeof createModelsController>;
      const git = { read: async () => null } as unknown as ReturnType<typeof createPersonalGit>;
      const coding = createPersonalCoding(
        database,
        hub as Parameters<typeof createPersonalCoding>[1],
        models,
        git,
        sessions,
        undefined,
        browser,
      );
      const logs = spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const step of ["first", "cached", "new-actor", "new-manifest"]) {
          if (step === "new-actor") actorUID = "actor-2";
          if (step === "new-manifest") instructions = "Updated guidance";
          await coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({ text: "/inspect Fix it" }),
          );
        }
        expect(installs).toHaveLength(3);
        expect(installs.every((raw) => JSON.parse(raw).replace === true)).toBe(true);
        expect(
          JSON.parse(installs[0] ?? "{}").files.some(
            (f: { path: string }) => f.path === `kabiro-${skillID}/SKILL.md`,
          ),
        ).toBe(true);
        expect(admissions.every((a) => a.skillRevisionIds.includes(skillID))).toBe(true);
        expect(prompts.every((p) => p.skills?.some((s) => s.id === `kabiro-${skillID}`))).toBe(
          true,
        );
        expect(ensured.every((s) => s.location?.directory === "/workspace")).toBe(true);
        expect(nativeCalls.filter((p) => p === "/api/location")).toHaveLength(
          browserState === "cold-start" ? 3 : 2,
        );
        expect(nativeCalls.some((p) => p.includes("/mcp/kabiro_browser"))).toBe(
          browserState === "connected" ||
            browserState === "connection-failed" ||
            browserState === "cold-start",
        );
        if (browserState === "connected" || browserState === "cold-start")
          expect(registrations).toHaveLength(2);
        expect(
          logs.mock.calls.some((args) =>
            String(args[0]).includes("Personal Coding browser connection"),
          ),
        ).toBe(browserState === "unavailable" || browserState === "connection-failed");
        enabled = false;
        await coding.prompt(
          USER_ID,
          WORKSPACE_ID,
          personalCodingPromptInput.parse({ text: "No skills" }),
        );
        const clearing = JSON.parse(installs.at(-1) ?? "{}");
        expect(clearing).toMatchObject({ replace: true, files: [] });
        expect(clearing.digest).toMatch(/^[a-f0-9]{64}$/);
        expect(prompts.at(-1)?.skills).toEqual([]);
        await expect(
          coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({ text: "Unapproved", modelId: "unapproved" }),
          ),
        ).rejects.toThrow("Choose a model from the approved catalogue");
        for (const modelId of ["switched-model", "personal-model"]) {
          await coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({
              text: "Switch model",
              modelId,
              sessionId: rows[0]?.id,
            }),
          );
          expect(admissions.at(-1)?.modelId).toBe(modelId);
          expect(admissions.at(-1)?.modelConnection?.connectionID).toBe(
            modelId === "switched-model" ? WORKSPACE_ID : PROJECT_ID,
          );
          expect(admissions.at(-1)?.subagentModelId).toBe("switched-model");
          expect(ensured.at(-1)?.modelID).toBe(modelId);
        }
        for (const retained of ["removed-model", "switched-model"]) {
          const row = rows[0];
          if (!row?.admission) throw new Error("Missing active admission");
          row.admission = { ...row.admission, modelId: retained };
          await coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({ text: "Retain approved model", sessionId: row.id }),
          );
          expect(admissions.at(-1)?.modelId).toBe(
            retained === "removed-model" ? "personal-model" : retained,
          );
        }
        for (const [retained, admitted] of [
          ["switched-model", false],
          ["removed-model", false],
          [undefined, false],
          ["switched-model", true],
          ["removed-model", true],
        ] as const) {
          const row = rows[0];
          if (!row) throw new Error("Missing session");
          const previous = admissions.at(-1);
          row.admission =
            admitted && previous && retained ? { ...previous, modelId: retained } : null;
          nativeModelId = admitted ? undefined : retained;
          await coding.compactSession(USER_ID, WORKSPACE_ID, { sessionId: row.id });
          const expected = retained === "switched-model" ? retained : "personal-model";
          expect(compactedModels.at(-1)).toBe(expected);
          expect(admissions.at(-1)?.modelConnection?.connectionID).toBe(
            expected === "switched-model" ? WORKSPACE_ID : PROJECT_ID,
          );
        }
        nativeModelId = undefined;
        fastModelId = "removed-fast-model";
        await expect(
          coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({ text: "Reject unapproved fast model" }),
          ),
        ).rejects.toThrow("Choose a model from the approved catalogue");
        fastModelId = "switched-model";
        quotaReached = true;
        await expect(
          coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({ text: "Quota blocked" }),
          ),
        ).rejects.toThrow("Monthly token quota");
        await expect(
          coding.compactSession(USER_ID, WORKSPACE_ID, { sessionId: rows[0]?.id }),
        ).rejects.toThrow("Monthly token quota");
        quotaReached = false;
        fastModelId = "personal-model";
        await expect(
          coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({
              text: "Change fast model while active",
              sessionId: rows[0]?.id,
            }),
          ),
        ).rejects.toThrow("Stop the active coding sessions");
        fastModelId = "switched-model";
        if (layout === "concurrent") {
          await coding.reset(USER_ID, WORKSPACE_ID);
          await coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({ text: "Other session", sessionId: rows[1]?.id }),
          );
        }
        const closesBeforeSettle = closedTurns.length;
        await observations[0]?.onSettled?.({ state: "succeeded" });
        await observations[0]?.release?.();
        expect(closedTurns).toHaveLength(closesBeforeSettle);
        await coding.stop(USER_ID, WORKSPACE_ID, { sessionId: rows[0]?.id });
        if (layout === "concurrent") {
          expect(closedTurns).toHaveLength(closesBeforeSettle);
          await observations.at(-1)?.onSettled?.({ state: "succeeded" });
          expect(closedTurns).toHaveLength(closesBeforeSettle);
          await observations.at(-1)?.release?.();
        }
        if (browserState === "connected" || browserState === "cold-start")
          expect(registrations).toHaveLength(2);
        if (browser) expect(closedTurns.at(-1)).toBe(WORKSPACE_ID);
        enabled = true;
        await coding.prompt(
          USER_ID,
          WORKSPACE_ID,
          personalCodingPromptInput.parse({
            text: "/inspect Continue",
            contextItems: [
              { kind: "file", id: "src/app.ts", label: "app.ts:42-68", meta: { lines: "42-68" } },
            ],
          }),
        );
        expect(prompts.at(-1)?.text).toBe(
          "Context files:\n- @src/app.ts (lines 42-68)\n\n/inspect Continue",
        );
        for (const todos of [
          [],
          [
            { id: "inspect", content: "Inspect", status: "completed" },
            { id: "build", content: "Build", status: "in_progress" },
            { id: "verify", content: "Verify", status: "pending" },
            { id: "skip", content: "Skip", status: "cancelled" },
          ],
        ] satisfies AgentTodoItem[][]) {
          observedSnapshot = {
            state: "idle",
            forms: [],
            work: { session: { title: "Inspect" } },
            outcome: { state: "succeeded" },
            page: {
              data: [
                {
                  id: "user-context",
                  type: "user",
                  time: { created: 1 },
                  text: prompts.at(-1)?.text,
                },
                {
                  id: "assistant-plan",
                  type: "assistant",
                  agent: "build",
                  model: { providerID: "kabiro", id: "personal-model" },
                  time: { created: 2 },
                  content: [
                    {
                      type: "tool",
                      id: "plan-tool",
                      callID: "plan-call",
                      name: "todowrite",
                      time: { created: 2 },
                      state: {
                        status: "completed",
                        input: { todos },
                        output: "Updated plan",
                        time: { start: 2, end: 3 },
                      },
                    },
                  ],
                },
              ],
            },
          } as unknown as NonNullable<typeof observedSnapshot>;
          const projected = await coding.view(USER_ID, WORKSPACE_ID, { sessionId: rows[0]?.id });
          expect(projected.todos).toEqual(todos.length ? todos : undefined);
          expect(projected.messages.find((m) => m.role === "user")?.text).toBe("/inspect Continue");
        }
        observedSnapshot = undefined;
        const configurations = nativeCalls.filter((path) => path.includes("config")).length;
        revokeBeforeConfigure = true;
        await expect(
          coding.prompt(
            USER_ID,
            WORKSPACE_ID,
            personalCodingPromptInput.parse({
              text: "Stopped before configuration",
              sessionId: rows[0]?.id,
            }),
          ),
        ).rejects.toThrow("Coding admission was revoked");
        expect(nativeCalls.filter((path) => path.includes("config"))).toHaveLength(configurations);
      } finally {
        await coding.shutdown();
        logs.mockRestore();
      }
      expect(new Set(closedTurns)).toEqual(new Set(browser ? [WORKSPACE_ID] : []));
    },
  );
  test.each([
    [
      personalCodingFormReplyInput,
      { formID: "f1", answer: { storage: "pg", streaming: true } },
      true,
    ],
    [personalCodingFormReplyInput, { formID: "", answer: {} }, false],
    [personalCodingFormReplyInput, { formID: "f1", message: "Skip" }, true],
    [personalCodingFormReplyInput, { formID: "f1", message: "x".repeat(401) }, false],
    [personalCodingPromptInput, { text: "Switch", delivery: "steer" }, true],
    [personalCodingPromptInput, { text: "Switch", delivery: "interrupt" }, false],
    [personalCodingPromptInput, { text: "Edit", space: "ide" }, false],
  ] as const)("schema validation %#", (schema, payload, valid) =>
    expect(schema.safeParse(payload).success).toBe(valid),
  );

  test.each([
    ["starting", "waking"],
    ["ready", "waking"],
    ["paused", "stopped"],
    ["stopped", "stopped"],
    ["failed", "failed"],
    [null, "stopped"],
  ] as const)("offlineWorkspaceState(%s) -> %s", (state, expected) => {
    expect(offlineWorkspaceState(state)).toBe(expected);
  });

  test("mode permissions, dirty file mapping, and native form projection", () => {
    const planPerms = sessionPermissionsForMode("plan");
    expect([
      planPerms.some((r) => r.action === "question" && r.effect === "allow"),
      planPerms.at(-1),
    ]).toEqual([true, { action: "*", resource: "*", effect: "deny" }]);
    expect(sessionPermissionsForMode("build")).toEqual([
      { action: "*", resource: "*", effect: "allow" },
    ]);

    expect(
      parseDirtyFiles([
        { path: "a.ts", status: "??" },
        { path: "b.ts", status: "A " },
        { path: "c.ts", status: " D" },
        { path: "d.ts", status: " M" },
      ]),
    ).toEqual([
      { path: "a.ts", status: "untracked" },
      { path: "b.ts", status: "added" },
      { path: "c.ts", status: "deleted" },
      { path: "d.ts", status: "modified" },
    ]);

    const form: FormInfo = {
      id: "form_1",
      sessionID: OC_SESSION_ID,
      title: "Choose defaults",
      fields: [
        { key: "ext", type: "external", url: "https://example.test" },
        { key: "secret", type: "string", hidden: true },
        { key: "retries", type: "integer", default: "NaN" },
      ],
    };
    expect(projectPendingForm([form])?.fields.map((f) => f.key)).toEqual(["retries"]);
    expect(projectPendingForm([])).toBeNull();
  });

  test.each([
    { additions: 12, deletions: 3 },
    { additions: 0, deletions: 0 },
    { additions: 4 },
    {},
  ])("dirty files preserve optional numstat %j", (stats) => {
    expect(parseDirtyFiles([{ path: "app.ts", status: " M", ...stats }])).toEqual([
      { path: "app.ts", status: "modified", ...stats },
    ]);
  });

  test.each([
    [
      "main",
      [{ path: "src/index.ts", status: "M" }],
      [{ sha: "a".repeat(40), message: "init" }],
      1,
      "a".repeat(40),
      "b".repeat(40),
    ],
    [
      "feature/committed",
      [],
      [
        { sha: "a".repeat(40), message: "feat" },
        { sha: "9".repeat(40), message: "base" },
      ],
      0,
      "9".repeat(40),
      "a".repeat(40),
    ],
  ] as const)(
    "shipWorkspaceToReview (%s)",
    async (initialBranch, files, commits, expectedCommits, expectedBase, expectedCommit) => {
      const [mutations, persisted] = [[] as string[], [] as ShippedTicket[]];
      let [branch, head]: [string, string] = [initialBranch, "a".repeat(40)];
      const git = {
        read: async (
          _w: string,
          _u: string,
          _path: unknown,
          options?: { skipEnrich?: boolean },
        ) => ({
          branch,
          head,
          files,
          ...(options?.skipEnrich ? {} : { commits }),
        }),
        mutate: async (
          _w: string,
          _u: string,
          action: string,
          payload: Record<string, unknown>,
        ) => {
          mutations.push(action);
          if (action === "branch-create" && typeof payload["targetBranch"] === "string")
            branch = payload["targetBranch"];
          if (action === "commit") head = "b".repeat(40);
          return { head, branch, files };
        },
      } as unknown as ReturnType<typeof createPersonalGit>;
      const res = await shipWorkspaceToReview(shipDatabase(persisted), git, {
        userID: USER_ID,
        workspaceID: WORKSPACE_ID,
        projectID: PROJECT_ID,
        requestedTitle: "Ship update",
      });
      expect([
        res.commitSha,
        mutations.filter((m) => m === "commit").length,
        persisted[0]?.baseSha,
        requirementContentInput.safeParse(JSON.parse(persisted[0]?.currentContent ?? "")).success,
      ]).toEqual([expectedCommit, expectedCommits, expectedBase, true]);
      expect(res.branch).toMatch(/^kabiro\/workspace-[0-9a-f]{32}-[0-9a-f]{40}-[0-9a-f]{32}$/);
    },
  );

  test.each(["branch", "commit", "ticket", "push"] as const)(
    "ship retries reconcile a crash at %s",
    async (crash) => {
      let branch = "main",
        head = "a".repeat(40),
        dirty = true,
        fail = true;
      const records: ShippedTicket[] = [],
        pushed: string[] = [];
      const git = {
        read: async () => ({
          branch,
          head,
          files: dirty ? [{ path: "app.ts", status: " M" }] : [],
          commits: [{ sha: head }, { sha: "a".repeat(40) }, { sha: "0".repeat(40) }],
        }),
        mutate: async (
          _ws: string,
          _user: string,
          action: string,
          input: Record<string, unknown>,
        ) => {
          if (action === "branch-create") {
            branch = String(input["targetBranch"]);
            if (crash === "branch" && fail) {
              fail = false;
              throw new Error("crashed after branch creation");
            }
          }
          if (action === "commit") {
            head = "b".repeat(40);
            dirty = false;
            if (crash === "commit" && fail) {
              fail = false;
              throw new Error("crashed after commit");
            }
          }
          if (action === "push") {
            pushed.push(branch);
            if (crash === "push" && fail) {
              fail = false;
              throw new Error("crashed after push");
            }
          }
          return { head };
        },
      } as unknown as ReturnType<typeof createPersonalGit>;
      const attempted: ShippedTicket[] = [];
      const database = shipDatabase(records, (record) => {
        attempted.push(record);
        if (crash === "ticket" && fail) {
          fail = false;
          throw new Error("Ticket database failed");
        }
      });
      const args = [
        database,
        git,
        { workspaceID: WORKSPACE_ID, userID: USER_ID, projectID: PROJECT_ID },
      ] as const;
      await expect(shipWorkspaceToReview(...args)).rejects.toThrow();
      expect(pushed).toHaveLength(crash === "push" ? 1 : 0);
      const retried = await shipWorkspaceToReview(...args);
      expect(attempted[0]?.id).toBe(retried.ticketId);
      expect(attempted[0]?.branchName).toBe(retried.branch);
      expect(records.every((record) => record.headSha === head)).toBe(true);
      expect(new Set(pushed).size).toBe(1);
      expect(records[0]?.baseSha).toBe("a".repeat(40));
    },
  );

  test("compactPersonalTranscript bounds archived Personal Coding transcripts against DB bloat", async () => {
    const { compactPersonalTranscript } = await import("./personal-coding");
    const raw = Array.from({ length: 85 }, (_, i) => ({
      id: `m-${i}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `${i}: ${"x".repeat(3000)}`,
      at: 1_700_000_000_000 + i * 1000,
    }));
    const archived = compactPersonalTranscript(raw);
    expect(archived.messages).toHaveLength(40);
    expect(archived.messages[0]?.id).toBe("m-45");
    expect(archived.messages[39]?.id).toBe("m-84");
    expect(archived.messages.every((m) => m.text.length <= 1_500)).toBe(true);
  });
});
