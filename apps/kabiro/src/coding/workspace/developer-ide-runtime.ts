import { z } from "zod";
import type { createDatabase } from "#db/client";
import { activeRuns } from "../../agents/active-runs";
import {
  type AuthorizedWorkspaceRow,
  resolveAuthorizedWorkspaceIn,
} from "../../platform/access/workspace";
import { compressedJson, json, readBoundedJSON } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { readWorkspaceCompute } from "../runtime/actor-lifecycle";
import type { createRuntimeController, RuntimeHub, RuntimeSocketData } from "../runtime/api";
import { createPersonalGit } from "./personal-git";

const LANGUAGE_ID_RE = "typescript|python|go|rust";
const GIT_ROUTE_RE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/git\/(status|show|commit-files|stage|unstage|discard|commit|stash-push|stash-pop|fetch|pull|push|branch-create|branch-switch)$/;
const SEL_ROUTE_RE = /^\/api\/workspaces\/([0-9a-f-]{36})\/runtime(?:\/(ensure))?$/;
const OP_ROUTE_RE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/runtime\/(processes(?:\/events|\/(app(?:-[a-z][a-z0-9-]{0,26})?)\/(start|stop|restart))|terminals\/([a-zA-Z0-9_-]{1,64}))$/;
const WS_ROUTE_RE = new RegExp(
  `^/api/workspaces/([0-9a-f-]{36})/runtime/(?:terminal/([a-zA-Z0-9_-]{1,64})|language/(${LANGUAGE_ID_RE}))$`,
);
const showSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  ref: z.string().min(1).max(128).optional(),
});
const commitFilesSchema = z.strictObject({ ref: z.string().min(1).max(128) });
const statusSchema = z.strictObject({ skipEnrich: z.boolean().optional() });

export function createDeveloperIDERuntime(
  database: ReturnType<typeof createDatabase>,
  runtimes: Pick<
    ReturnType<typeof createRuntimeController>,
    "startWorkspace" | "processAction" | "closeTerminal"
  > &
    Partial<Pick<ReturnType<typeof createRuntimeController>, "get">>,
  hub: RuntimeHub,
  git: ReturnType<typeof createPersonalGit> = createPersonalGit(database, hub),
) {
  const toContext = (
    workspaceID: string,
    row: Pick<AuthorizedWorkspaceRow, "available" | "kind"> & {
      state: string;
      failure: string | null;
    },
    activeCodingTurn = false,
  ) =>
    !row.available
      ? {
          workspaceID,
          kind: row.kind,
          state: "unavailable",
          failure: "This implementation is no longer active. Its retained files are not replaced.",
          writerState: "unavailable" as const,
          canWrite: false,
        }
      : {
          workspaceID,
          kind: row.kind,
          state: row.state === "ready" && !hub.connected(workspaceID) ? "reconnecting" : row.state,
          failure: row.failure,
          writerState: activeCodingTurn ? ("agent" as const) : ("human" as const),
          canWrite: !activeCodingTurn,
        };

  async function resolveContext(workspaceID: string, userID: string, write = false) {
    const row = await resolveAuthorizedWorkspaceIn(database.db, { workspaceID, userID }, { write });
    const compute = await (runtimes.get
      ? runtimes.get(workspaceID)
      : readWorkspaceCompute(database.db, workspaceID));
    return {
      row,
      context: toContext(
        workspaceID,
        { ...row, state: compute?.state ?? "unknown", failure: compute?.failure ?? null },
        Boolean(row.available && row.changeID && activeRuns.byTicket(row.changeID)),
      ),
    };
  }

  async function requireConnected(wsID: string, userID: string, write = false) {
    const row = await resolveAuthorizedWorkspaceIn(
      database.db,
      { workspaceID: wsID, userID },
      { write },
    );
    if (!row.available || !hub.connected(wsID))
      throw new CommandError(
        "conflict",
        "This Runtime Attempt is not connected. Reopen the selected Workspace to resume compute.",
      );
    return { userID, projectID: row.projectID };
  }

  const readBody = async (request: Request) => {
    const parsed = await readBoundedJSON(request, { maxBytes: 64 * 1024, timeoutMs: 15_000 });
    return parsed.ok
      ? { ok: true as const, value: parsed.value }
      : { ok: false as const, response: json({ error: parsed.error }, parsed.status) };
  };

  async function handleGit(wsID: string, action: string, req: Request, userID: string) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (action === "status") {
      let skipEnrich = false;
      if (req.body !== null && req.headers.get("content-length") !== "0") {
        const body = await readBody(req);
        if (!body.ok) {
          if (body.response.status !== 400) return body.response;
        } else skipEnrich = statusSchema.parse(body.value).skipEnrich === true;
      }
      return compressedJson(
        req,
        await git.read(wsID, userID, undefined, skipEnrich ? { skipEnrich: true } : undefined),
      );
    }
    const body = await readBody(req);
    if (!body.ok) return body.response;
    if (action === "show") {
      const i = showSchema.parse(body.value);
      return compressedJson(req, await git.show(wsID, userID, i.path, i.ref));
    }
    if (action === "commit-files") {
      const i = commitFilesSchema.parse(body.value);
      return compressedJson(req, await git.commitFiles(wsID, userID, i.ref));
    }
    return compressedJson(req, await git.mutate(wsID, userID, action, body.value));
  }

  async function handleSelection(
    wsID: string,
    sub: string | undefined,
    req: Request,
    userID: string,
  ) {
    if (!sub)
      return req.method === "GET"
        ? json((await resolveContext(wsID, userID)).context)
        : new Response(null, { status: 405 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const started = await runtimes.startWorkspace(userID, { workspaceID: wsID });
    if (!started) return json((await resolveContext(wsID, userID)).context, 202);
    const source = await resolveAuthorizedWorkspaceIn(database.db, { workspaceID: wsID, userID });
    return json(
      toContext(
        wsID,
        {
          ...source,
          state: started.state,
          failure: started.failure ?? null,
        },
        Boolean(source.available && source.changeID && activeRuns.byTicket(source.changeID)),
      ),
      202,
    );
  }

  async function handleOperation(op: RegExpMatchArray, req: Request, userID: string) {
    const [, wsID, resource, process, action, terminalID] = op;
    if (!wsID) return new Response(null, { status: 404 });
    if (resource === "processes/events" && req.method === "GET") {
      const owner = await requireConnected(wsID, userID);
      return hub.processEvents.subscribe(wsID, owner, req.signal);
    }
    if (process && action && req.method === "POST") {
      await requireConnected(wsID, userID, true);
      return json(
        await runtimes.processAction(wsID, process, action as "start" | "stop" | "restart"),
      );
    }
    if (terminalID && req.method === "DELETE") {
      await requireConnected(wsID, userID, true);
      return json(await runtimes.closeTerminal(wsID, terminalID));
    }
    return new Response(null, { status: 405 });
  }

  return {
    matchesSocket: (pathname: string) => WS_ROUTE_RE.test(pathname),
    async route(suffix: string, req: Request, userID: string) {
      const gitM = suffix.match(GIT_ROUTE_RE);
      if (gitM?.[1] && gitM[2]) return handleGit(gitM[1], gitM[2], req, userID);
      const selM = suffix.match(SEL_ROUTE_RE);
      if (selM?.[1]) return handleSelection(selM[1], selM[2], req, userID);
      const opM = suffix.match(OP_ROUTE_RE);
      return opM?.[1] ? handleOperation(opM, req, userID) : undefined;
    },
    async socketData(suffix: string, userID: string): Promise<RuntimeSocketData | undefined> {
      const m = suffix.match(WS_ROUTE_RE);
      if (!m?.[1] || (!m[2] && !m[3])) return undefined;
      const [, wsID, terminalID, language] = m;
      const owner = await requireConnected(wsID, userID, true);
      return {
        attemptID: wsID,
        channel: language ? "language" : "terminal",
        path: language ? `/${language}/${wsID}` : `/${terminalID}`,
        owner,
      };
    },
  };
}
