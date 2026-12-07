import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { change, developmentWorkspace, runtimeAttempt, ticket } from "#db/schema";
import type { createChangeWriterController } from "../writer/api";
import { workspaceWriteAuthorityIn } from "../access/change-writer";
import type { createRuntimeAccess } from "../access/runtime";
import { workspaceAuthorityIn } from "../access/workspace";
import { executeEditingCommand } from "../writer/api";
import { CommandError } from "../command-error";
import { json, readBoundedJSON } from "../http";
import type { createRuntimeController } from "../runtime/api";
import type { RuntimeHub, RuntimeSocketData } from "../runtime/api";
import type { DeveloperIDEGrant } from "./developer-ide-access";
import { createWorkspaceLifecycle } from "./lifecycle";
import { createPersonalGit } from "./personal-git";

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
    "view" | "takeOver" | "activity" | "request" | "approve" | "release" | "takeIdle"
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
    if (
      !input ||
      typeof input !== "object" ||
      !("commandID" in input) ||
      !("epoch" in input) ||
      typeof input.epoch !== "number" ||
      !Number.isSafeInteger(input.epoch) ||
      input.epoch <= 0 ||
      typeof input.commandID !== "string" ||
      !/^[0-9a-f-]{36}$/.test(input.commandID)
    )
      throw new CommandError("conflict", "Editing takeover identity is invalid");
    return { commandID: input.commandID, epoch: input.epoch };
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
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/writer(?:\/(activity|request|approve|release|idle-takeover))?$/,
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
