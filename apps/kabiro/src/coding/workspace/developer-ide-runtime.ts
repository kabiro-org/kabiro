import { z } from "zod";
import type { createDatabase } from "#db/client";
import { activeRuns } from "../../agents/active-runs";
import type { createRuntimeAccess } from "../../platform/access/runtime";
import {
  type AuthorizedWorkspaceRow,
  resolveAuthorizedWorkspaceIn,
} from "../../platform/access/workspace";
import { json, readBoundedJSON, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createRuntimeController, RuntimeHub, RuntimeSocketData } from "../runtime/api";
import { createPersonalGit } from "./personal-git";

type IDESession = { readonly userID: string; readonly sessionID: string };
const LANGUAGE_ID_RE =
  "typescript|python|go|rust|astro|vue|svelte|html|css|json|yaml|c|cpp|java|csharp|php|ruby|bash|dockerfile|terraform|sql";
const GIT_ROUTE_RE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/git\/(status|diff|show|stage|unstage|discard|commit|fetch|pull|push|branch-create|branch-switch)$/;
const SEL_ROUTE_RE = /^\/api\/workspaces\/([0-9a-f-]{36})\/runtime(?:\/(ensure|activity|pause))?$/;
const OP_ROUTE_RE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/runtime\/([0-9a-f-]{36})\/(processes(?:\/events|\/(app(?:-[a-z][a-z0-9-]{0,26})?)\/(start|stop|restart))?|terminals\/([a-zA-Z0-9_-]{1,64}))$/;
const WS_ROUTE_RE = new RegExp(
  `^/api/workspaces/([0-9a-f-]{36})/runtime/([0-9a-f-]{36})/(?:terminal/([a-zA-Z0-9_-]{1,64})|language/(${LANGUAGE_ID_RE}))$`,
);
const EXECUTION_TTL_MS = 4 * 60 * 60 * 1_000;
type EditorAuthorization = IDESession;
const authOf = (a: EditorAuthorization) => ({
  userID: a.userID,
  sessionID: a.sessionID,
  ownerToken: `session:${a.sessionID}`,
  expires: Date.now() + EXECUTION_TTL_MS,
});
const diffSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  scope: z.enum(["working", "staged", "unstaged", "base"]).optional(),
});
const showSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  ref: z.string().min(1).max(128).optional(),
});
const statusSchema = z.strictObject({ skipEnrich: z.boolean().optional() });
const pauseBodySchema = z.strictObject({ requestID: z.uuid().optional() });

export function createDeveloperIDERuntime(
  database: ReturnType<typeof createDatabase>,
  runtimes: Pick<
    ReturnType<typeof createRuntimeController>,
    "startWorkspace" | "pauseWorkspace" | "processOutput" | "processAction" | "closeTerminal"
  >,
  hub: RuntimeHub,
  access: ReturnType<typeof createRuntimeAccess>,
) {
  const git = createPersonalGit(database, hub);

  const toContext = (
    workspaceID: string,
    row: Pick<
      AuthorizedWorkspaceRow,
      "available" | "kind" | "attemptID" | "attemptState" | "attemptFailure"
    >,
    activeCodingTurn = false,
  ) =>
    !row.available
      ? {
          workspaceID,
          kind: row.kind,
          attemptID: null,
          state: "unavailable",
          failure: "This implementation is no longer active. Its retained files are not replaced.",
          writerState: "unavailable" as const,
          canWrite: false,
        }
      : {
          workspaceID,
          kind: row.kind,
          attemptID: row.attemptID,
          state:
            row.attemptState === "ready" && row.attemptID && !hub.connected(row.attemptID)
              ? "reconnecting"
              : (row.attemptState ?? "stopped"),
          failure: row.attemptFailure,
          writerState: activeCodingTurn ? ("agent" as const) : ("human" as const),
          canWrite: !activeCodingTurn,
        };

  async function context(workspaceID: string, userID: string, write = false) {
    const row = await resolveAuthorizedWorkspaceIn(
      database.db,
      { workspaceID, userID },
      { write, attempt: "active-change" },
    );
    const active =
      row.available && row.changeID ? Boolean(activeRuns.byTicket(row.changeID)) : false;
    return toContext(workspaceID, row, active);
  }

  async function exactAttempt(
    workspaceID: string,
    attemptID: string,
    userID: string,
    write = false,
  ) {
    const current = await context(workspaceID, userID, write);
    if (current.attemptID !== attemptID || current.state !== "ready" || !hub.connected(attemptID))
      throw new CommandError(
        "conflict",
        "This Runtime Attempt is not connected. Reopen the selected Workspace to resume compute.",
      );
  }

  const executionToken = (authorized: EditorAuthorization, attemptID: string) => {
    const a = authOf(authorized);
    return Promise.resolve(
      access.findOwner(a.ownerToken, attemptID, "ide") ??
        access.issue({
          attemptID,
          channel: "ide",
          userID: a.userID,
          sessionID: a.sessionID,
          ownerToken: a.ownerToken,
          expires: a.expires,
          mode: "embedded",
        }),
    );
  };

  const readBody = async (request: Request) => {
    const parsed = await readBoundedJSON(request, { maxBytes: 64 * 1024, timeoutMs: 15_000 });
    return parsed.ok
      ? { ok: true as const, value: parsed.value }
      : { ok: false as const, response: json({ error: parsed.error }, parsed.status) };
  };

  const readGitStatusOptions = async (
    req: Request,
  ): Promise<{ ok: true; skipEnrich: boolean } | { ok: false; response: Response }> => {
    if (req.body === null || req.headers.get("content-length") === "0")
      return { ok: true, skipEnrich: false };
    const raw = await readBoundedRequestBody(req, { maxBytes: 4096, timeoutMs: 15_000 });
    if (!raw.ok)
      return raw.reason === "missing"
        ? { ok: true, skipEnrich: false }
        : {
            ok: false,
            response: json(
              {
                error:
                  raw.reason === "too-large"
                    ? "Request body is too large."
                    : "Request body timed out.",
              },
              raw.reason === "too-large" ? 413 : 408,
            ),
          };
    if (raw.bytes.byteLength === 0) return { ok: true, skipEnrich: false };
    try {
      const parsed = statusSchema.parse(JSON.parse(new TextDecoder().decode(raw.bytes)));
      return { ok: true, skipEnrich: parsed.skipEnrich === true };
    } catch (cause) {
      if (cause instanceof z.ZodError) throw cause;
      return { ok: false, response: json({ error: "Invalid JSON request body." }, 400) };
    }
  };

  async function handleGit(wsID: string, action: string, req: Request, userID: string) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (action === "status") {
      const opts = await readGitStatusOptions(req);
      if (!opts.ok) return opts.response;
      return json(
        await git.read(wsID, userID, undefined, opts.skipEnrich ? { skipEnrich: true } : undefined),
      );
    }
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
    if (sub === "pause") {
      if (req.body !== null) {
        const body = await readBody(req);
        if (!body.ok) return body.response;
        pauseBodySchema.parse(body.value);
      }
      return json(await runtimes.pauseWorkspace(userID, wsID), 202);
    }
    if (sub === "activity") {
      const current = await context(wsID, userID, true);
      if (!current.attemptID || current.state !== "ready" || !hub.use(current.attemptID))
        throw new CommandError("conflict", "Workspace compute is not running");
      return new Response(null, { status: 204 });
    }
    const started = await runtimes.startWorkspace(userID, { workspaceID: wsID });
    if (!started) return json(await context(wsID, userID), 202);
    const source = await resolveAuthorizedWorkspaceIn(
      database.db,
      { workspaceID: wsID, userID },
      { write: false, attempt: "none" },
    );
    return json(
      toContext(wsID, {
        ...source,
        attemptID: started.id,
        attemptState: started.state,
        attemptFailure: started.failure ?? null,
      }),
      202,
    );
  }

  async function handleOperation(
    op: RegExpMatchArray,
    req: Request,
    authorized: EditorAuthorization,
  ) {
    const [, wsID, attemptID, resource, process, action, terminalID] = op;
    if (!wsID || !attemptID) return new Response(null, { status: 404 });
    const { userID } = authOf(authorized);
    if (resource === "processes/events" && req.method === "GET") {
      await exactAttempt(wsID, attemptID, userID);
      return hub.processEvents.subscribe(
        attemptID,
        await executionToken(authorized, attemptID),
        req.signal,
      );
    }
    if (resource === "processes" && req.method === "GET") {
      await exactAttempt(wsID, attemptID, userID);
      return json(await runtimes.processOutput(attemptID));
    }
    if (process && action && req.method === "POST") {
      await exactAttempt(wsID, attemptID, userID, true);
      return json(
        await runtimes.processAction(attemptID, process, action as "start" | "stop" | "restart"),
      );
    }
    if (terminalID && req.method === "DELETE") {
      await exactAttempt(wsID, attemptID, userID, true);
      return json(await runtimes.closeTerminal(attemptID, terminalID));
    }
    return new Response(null, { status: 405 });
  }

  return {
    matchesSocket: (pathname: string) => WS_ROUTE_RE.test(pathname),
    async route(suffix: string, req: Request, authorized: EditorAuthorization) {
      const { userID } = authOf(authorized);
      const gitM = suffix.match(GIT_ROUTE_RE);
      if (gitM?.[1] && gitM[2]) return handleGit(gitM[1], gitM[2], req, userID);
      const selM = suffix.match(SEL_ROUTE_RE);
      if (selM?.[1]) return handleSelection(selM[1], selM[2], req, userID);
      const opM = suffix.match(OP_ROUTE_RE);
      return opM?.[1] && opM[2] ? handleOperation(opM, req, authorized) : undefined;
    },
    async socketData(
      suffix: string,
      authorized: EditorAuthorization,
    ): Promise<RuntimeSocketData | undefined> {
      const m = suffix.match(WS_ROUTE_RE);
      if (!m?.[1] || !m[2] || (!m[3] && !m[4])) return undefined;
      const [, wsID, attemptID, terminalID, language] = m;
      await exactAttempt(wsID, attemptID, authOf(authorized).userID, true);
      return {
        attemptID,
        channel: language ? "language" : "terminal",
        path: language ? `/${language}/${wsID}` : `/${terminalID}`,
        accessToken: await executionToken(authorized, attemptID),
      };
    },
  };
}
