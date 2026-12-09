import { and, desc, eq, sql as expression, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, developmentWorkspace, operation, runtimeAttempt, ticket } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceWriteAuthorityIn } from "../../platform/access/change-writer";
import type { createRuntimeAccess } from "../../platform/access/runtime";
import { type WorkspaceAuthority, workspaceAuthorityIn } from "../../platform/access/workspace";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createRuntimeController, RuntimeHub, RuntimeSocketData } from "../runtime/api";
import { type createChangeWriterController, executeEditingCommand } from "../writer/api";
import type { DeveloperIDEGrant } from "./developer-ide-edge";
import { createPersonalGit } from "./personal-git";

type LifecycleInput = { workspaceID: string; requestID: string };
type StartInput = {
  workspaceID?: string | undefined;
  projectID?: string | undefined;
  requestID: string;
};

class LifecycleReplay extends Error {
  constructor(readonly result: unknown) {
    super("This lifecycle request was already dispatched");
  }
}

const invalidResult = z.strictObject({
  error: z.strictObject({ code: z.literal("invalid"), message: z.string() }),
});
function observedResult(result: unknown) {
  const rejected = invalidResult.safeParse(result);
  if (rejected.success) throw new CommandError("invalid", rejected.data.error.message);
  return result;
}

const LIFECYCLE_KIND = "workspace.lifecycle";

/** MCP and IDE commands share one durable intent and never redispatch an unknown outcome. */
export function createWorkspaceLifecycle(
  database: ReturnType<typeof createDatabase>,
  runtimes: Pick<
    ReturnType<typeof createRuntimeController>,
    "start" | "startPersisted" | "pause" | "get"
  >,
) {
  async function authorize(
    sql: DatabaseTransaction,
    userID: string,
    workspaceID: string,
    action: "start" | "pause",
  ): Promise<Pick<WorkspaceAuthority, "projectID" | "changeID">> {
    // Pausing compute does not acquire editing. Native Pause separately refuses
    // active or unconfirmed Coding; Start retains its existing writer grant.
    return action === "pause"
      ? workspaceAuthorityIn(sql, workspaceID, userID, true)
      : workspaceWriteAuthorityIn(sql, workspaceID, userID);
  }
  const lifecycleWhere = (id: string, ...extra: Parameters<typeof and>) =>
    and(eq(operation.id, id), eq(operation.kind, LIFECYCLE_KIND), ...extra);

  async function claim(
    sql: DatabaseTransaction,
    userID: string,
    input: LifecycleInput,
    action: "start" | "pause",
    targetID?: string,
  ) {
    await authorize(sql, userID, input.workspaceID, action);
    const db = drizzleTransaction(sql);
    await db
      .insert(operation)
      .values({
        id: input.requestID,
        kind: LIFECYCLE_KIND,
        scopeType: "workspace",
        scopeId: input.workspaceID,
        idempotencyKey: `${LIFECYCLE_KIND}:${input.requestID}`,
        state: "intended",
        createdBy: userID,
        payload: { runtimeAttemptId: targetID ?? null, action },
      })
      .onConflictDoNothing();
    const [record] = await db
      .select({
        workspaceID: operation.scopeId,
        actorID: operation.createdBy,
        action: expression<string>`${operation.payload}->>'action'`,
        dispatchAttemptedAt: expression<
          string | null
        >`${operation.payload}->>'dispatchAttemptedAt'`,
        result: operation.result,
      })
      .from(operation)
      .where(lifecycleWhere(input.requestID))
      .for("update");
    if (
      !record ||
      record.workspaceID !== input.workspaceID ||
      record.actorID !== userID ||
      record.action !== action
    )
      throw new CommandError(
        "conflict",
        "This lifecycle request already records another operation",
      );
    if (record.dispatchAttemptedAt !== null) return { claimed: false, result: record.result };
    await db
      .update(operation)
      .set({
        state: "dispatched",
        payload: expression`${operation.payload} || jsonb_build_object('dispatchAttemptedAt', now())`,
        updatedAt: expression`now()`,
      })
      .where(lifecycleWhere(input.requestID));
    return { claimed: true, result: null };
  }
  async function complete(userID: string, input: LifecycleInput, result: unknown) {
    await drizzleTransaction(database.client)
      .update(operation)
      .set({
        state: "completed",
        result: (result ?? { state: "uncertain" }) as Record<string, unknown>,
        completedAt: expression`now()`,
        updatedAt: expression`now()`,
      })
      .where(lifecycleWhere(input.requestID));
    await database.client.begin((sql) => workspaceAuthorityIn(sql, input.workspaceID, userID));
    return result;
  }
  async function reject(userID: string, input: LifecycleInput, cause: unknown): Promise<never> {
    if (cause instanceof CommandError && cause.code === "invalid") {
      const rows = await drizzleTransaction(database.client)
        .update(operation)
        .set({
          state: "rejected",
          result: { error: { code: cause.code, message: cause.message } },
          error: cause.message,
          completedAt: expression`now()`,
          updatedAt: expression`now()`,
        })
        .where(
          lifecycleWhere(
            input.requestID,
            eq(operation.scopeId, input.workspaceID),
            eq(operation.createdBy, userID),
            expression`${operation.payload}->>'dispatchAttemptedAt' IS NOT NULL`,
            isNull(operation.completedAt),
          ),
        )
        .returning({ id: operation.id });
      if (rows.length)
        await database.client.begin((sql) => workspaceAuthorityIn(sql, input.workspaceID, userID));
    }
    throw cause;
  }
  async function execute(userID: string, input: LifecycleInput, action: "start" | "pause") {
    const access = await database.client.begin((sql) =>
      authorize(sql, userID, input.workspaceID, action),
    );
    const [target] =
      action === "pause"
        ? await drizzleTransaction(database.client)
            .select({ id: runtimeAttempt.id })
            .from(runtimeAttempt)
            .where(
              and(
                eq(runtimeAttempt.workspaceId, input.workspaceID),
                access.changeID
                  ? eq(
                      runtimeAttempt.id,
                      drizzleTransaction(database.client)
                        .select({ id: change.runtimeAttemptId })
                        .from(change)
                        .where(eq(change.id, access.changeID)),
                    )
                  : undefined,
              ),
            )
            .orderBy(desc(runtimeAttempt.generation))
            .limit(1)
        : [];
    if (action === "pause" && !target)
      throw new CommandError("not-found", "No execution exists for this Workspace");
    const claimed = await database.client.begin((sql) =>
      claim(sql, userID, input, action, target?.id),
    );
    if (!claimed.claimed)
      return observedResult(claimed.result ?? { requestID: input.requestID, state: "uncertain" });
    try {
      const result =
        action === "start"
          ? access.changeID
            ? await runtimes.startPersisted(access.changeID, userID)
            : await runtimes.start(access.projectID, userID, input.workspaceID)
          : target
            ? ((await runtimes.pause(target.id)) ?? (await runtimes.get(target.id)))
            : null;
      return complete(userID, input, result);
    } catch (cause) {
      return reject(userID, input, cause);
    }
  }
  return {
    async start(userID: string, input: StartInput) {
      if (input.workspaceID)
        return execute(userID, { ...input, workspaceID: input.workspaceID }, "start");
      const projectID = input.projectID ?? "";
      await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));
      const { workspaceID } = personalWorkspaceIdentity(projectID, userID);
      const command = { workspaceID, requestID: input.requestID };
      const [retained] = await drizzleTransaction(database.client)
        .select({ id: operation.id })
        .from(operation)
        .where(
          and(
            eq(operation.id, input.requestID),
            eq(operation.kind, LIFECYCLE_KIND),
            eq(operation.scopeId, workspaceID),
            eq(operation.createdBy, userID),
            expression`${operation.payload}->>'action' = 'start'`,
            expression`${operation.payload}->>'dispatchAttemptedAt' IS NOT NULL`,
          ),
        );
      if (retained) return execute(userID, command, "start");
      try {
        const result = await runtimes.start(
          projectID,
          userID,
          undefined,
          async (sql, initializedID) => {
            if (initializedID !== workspaceID)
              throw new CommandError("conflict", "Personal Workspace identity changed");
            const claimed = await claim(sql, userID, command, "start");
            if (!claimed.claimed) throw new LifecycleReplay(claimed.result);
          },
        );
        return complete(userID, command, result);
      } catch (cause) {
        if (!(cause instanceof LifecycleReplay)) return reject(userID, command, cause);
        return observedResult(cause.result ?? { requestID: input.requestID, state: "uncertain" });
      }
    },
    pause: (userID: string, input: LifecycleInput) => execute(userID, input, "pause"),
  };
}

type EditorAuthorization = { token: string; grant: DeveloperIDEGrant };
type Workspace = {
  projectID: string;
  changeID: string | null;
  kind: string;
  available: boolean;
  permission: "observe" | "collaborate";
};

export function createDeveloperIDERuntime(
  database: ReturnType<typeof createDatabase>,
  runtimes: Pick<
    ReturnType<typeof createRuntimeController>,
    | "start"
    | "startPersisted"
    | "pause"
    | "get"
    | "processOutput"
    | "processAction"
    | "closeTerminal"
  >,
  hub: RuntimeHub,
  access: ReturnType<typeof createRuntimeAccess>,
  writers?: Pick<
    ReturnType<typeof createChangeWriterController>,
    "view" | "takeOver" | "activity" | "release" | "takeIdle"
  >,
) {
  const git = createPersonalGit(database, hub);
  const lifecycle = createWorkspaceLifecycle(database, runtimes);
  const terminalGrants = new Map<
    string,
    { editorToken: string; attemptID: string; token: string }
  >();
  async function workspace(workspaceID: string, userID: string): Promise<Workspace> {
    const [row] = await database.db
      .select({
        projectID: developmentWorkspace.projectId,
        changeID: developmentWorkspace.changeId,
        kind: developmentWorkspace.kind,
        ownerID: developmentWorkspace.ownerUserId,
        available: sql<boolean>`${developmentWorkspace.kind}='personal' OR (${change.state} IN ('starting','active','failed')
          AND ${ticket.trashedAt} IS NULL)`,
      })
      .from(developmentWorkspace)
      .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
      .leftJoin(ticket, eq(ticket.id, change.ticketId))
      .where(eq(developmentWorkspace.id, workspaceID));
    if (!row) throw new CommandError("not-found", "Workspace not found");
    const access = await database.client.begin((sql) =>
      workspaceAuthorityIn(sql, workspaceID, userID),
    );
    return { ...row, permission: access.permission };
  }
  async function context(workspaceID: string, userID: string) {
    const source = await workspace(workspaceID, userID);
    if (!source.available)
      return {
        workspaceID,
        kind: source.kind,
        attemptID: null,
        state: "unavailable",
        failure: "This implementation is no longer active. Its retained files are not replaced.",
      };
    const [attempt] = await database.db
      .select({
        attemptID: runtimeAttempt.id,
        state: runtimeAttempt.state,
        failure: runtimeAttempt.failure,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.workspaceId, workspaceID),
          eq(runtimeAttempt.projectId, source.projectID),
          source.changeID === null
            ? isNull(runtimeAttempt.changeId)
            : and(
                eq(runtimeAttempt.changeId, source.changeID),
                eq(
                  runtimeAttempt.id,
                  database.db
                    .select({ attemptID: change.runtimeAttemptId })
                    .from(change)
                    .where(eq(change.id, source.changeID)),
                ),
              ),
        ),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    return {
      workspaceID,
      kind: source.kind,
      attemptID: attempt?.attemptID ?? null,
      state:
        attempt?.state === "ready" && !hub.connected(attempt.attemptID)
          ? "reconnecting"
          : (attempt?.state ?? "stopped"),
      failure: attempt?.failure ?? null,
    };
  }
  async function exactAttempt(workspaceID: string, attemptID: string, userID: string) {
    const current = await context(workspaceID, userID);
    if (current.attemptID !== attemptID || current.state !== "ready" || !hub.connected(attemptID))
      throw new CommandError(
        "conflict",
        "This Runtime Attempt is not connected. Reopen the selected Workspace to resume compute.",
      );
  }
  async function executionToken(authorized: EditorAuthorization, attemptID: string) {
    for (const [key, scoped] of terminalGrants)
      if (!access.has(scoped.token)) terminalGrants.delete(key);
    const key = `${authorized.token}:${attemptID}`;
    let scoped = terminalGrants.get(key);
    if (!scoped) {
      const token = await access.issue({
        attemptID,
        channel: "ide",
        userID: authorized.grant.userID,
        sessionID: authorized.grant.sessionID,
        expires: authorized.grant.expires,
        mode: "embedded",
      });
      scoped = { editorToken: authorized.token, attemptID, token };
      terminalGrants.set(key, scoped);
    }
    return scoped.token;
  }
  async function readRouteJSON(request: Request) {
    const parsed = await readBoundedJSON(request, { maxBytes: 64 * 1024, timeoutMs: 15_000 });
    if (!parsed.ok) {
      return { ok: false as const, response: json({ error: parsed.error }, parsed.status) };
    }
    return { ok: true as const, value: parsed.value };
  }

  async function handleGitRoute(
    workspaceID: string,
    action: string,
    request: Request,
    userID: string,
  ): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    await workspace(workspaceID, userID);
    if (action === "status") return json(await git.read(workspaceID, userID));
    const body = await readRouteJSON(request);
    if (!body.ok) return body.response;
    if (action === "diff") {
      const input = z
        .strictObject({
          path: z.string().min(1).max(4096),
          scope: z.enum(["working", "staged", "unstaged", "base"]).optional(),
        })
        .parse(body.value);
      return json(await git.diff(workspaceID, userID, input.path, input.scope));
    }
    if (action === "show") {
      const input = z
        .strictObject({
          path: z.string().min(1).max(4096),
          ref: z.string().min(1).max(128).optional(),
        })
        .parse(body.value);
      return json(await git.show(workspaceID, userID, input.path, input.ref));
    }
    return json(await git.mutate(workspaceID, userID, action, body.value));
  }

  function parseTakeoverInput(input: unknown) {
    const parsed = z
      .object({
        commandID: z.string().regex(/^[0-9a-f-]{36}$/),
        epoch: z.number().int().positive(),
      })
      .safeParse(input);
    if (!parsed.success) throw new CommandError("conflict", "Editing takeover identity is invalid");
    return parsed.data;
  }

  async function handleWriterRoute(
    workspaceID: string,
    subAction: string | undefined,
    request: Request,
    userID: string,
  ): Promise<Response> {
    const source = await workspace(workspaceID, userID);
    if (!source.changeID)
      return json({
        state: "human",
        canWrite: source.permission === "collaborate",
        yours: true,
        epoch: 1,
      });
    if (!writers) throw new CommandError("unavailable", "Editing authority is unavailable");
    if (!subAction && request.method === "GET")
      return json(await writers.view(source.changeID, userID));
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = await readRouteJSON(request);
    if (!body.ok) return body.response;
    if (subAction === "activity") {
      const input = z
        .strictObject({
          epoch: z.number().int().positive(),
          kind: z.enum(["edit", "heartbeat"]),
        })
        .parse(body.value);
      await writers.activity(source.changeID, userID, input.epoch, input.kind);
      return new Response(null, { status: 204 });
    }
    if (subAction) {
      return json(
        await executeEditingCommand(writers, subAction, source.changeID, userID, body.value),
      );
    }
    const { commandID, epoch } = parseTakeoverInput(body.value);
    return json(
      await writers.takeOver(source.changeID, userID, commandID, undefined, undefined, epoch),
    );
  }

  async function handleRuntimeSelectionRoute(
    workspaceID: string,
    subAction: string | undefined,
    request: Request,
    userID: string,
  ): Promise<Response> {
    if (!subAction) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      return json(await context(workspaceID, userID));
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const source = await workspace(workspaceID, userID);
    if (!source.available)
      throw new CommandError("conflict", "This implementation is no longer active");
    if (subAction === "pause") {
      const body = await readRouteJSON(request);
      if (!body.ok) return body.response;
      const input = z.strictObject({ requestID: z.uuid() }).parse(body.value);
      return json(await lifecycle.pause(userID, { workspaceID, ...input }), 202);
    }
    await database.client.begin((sql) => workspaceWriteAuthorityIn(sql, workspaceID, userID));
    if (subAction === "activity") {
      const current = await context(workspaceID, userID);
      if (!current.attemptID || current.state !== "ready" || !hub.use(current.attemptID))
        throw new CommandError("conflict", "Workspace compute is not running");
      return new Response(null, { status: 204 });
    }
    if (source.changeID) await runtimes.startPersisted(source.changeID, userID);
    else await runtimes.start(source.projectID, userID, workspaceID);
    return json(await context(workspaceID, userID), 202);
  }

  async function handleRuntimeOperationRoute(
    operation: RegExpMatchArray,
    request: Request,
    authorized: EditorAuthorization,
  ): Promise<Response> {
    const [, workspaceID, attemptID, resource, process, action, terminalID] = operation;
    if (!workspaceID || !attemptID) return new Response(null, { status: 404 });
    await exactAttempt(workspaceID, attemptID, authorized.grant.userID);
    if (resource === "processes/events" && request.method === "GET")
      return hub.processEvents.subscribe(
        attemptID,
        await executionToken(authorized, attemptID),
        request.signal,
      );
    if (resource === "processes" && request.method === "GET")
      return json(await runtimes.processOutput(attemptID));
    if (process && action && request.method === "POST")
      return database.client.begin(async (sql) => {
        await workspaceWriteAuthorityIn(sql, workspaceID, authorized.grant.userID);
        return json(
          await runtimes.processAction(attemptID, process, action as "start" | "stop" | "restart"),
        );
      });
    if (terminalID && request.method === "DELETE")
      return database.client.begin(async (sql) => {
        await workspaceWriteAuthorityIn(sql, workspaceID, authorized.grant.userID);
        return json(await runtimes.closeTerminal(attemptID, terminalID));
      });
    return new Response(null, { status: 405 });
  }

  return {
    async route(
      suffix: string,
      request: Request,
      authorized: EditorAuthorization,
    ): Promise<Response | undefined> {
      const gitRoute = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/git\/(status|diff|show|stage|unstage|discard|commit|fetch|pull|push|branch-create|branch-switch|stash-push|stash-pop)$/,
      );
      if (gitRoute?.[1] && gitRoute[2]) {
        return handleGitRoute(gitRoute[1], gitRoute[2], request, authorized.grant.userID);
      }
      const writer = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/writer(?:\/(activity|release|idle-takeover))?$/,
      );
      if (writer?.[1]) {
        return handleWriterRoute(writer[1], writer[2], request, authorized.grant.userID);
      }
      const selection = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/runtime(?:\/(ensure|activity|pause))?$/,
      );
      if (selection?.[1]) {
        return handleRuntimeSelectionRoute(
          selection[1],
          selection[2],
          request,
          authorized.grant.userID,
        );
      }
      const operation = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/runtime\/([0-9a-f-]{36})\/(processes(?:\/events|\/(app(?:-[a-z][a-z0-9-]{0,26})?)\/(start|stop|restart))?|terminals\/([a-zA-Z0-9_-]{1,64}))$/,
      );
      if (!operation?.[1] || !operation[2]) return undefined;
      return handleRuntimeOperationRoute(operation, request, authorized);
    },
    async socketData(
      suffix: string,
      authorized: EditorAuthorization,
    ): Promise<RuntimeSocketData | undefined> {
      const match = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/runtime\/([0-9a-f-]{36})\/(?:terminal\/([a-zA-Z0-9_-]{1,64})|language\/(typescript|python))$/,
      );
      if (!match?.[1] || !match[2] || (!match[3] && !match[4])) return undefined;
      const [, workspaceID, attemptID, terminalID, language] = match;
      await exactAttempt(workspaceID, attemptID, authorized.grant.userID);
      await database.client.begin((sql) =>
        workspaceWriteAuthorityIn(sql, workspaceID, authorized.grant.userID),
      );
      const token = await executionToken(authorized, attemptID);
      return {
        kind: "browser",
        attemptID,
        channel: language ? "language" : "terminal",
        path: language ? `/${language}/${workspaceID}` : `/${terminalID}`,
        accessToken: token,
      };
    },
    revokeEditor(editorToken: string) {
      for (const [key, scoped] of terminalGrants)
        if (scoped.editorToken === editorToken) {
          access.revoke(scoped.token);
          terminalGrants.delete(key);
        }
    },
    sweep() {
      for (const [key, scoped] of terminalGrants)
        if (!access.has(scoped.token)) terminalGrants.delete(key);
    },
  };
}
