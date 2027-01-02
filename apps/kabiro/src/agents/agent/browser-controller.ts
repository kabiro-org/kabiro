import { and, eq, isNotNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { workspace, workspaceCodingSession } from "#db/schema";
import {
  type BuildBrowserCall,
  type BuildBrowserResult,
  buildBrowserCallInput,
  buildBrowserResultInput,
} from "#domain/agent-execution";
import { deterministicUuid } from "#domain/digests";
import {
  RuntimeParentOperationError,
  runtimeBuildBrowserToken,
  substrateKabiroURL,
} from "#domain/runtime";
import type { createSubstrateBrowsers } from "../../coding/runtime/api";
import { SubstrateRPCError } from "../../coding/runtime/substrate-control";
import { parseSpecSystemContract } from "../../coding/runtime/substrate-template";
import { reportFailure } from "../../platform/server/failure-log";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createBoundedSet, createWorkWatch, runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import { activeRuns, timingSafeEqualString } from "../active-runs";
import type { createAttemptOpenCodeClient } from "./opencode-adapter";

type BrowserNativeClient = Pick<
  ReturnType<typeof createSubstrateBrowsers>,
  "connectorURL" | "prepare" | "operation" | "close"
> &
  Partial<
    Pick<ReturnType<typeof createSubstrateBrowsers>, "inspect" | "httpObservations" | "recover">
  >;
type BrowserSession = {
  id: string;
  turnID: string;
  changeID: string;
  attemptID: string;
  agentSessionID: string;
  ownerID: string;
  projectID?: string;
  userID?: string | undefined;
  state: "active" | "closed";
  app?: string;
  pagePath?: string;
};

const REOPENABLE =
  /^browser (?:session|execution authority ended|control connection ended|tool exceeded)/;
const sessionIdForTurn = (turnID: string) => deterministicUuid(`kabiro-browser-v1:${turnID}`);
const workerResultSchema = z.strictObject({
  isError: z.boolean().optional(),
  content: buildBrowserResultInput.shape.content,
  page: z.string().min(1).max(2_048).optional(),
  structuredContent: buildBrowserResultInput.shape.structuredContent,
});

function classifyBrowserFailure(cause: unknown): string | null {
  if (cause instanceof ComputeCapacityError || cause instanceof CommandError) return cause.message;
  if (cause instanceof SubstrateRPCError)
    return "Native Browser compute operation was not confirmed";
  if (cause instanceof RuntimeParentOperationError)
    return REOPENABLE.test(cause.message)
      ? "Browser session ended; open a fresh browser session."
      : null;
  return cause instanceof Error && cause.message.startsWith("Native Browser")
    ? cause.message
    : null;
}

const makeSession = (
  id: string,
  turnID: string,
  changeID: string,
  attemptID: string,
  agentSessionID: string,
  state: "active" | "closed" = "active",
): BrowserSession => ({
  id,
  turnID,
  changeID,
  attemptID,
  agentSessionID,
  ownerID: turnID,
  state,
});

const parseWorkerOutput = (data: string | undefined) => {
  const parsed = data ? workerResultSchema.safeParse(JSON.parse(data)) : null;
  if (!parsed?.success)
    throw new CommandError("conflict", "Browser returned an invalid observation schema");
  return parsed.data;
};

const browserErrorResult = (content: BuildBrowserResult["content"]): BuildBrowserResult => ({
  isError: true,
  content: [
    ...content.filter((item) => item.type === "text").slice(0, 15),
    {
      type: "text",
      text: "Inspect a fresh browser_snapshot before issuing another UI action. The existing browser remains available for observation, but no successful inspection is claimed by this error. Do not repeat navigation or replay an unconfirmed mutation.",
    },
  ],
});

const buildBrowserResult = (
  session: BrowserSession,
  content: BuildBrowserResult["content"],
  baseContext: Record<string, unknown>,
  extra?: Record<string, unknown>,
) =>
  buildBrowserResultInput.parse({
    content,
    structuredContent: {
      ...baseContext,
      changeId: session.changeID,
      ...(session.pagePath && { page: session.pagePath }),
      ...extra,
    },
  });

export function createBuildBrowserController(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  native: BrowserNativeClient,
) {
  const sessions = new Map<string, BrowserSession>();
  const closing = new Map<string, Promise<void>>();
  const closed = createBoundedSet(512);
  let revision = 0;
  let stopping = false;
  let shutdown: Promise<void> | undefined;
  const checkOpen = () => {
    if (stopping) throw new CommandError("unavailable", "Browser is shutting down");
  };
  const checkAdmission = (admittedRevision: number, signal?: AbortSignal) => {
    checkOpen();
    if (revision !== admittedRevision || signal?.aborted)
      throw new CommandError("forbidden", "Browser authority was revoked");
  };
  const personalTurn = async (turnID: string, attemptID: string) => {
    if (turnID !== attemptID) return;
    const [row] = await database.db
      .select({
        sessionID: workspaceCodingSession.opencodeSessionId,
        spec: workspace.spec,
        userID: workspace.ownerUserId,
        projectID: workspace.projectId,
      })
      .from(workspaceCodingSession)
      .innerJoin(workspace, eq(workspace.id, workspaceCodingSession.workspaceId))
      .where(
        and(
          eq(workspace.id, attemptID),
          eq(workspace.kind, "personal"),
          isNotNull(workspaceCodingSession.admission),
          query`${workspaceCodingSession.admission}->>'userId' = ${workspace.ownerUserId}::text`,
        ),
      )
      .limit(1);
    return row;
  };
  const authorizePersonalBrowser = async (
    attemptID: string,
    turnID: string,
    authorization: string | null,
  ) => {
    const id = sessionIdForTurn(turnID);
    if (stopping || closed.has(id)) return null;
    if (
      !timingSafeEqualString(
        authorization,
        `Bearer ${runtimeBuildBrowserToken(secret, attemptID, 1)}`,
      )
    )
      return null;
    const session = sessions.get(id);
    return session?.attemptID === attemptID && session.state === "active" ? { session } : null;
  };

  const runNativeOp = (
    s: BrowserSession,
    action: "browser-call",
    call?: BuildBrowserCall,
    signal?: AbortSignal,
  ) =>
    native.operation(
      s,
      {
        operationId: crypto.randomUUID(),
        action,
        runtimeAttemptId: s.attemptID,
        data: JSON.stringify({
          sessionId: s.id,
          turnId: s.turnID,
          agentSessionId: s.agentSessionID,
          ownerId: s.ownerID,
          call: call ?? { name: "", arguments: {} },
        }),
      },
      signal,
    );

  const cleanupWatch = createWorkWatch<string>((id) => void closeSession(id).catch(() => {}));

  function closeSession(id: string) {
    const pending = closing.get(id);
    if (pending) return pending;
    closed.add(id);
    const active = sessions.get(id);
    if (active) active.state = "closed";
    const work = (async () => {
      if (!active) return;
      await native.close(active).then(
        () => {
          if (sessions.get(id) === active) {
            sessions.delete(id);
            cleanupWatch.reset(id);
          }
        },
        () => cleanupWatch.retry(id),
      );
    })().finally(() => {
      if (closing.get(id) === work) closing.delete(id);
    });
    closing.set(id, work);
    return work;
  }

  const closeMatching = async (pred: (s: BrowserSession) => boolean) => {
    const matches = [...sessions.values()].filter(pred);
    for (const session of matches) {
      session.state = "closed";
      closed.add(session.id);
    }
    const ids = matches.map((s) => s.id);
    await runBounded(ids, 4, (id) => closeSession(id));
  };
  const revokeMatching = (pred: (s: BrowserSession) => boolean) => {
    revision++;
    for (const session of sessions.values())
      if (pred(session)) activeRuns.get(session.turnID)?.abort.abort();
    return closeMatching(pred);
  };

  async function runToolCall(
    session: BrowserSession,
    call: BuildBrowserCall,
    signal?: AbortSignal,
  ): Promise<BuildBrowserResult> {
    if (call.name === "browser_open") await native.prepare(session, signal);
    const targetApp = call.name === "browser_open" ? call.arguments.app : session.app;
    const obsAbort = new AbortController();
    const inspectPromise =
      native.inspect && targetApp
        ? native.inspect(
            session,
            targetApp,
            signal ? AbortSignal.any([signal, obsAbort.signal]) : obsAbort.signal,
          )
        : undefined;
    void inspectPromise?.catch(() => {});
    const output = await runNativeOp(session, "browser-call", call, signal);
    signal?.throwIfAborted();
    const result = parseWorkerOutput(output.data);
    if (result.isError) {
      obsAbort.abort();
      return browserErrorResult(result.content);
    }
    if (call.name === "browser_open")
      [session.app, session.pagePath] = [call.arguments.app, call.arguments.path ?? "/"];
    if (result.page) session.pagePath = result.page;
    const baseContext = inspectPromise ? await inspectPromise : result.structuredContent;
    if (!baseContext)
      throw new CommandError("conflict", "Browser returned an invalid observation schema");
    return buildBrowserResult(session, result.content, baseContext);
  }

  return {
    async prepare(turnID: string) {
      checkOpen();
      const admittedRevision = revision;
      const id = sessionIdForTurn(turnID);
      const run = activeRuns.get(turnID);
      if (!run) {
        const row = await personalTurn(turnID, turnID);
        if (!row || !parseSpecSystemContract(row.spec?.systemContract)?.apps.length)
          throw new CommandError(
            "unavailable",
            "Personal Coding has no declared Apps available for browser inspection",
          );
        await closing.get(id);
        checkAdmission(admittedRevision);
        if (sessions.get(id)?.state === "closed") {
          await closeSession(id);
          if (sessions.has(id))
            throw new CommandError("unavailable", "Personal Coding browser is closing");
        }
        closed.delete(id);
        const session = sessions.get(id) ?? makeSession(id, turnID, turnID, turnID, row.sessionID);
        session.projectID = row.projectID;
        session.userID = row.userID ?? undefined;
        sessions.set(id, session);
        return {
          sessionID: id,
          attemptID: turnID,
          runtimeEndpoint: substrateKabiroURL(
            `/internal/build-browser/${turnID}/${turnID}`,
            native,
          ),
          runtimeBearer: runtimeBuildBrowserToken(secret, turnID),
        };
      }
      if (!run.changeId || !run.attemptId || !run.sessionId || closed.has(id))
        throw new CommandError("conflict", "Browser requires the current admitted Build execution");
      const [ws] = await database.db
        .select({ id: workspace.id })
        .from(workspace)
        .where(eq(workspace.id, run.attemptId))
        .limit(1);
      if (!ws)
        throw new CommandError("conflict", "Browser requires the current admitted Build execution");
      checkAdmission(admittedRevision, run.abort.signal);
      const session = makeSession(id, turnID, run.changeId, ws.id, run.sessionId);
      session.projectID = run.projectId;
      session.userID = run.userId;
      sessions.set(id, session);
      return {
        sessionID: session.id,
        attemptID: session.attemptID,
        runtimeEndpoint: substrateKabiroURL(
          `/internal/build-browser/${session.attemptID}/${turnID}`,
          native,
        ),
        runtimeBearer: runtimeBuildBrowserToken(secret, session.attemptID),
      };
    },
    async authorizeRuntime(
      attemptID: string,
      turnID: string,
      authorization: string | null,
      purpose: "browser" | "facade" = "browser",
    ): Promise<{ session: BrowserSession } | null> {
      if (stopping) return null;
      const id = sessionIdForTurn(turnID);
      const run = activeRuns.get(turnID);
      if (!run) return authorizePersonalBrowser(attemptID, turnID, authorization);
      if (purpose !== "facade" && closed.has(id)) return null;
      if (
        !run.changeId ||
        run.abort.signal.aborted ||
        !run.sessionId ||
        run.attemptId !== attemptID ||
        !timingSafeEqualString(
          authorization,
          `Bearer ${runtimeBuildBrowserToken(secret, attemptID, 1)}`,
        )
      )
        return null;
      const existing = sessions.get(id);
      if (existing?.attemptID === attemptID && existing.state === "active")
        return { session: existing };
      if (!closed.has(id)) {
        const session = makeSession(id, run.id, run.changeId, attemptID, run.sessionId);
        session.projectID = run.projectId;
        session.userID = run.userId;
        sessions.set(id, session);
        return { session };
      }
      // The facade can finalize a closed turn; it cannot recreate browser authority.
      if (purpose !== "facade" || !closed.has(id)) return null;
      return { session: makeSession(id, run.id, run.changeId, attemptID, run.sessionId, "closed") };
    },
    async call(
      session: BrowserSession,
      input: unknown,
      signal?: AbortSignal,
    ): Promise<BuildBrowserResult> {
      checkOpen();
      const call = buildBrowserCallInput.parse(input);
      if (session.state === "closed")
        throw new CommandError(
          "conflict",
          "The browser session ended. Start a new authorized turn to continue inspection.",
        );
      try {
        if (
          call.name === "browser_http_observations" &&
          native.httpObservations &&
          native.inspect
        ) {
          if (!session.app)
            throw new CommandError("conflict", "Open a declared App before inspecting it");
          const page = native.httpObservations(session, session.app, call.arguments.after ?? 0);
          const ctx = await native.inspect(session, session.app, signal);
          signal?.throwIfAborted();
          return buildBrowserResult(session, [{ type: "text", text: JSON.stringify(page) }], ctx);
        }
        return await runToolCall(session, call, signal);
      } catch (cause) {
        reportFailure("browser.execute-call")(cause);
        await closeSession(session.id);
        const failure = classifyBrowserFailure(cause);
        throw new CommandError(
          "conflict",
          `Browser inspection was not confirmed${failure ? `: ${failure}` : ""}. Do not replay a UI mutation without checking the App; start a new authorized turn if its browser has ended.`,
        );
      }
    },
    closeTurn: (turnID: string) => closeSession(sessionIdForTurn(turnID)),
    closeChange: (changeID: string) => closeMatching((s) => s.changeID === changeID),
    revokeWorkspace: (workspaceID: string) => revokeMatching((s) => s.attemptID === workspaceID),
    revokeUser: (userID: string) => revokeMatching((s) => s.userID === userID),
    revokeProjectUser: (projectID: string, userID: string) =>
      revokeMatching((s) => s.projectID === projectID && s.userID === userID),
    async recover(attemptID?: string) {
      await closeMatching((s) =>
        attemptID === undefined ? true : s.attemptID === attemptID && s.state === "closed",
      );
      await native.recover?.(attemptID);
    },
    close() {
      if (shutdown) return shutdown;
      stopping = true;
      cleanupWatch.close();
      shutdown = (async () => {
        await closeMatching(() => true);
        while (closing.size) await Promise.all([...closing.values()]);
        await native.recover?.();
      })();
      return shutdown;
    },
  };
}

export async function connectOpenCodeBrowser(
  client: ReturnType<typeof createAttemptOpenCodeClient>,
  endpoint: string,
  bearer: string,
) {
  await client.experimental.mcp.add(
    {
      server: "kabiro_browser",
      config: {
        type: "remote",
        url: endpoint,
        headers: { Authorization: `Bearer ${bearer}` },
        oauth: false,
        codemode: false,
        protocol: "legacy",
        timeout: { startup: 10_000, catalog: 10_000, execution: 245_000 },
      },
    },
    { signal: AbortSignal.timeout(30_000) },
  );
  const servers = await client.mcp.list(undefined, { signal: AbortSignal.timeout(5_000) });
  if (!servers.data.some((e) => e.name === "kabiro_browser" && e.status.status === "connected"))
    throw new Error("The native Kabiro browser tools did not connect before Build dispatch");
}

export function createPersonalCodingBrowser(
  browser:
    | Pick<ReturnType<typeof createBuildBrowserController>, "prepare" | "closeTurn">
    | undefined,
  clientFor: (workspaceID: string) => ReturnType<typeof createAttemptOpenCodeClient>,
  hasAdmission: (workspaceID: string) => Promise<boolean>,
  isClosed: () => boolean,
) {
  const browserWorkspaces = new Set<string>();
  const connectedBrowserActors = new Map<string, string | null>();
  const removeBrowser = (workspaceID: string) =>
    clientFor(workspaceID)
      .experimental.mcp.remove({ server: "kabiro_browser" }, { signal: AbortSignal.timeout(5_000) })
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
      if (!browser || (!force && (await hasAdmission(workspaceID)))) return;
      await closeWorkspaceBrowser(workspaceID);
    });
  const prepareBrowser = (
    t: { workspaceID: string; workspaceActorUID: string | null },
    client: ReturnType<typeof createAttemptOpenCodeClient>,
  ) =>
    withRuntimeSingleflight(`personal-browser:${t.workspaceID}`, async () => {
      if (!browser || isClosed()) return;
      browserWorkspaces.add(t.workspaceID);
      let connecting = false;
      try {
        const grant = await browser.prepare(t.workspaceID);
        if (isClosed()) return void (await closeWorkspaceBrowser(t.workspaceID));
        if (
          connectedBrowserActors.has(t.workspaceID) &&
          connectedBrowserActors.get(t.workspaceID) === t.workspaceActorUID
        )
          return;
        connecting = true;
        await connectOpenCodeBrowser(client, grant.runtimeEndpoint, grant.runtimeBearer);
        if (isClosed()) await closeWorkspaceBrowser(t.workspaceID);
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
        if (isClosed()) await closeWorkspaceBrowser(t.workspaceID);
      }
    });
  return {
    prepare: prepareBrowser,
    closeIdle: closeIdleBrowser,
    track: (id: string) => {
      if (browser) browserWorkspaces.add(id);
    },
    shutdown: () => Promise.all([...browserWorkspaces].map((id) => closeIdleBrowser(id, true))),
  };
}
