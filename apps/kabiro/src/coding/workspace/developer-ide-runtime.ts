import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { change, developmentWorkspace, runtimeAttempt, ticket } from "#db/schema";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import type { createRuntimeAccess } from "../../platform/access/runtime";
import { hasActiveCodingTurnIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createRuntimeController, RuntimeHub, RuntimeSocketData } from "../runtime/api";
import type { DeveloperIDEGrant } from "./developer-ide-edge";
import { createPersonalGit } from "./personal-git";

type LifecycleInput = { workspaceID: string; requestID?: string | undefined };
type StartInput = {
  workspaceID?: string | undefined;
  projectID?: string | undefined;
  requestID?: string | undefined;
};

export function createWorkspaceLifecycle(
  database: ReturnType<typeof createDatabase>,
  runtimes: Pick<
    ReturnType<typeof createRuntimeController>,
    "start" | "startPersisted" | "pause" | "get"
  >,
) {
  return {
    async start(userID: string, input: StartInput): Promise<unknown> {
      if (input.workspaceID) {
        const wsID = input.workspaceID;
        const access = await database.client.begin((tx) =>
          workspaceWriteAuthorityIn(tx, wsID, userID),
        );
        return access.changeID
          ? runtimes.startPersisted(access.changeID, userID)
          : runtimes.start(access.projectID, userID, wsID);
      }
      const projectID = input.projectID ?? "";
      await database.client.begin((tx) => projectDevelopmentAuthorityIn(tx, userID, projectID));
      return runtimes.start(projectID, userID);
    },

    async pause(userID: string, input: LifecycleInput): Promise<unknown> {
      const access = await database.client.begin((tx) =>
        workspaceWriteAuthorityIn(tx, input.workspaceID, userID),
      );
      const db = drizzleTransaction(database.client);
      const [target] = await db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.workspaceId, input.workspaceID),
            ne(runtimeAttempt.state, "provisioning"),
            access.changeID
              ? eq(
                  runtimeAttempt.id,
                  db
                    .select({ id: change.runtimeAttemptId })
                    .from(change)
                    .where(eq(change.id, access.changeID)),
                )
              : undefined,
          ),
        )
        .orderBy(desc(runtimeAttempt.generation))
        .limit(1);
      if (!target) throw new CommandError("not-found", "No execution exists for this Workspace");
      return (await runtimes.pause(target.id)) ?? (await runtimes.get(target.id));
    },
  };
}

type EditorAuthorization = { token: string; grant: DeveloperIDEGrant };

const diffSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  scope: z.enum(["working", "staged", "unstaged", "base"]).optional(),
});
const showSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  ref: z.string().min(1).max(128).optional(),
});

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
) {
  const git = createPersonalGit(database, hub);
  const lifecycle = createWorkspaceLifecycle(database, runtimes);
  const terminalGrants = new Map<
    string,
    { editorToken: string; attemptID: string; token: string }
  >();

  async function workspace(workspaceID: string, userID: string) {
    const [row] = await database.db
      .select({
        projectID: developmentWorkspace.projectId,
        changeID: developmentWorkspace.changeId,
        kind: developmentWorkspace.kind,
        ownerID: developmentWorkspace.ownerUserId,
        available: sql<boolean>`${developmentWorkspace.kind}='personal' OR (${change.state} IN ('starting','active','failed') AND ${ticket.trashedAt} IS NULL)`,
      })
      .from(developmentWorkspace)
      .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
      .leftJoin(ticket, eq(ticket.id, change.ticketId))
      .where(eq(developmentWorkspace.id, workspaceID));
    if (!row) throw new CommandError("not-found", "Workspace not found");
    await projectDevelopmentAuthorityIn(database.client, userID, row.projectID, false);
    if (row.kind === "personal" && row.ownerID !== userID)
      throw new CommandError("not-found", "Workspace not found");
    return row;
  }

  async function context(workspaceID: string, userID: string) {
    const source = await workspace(workspaceID, userID);
    if (!source.available) {
      return {
        workspaceID,
        kind: source.kind,
        attemptID: null,
        state: "unavailable",
        failure: "This implementation is no longer active. Its retained files are not replaced.",
      };
    }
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
          ne(runtimeAttempt.state, "provisioning"),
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
    for (const [k, s] of terminalGrants) if (!access.has(s.token)) terminalGrants.delete(k);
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

  async function readBody(request: Request) {
    const parsed = await readBoundedJSON(request, { maxBytes: 64 * 1024, timeoutMs: 15_000 });
    return parsed.ok
      ? { ok: true as const, value: parsed.value }
      : { ok: false as const, response: json({ error: parsed.error }, parsed.status) };
  }

  async function handleGit(wsID: string, action: string, req: Request, userID: string) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    await workspace(wsID, userID);
    if (action === "status") return json(await git.read(wsID, userID));
    const body = await readBody(req);
    if (!body.ok) return body.response;
    if (action === "diff") {
      const i = diffSchema.parse(body.value);
      return json(await git.diff(wsID, userID, i.path, i.scope));
    }
    if (action === "show") {
      const i = showSchema.parse(body.value);
      return json(await git.show(wsID, userID, i.path, i.ref));
    }
    return json(await git.mutate(wsID, userID, action, body.value));
  }

  async function handleWriter(wsID: string, req: Request, userID: string) {
    if (req.method !== "GET") return new Response(null, { status: 405 });
    const source = await workspace(wsID, userID);
    const active =
      source.available && source.changeID
        ? await hasActiveCodingTurnIn(database.client, source.changeID)
        : false;
    const canWrite = source.available && !active;
    const state = !source.available ? "unavailable" : active ? "agent" : "human";
    return json({ state, canWrite });
  }

  async function handlePause(wsID: string, req: Request, userID: string) {
    if (req.body !== null) {
      const body = await readBody(req);
      if (!body.ok) return body.response;
      z.strictObject({ requestID: z.uuid().optional() }).parse(body.value);
    }
    return json(await lifecycle.pause(userID, { workspaceID: wsID }), 202);
  }

  async function handleSelection(
    wsID: string,
    sub: string | undefined,
    req: Request,
    userID: string,
  ) {
    if (!sub)
      return req.method === "GET"
        ? json(await context(wsID, userID))
        : new Response(null, { status: 405 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const source = await workspace(wsID, userID);
    if (!source.available)
      throw new CommandError("conflict", "This implementation is no longer active");
    if (sub === "pause") return handlePause(wsID, req, userID);
    await database.client.begin((tx) => workspaceWriteAuthorityIn(tx, wsID, userID));
    if (sub === "activity") {
      const current = await context(wsID, userID);
      if (!current.attemptID || current.state !== "ready" || !hub.use(current.attemptID))
        throw new CommandError("conflict", "Workspace compute is not running");
      return new Response(null, { status: 204 });
    }
    if (source.changeID) await runtimes.startPersisted(source.changeID, userID);
    else await runtimes.start(source.projectID, userID, wsID);
    return json(await context(wsID, userID), 202);
  }

  async function handleOperation(
    op: RegExpMatchArray,
    req: Request,
    authorized: EditorAuthorization,
  ) {
    const [, wsID, attemptID, resource, process, action, terminalID] = op;
    if (!wsID || !attemptID) return new Response(null, { status: 404 });
    const userID = authorized.grant.userID;
    await exactAttempt(wsID, attemptID, userID);
    if (resource === "processes/events" && req.method === "GET")
      return hub.processEvents.subscribe(
        attemptID,
        await executionToken(authorized, attemptID),
        req.signal,
      );
    if (resource === "processes" && req.method === "GET")
      return json(await runtimes.processOutput(attemptID));
    if (process && action && req.method === "POST") {
      await database.client.begin((tx) => workspaceWriteAuthorityIn(tx, wsID, userID));
      return json(
        await runtimes.processAction(attemptID, process, action as "start" | "stop" | "restart"),
      );
    }
    if (terminalID && req.method === "DELETE") {
      await database.client.begin((tx) => workspaceWriteAuthorityIn(tx, wsID, userID));
      return json(await runtimes.closeTerminal(attemptID, terminalID));
    }
    return new Response(null, { status: 405 });
  }

  return {
    async route(suffix: string, req: Request, authorized: EditorAuthorization) {
      const gitM = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/git\/(status|diff|show|stage|unstage|discard|commit|fetch|pull|push|branch-create|branch-switch|stash-push|stash-pop)$/,
      );
      if (gitM?.[1] && gitM[2]) return handleGit(gitM[1], gitM[2], req, authorized.grant.userID);
      const writerM = suffix.match(/^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/writer$/);
      if (writerM?.[1]) return handleWriter(writerM[1], req, authorized.grant.userID);
      const selM = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/runtime(?:\/(ensure|activity|pause))?$/,
      );
      if (selM?.[1]) return handleSelection(selM[1], selM[2], req, authorized.grant.userID);
      const opM = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/runtime\/([0-9a-f-]{36})\/(processes(?:\/events|\/(app(?:-[a-z][a-z0-9-]{0,26})?)\/(start|stop|restart))?|terminals\/([a-zA-Z0-9_-]{1,64}))$/,
      );
      return opM?.[1] && opM[2] ? handleOperation(opM, req, authorized) : undefined;
    },

    async socketData(
      suffix: string,
      authorized: EditorAuthorization,
    ): Promise<RuntimeSocketData | undefined> {
      const m = suffix.match(
        /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/runtime\/([0-9a-f-]{36})\/(?:terminal\/([a-zA-Z0-9_-]{1,64})|language\/(typescript|python))$/,
      );
      if (!m?.[1] || !m[2] || (!m[3] && !m[4])) return undefined;
      const [, wsID, attemptID, terminalID, language] = m;
      await exactAttempt(wsID, attemptID, authorized.grant.userID);
      await database.client.begin((tx) =>
        workspaceWriteAuthorityIn(tx, wsID, authorized.grant.userID),
      );
      return {
        kind: "browser",
        attemptID,
        channel: language ? "language" : "terminal",
        path: language ? `/${language}/${wsID}` : `/${terminalID}`,
        accessToken: await executionToken(authorized, attemptID),
      };
    },

    revokeEditor(editorToken: string) {
      for (const [k, s] of terminalGrants) {
        if (s.editorToken === editorToken) {
          access.revoke(s.token);
          terminalGrants.delete(k);
        }
      }
    },

    sweep() {
      for (const [k, s] of terminalGrants) if (!access.has(s.token)) terminalGrants.delete(k);
    },
  };
}
