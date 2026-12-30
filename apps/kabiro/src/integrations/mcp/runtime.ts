import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { ticket, workspace, workspaceCodingSession } from "#db/schema";
import { runtimeKabiroMcpToken } from "#domain/runtime";
import { activeRuns, timingSafeEqualString } from "../../agents/active-runs";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { createMCPController, mcpFetch } from "./controller";

export async function runtimeMCPAuthority(
  database: ReturnType<typeof createDatabase>,
  workspaceID: string,
  sessionID?: string,
  requireBuild = false,
) {
  const [ws] = await database.db
    .select({
      id: workspace.id,
      projectId: workspace.projectId,
      kind: workspace.kind,
      ownerUserId: workspace.ownerUserId,
      actorUid: workspace.actorUid,
      ticketId: workspace.ticketId,
    })
    .from(workspace)
    .where(eq(workspace.id, workspaceID));
  if (!ws?.actorUid) return null;
  const [session] = await database.db
    .select({ admission: workspaceCodingSession.admission })
    .from(workspaceCodingSession)
    .where(
      and(
        eq(workspaceCodingSession.workspaceId, workspaceID),
        sessionID ? eq(workspaceCodingSession.opencodeSessionId, sessionID) : undefined,
        isNotNull(workspaceCodingSession.admission),
        requireBuild
          ? sql`coalesce(${workspaceCodingSession.admission}->>'mode', 'build') = 'build' AND ${workspaceCodingSession.admission}->>'kind' IN ('build', 'repair')`
          : undefined,
      ),
    )
    .orderBy(desc(workspaceCodingSession.updatedAt))
    .limit(1);
  const run = activeRuns
    .all()
    .find(
      (r) =>
        r.attemptId === workspaceID &&
        (!sessionID || r.sessionId === sessionID) &&
        (!requireBuild || r.kind === "build" || r.kind === "repair"),
    );
  const admission = run ?? session?.admission;
  if (!admission || admission.kind === "review") return null;
  const userID = ws.kind === "personal" ? ws.ownerUserId : admission.userId;
  if (!userID || (ws.kind === "personal" && admission.userId !== userID)) return null;
  if (ws.kind === "ticket") {
    const [change] = await database.db
      .select({ admission: ticket.codingAdmission })
      .from(ticket)
      .where(eq(ticket.id, ws.ticketId as string));
    if (change?.admission?.id !== admission.id) return null;
  }
  const authority = await resolveAuthorizedWorkspaceIn(database.db, { workspaceID, userID });
  if (!authority.available) return null;
  const plan = "mode" in admission && admission.mode === "plan";
  if (requireBuild && (plan || (admission.kind !== "build" && admission.kind !== "repair")))
    return null;
  return { projectID: ws.projectId, userID, personal: ws.kind === "personal", plan };
}

export const validRuntimeMCPRequest = (request: Request, secret: string, workspaceID: string) =>
  !request.headers.has("origin") &&
  timingSafeEqualString(
    request.headers.get("authorization"),
    `Bearer ${runtimeKabiroMcpToken(secret, workspaceID)}`,
  );

type RuntimePayload = { method?: string; params?: { _meta?: Record<string, unknown> } };
type RuntimeBody =
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; payload: RuntimePayload | null }
  | { ok: false; status: number };
const runtimeBodies = new WeakMap<Request, Promise<RuntimeBody>>();

function readRuntimeBody(request: Request, preserveBody = false): Promise<RuntimeBody> {
  const existing = runtimeBodies.get(request);
  if (existing) return existing;
  const pending = (async (): Promise<RuntimeBody> => {
    const body = await readBoundedRequestBody(preserveBody ? request.clone() : request, {
      maxBytes: 256 << 10,
      timeoutMs: 15_000,
      signal: request.signal,
    });
    if (!body.ok) return { ok: false, status: body.reason === "too-large" ? 413 : 400 };
    try {
      const payload: unknown = JSON.parse(new TextDecoder().decode(body.bytes));
      if (Array.isArray(payload)) return { ok: false, status: 403 };
      return {
        ok: true,
        bytes: body.bytes,
        payload: payload && typeof payload === "object" ? (payload as RuntimePayload) : null,
      };
    } catch {
      return { ok: false, status: 400 };
    }
  })();
  runtimeBodies.set(request, pending);
  return pending;
}

function validPayload(payload: RuntimePayload | null) {
  if (payload?.method !== "tools/call") return true;
  const sessionID = payload.params?._meta?.["ai.opencode/sessionID"];
  return (
    typeof sessionID === "string" &&
    sessionID.length > 0 &&
    sessionID.length <= 200 &&
    sessionID.trim() === sessionID
  );
}

export async function validRuntimeMCPCall(request: Request) {
  if (request.method !== "POST") return true;
  // The native MCP handler still owns the original body; share one bounded clone between checks.
  const body = await readRuntimeBody(request, true);
  return body.ok && validPayload(body.payload);
}

export async function runtimeMCPRequestSession(request: Request): Promise<string | undefined> {
  if (request.method !== "POST") return undefined;
  const body = await readRuntimeBody(request, true);
  const sessionID =
    body.ok && body.payload?.method === "tools/call"
      ? body.payload.params?._meta?.["ai.opencode/sessionID"]
      : undefined;
  return typeof sessionID === "string" ? sessionID : undefined;
}

export function confinedMCPURL(endpoint: string, remotePath: string | null, allowSSE = false): URL {
  const target = new URL(endpoint);
  if (!remotePath) return target;
  const path = remotePath.split(/[?#]/)[0] ?? "";
  if (/(?:^|\/)\.{1,2}(?:\/|$)|\\|%2e|%2f|%5c|%25/i.test(path))
    throw new CommandError("forbidden", "MCP transport path is invalid");
  const candidate = new URL(remotePath, target);
  const directory = target.pathname.slice(0, target.pathname.lastIndexOf("/") + 1);
  if (
    candidate.origin !== target.origin ||
    (candidate.pathname !== target.pathname &&
      (!allowSSE || !candidate.pathname.startsWith(directory)))
  )
    throw new CommandError("forbidden", "MCP transport endpoint is outside this connection");
  return candidate;
}
const pathToken = (secret: string, workspaceID: string, mcpID: string, path: string) =>
  runtimeKabiroMcpToken(secret, JSON.stringify(["mcp-transport", workspaceID, mcpID, path]));

export async function proxyRuntimeMCP(
  request: Request,
  database: ReturnType<typeof createDatabase>,
  secret: string,
  workspaceID: string,
  mcpID: string,
  controller = createMCPController(database),
) {
  if (!validRuntimeMCPRequest(request, secret, workspaceID))
    return json({ error: "Runtime MCP authentication required" }, 403);
  const body =
    request.method === "POST" ||
    (request.method !== "GET" && request.method !== "HEAD" && request.body)
      ? await readRuntimeBody(request)
      : undefined;
  if (body && !body.ok) return json({ error: "Invalid runtime MCP body" }, body.status);
  if (body?.ok && !validPayload(body.payload))
    return json({ error: "Runtime MCP authentication required" }, 403);
  const session =
    body?.ok && body.payload?.method === "tools/call"
      ? body.payload.params?._meta?.["ai.opencode/sessionID"]
      : undefined;
  const sessionID = typeof session === "string" ? session : undefined;
  const authority = await runtimeMCPAuthority(database, workspaceID, sessionID, true);
  if (!authority) return json({ error: "No active Build authority" }, 403);
  const entries = await controller.resolveAssignment("build", database.db, authority);
  const entry = entries.find((e) => e.id === mcpID);
  if (!entry) return json({ error: "Connection is not enabled for this Workspace" }, 403);
  const proxyURL = new URL(request.url);
  const remotePath = proxyURL.searchParams.get("remotePath");
  let target: URL;
  try {
    const allowSSE = Boolean(
      remotePath &&
        timingSafeEqualString(
          proxyURL.searchParams.get("transport"),
          pathToken(secret, workspaceID, mcpID, remotePath),
        ),
    );
    target = confinedMCPURL(entry.content.endpoint, remotePath, allowSSE);
  } catch {
    return json({ error: "MCP transport endpoint is outside this connection" }, 403);
  }
  const headers = new Headers();
  for (const key of [
    "accept",
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "last-event-id",
  ]) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }
  for (const [key, value] of Object.entries(entry.headers)) headers.set(key, value);
  const response = await mcpFetch(target.href, {
    method: request.method,
    headers,
    signal: request.signal,
    ...(body?.ok ? { body: body.bytes } : {}),
  });
  const output = new Headers({ "cache-control": "no-store" });
  for (const key of ["content-type", "mcp-session-id", "mcp-protocol-version"]) {
    const value = response.headers.get(key);
    if (value) output.set(key, value);
  }
  let responseBody = response.body;
  if (responseBody && response.headers.get("content-type")?.includes("text/event-stream")) {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    let endpointEvent = false;
    const rewrite = (line: string) => {
      if (line.startsWith("event:")) endpointEvent = line.slice(6).trim() === "endpoint";
      if (!line.trim()) endpointEvent = false;
      if (endpointEvent && line.startsWith("data:")) {
        const endpoint = confinedMCPURL(entry.content.endpoint, line.slice(5).trim(), true);
        const proxy = new URL(request.url);
        const path = `${endpoint.pathname}${endpoint.search}`;
        proxy.searchParams.set("remotePath", path);
        proxy.searchParams.set("transport", pathToken(secret, workspaceID, mcpID, path));
        return `data: ${proxy.href}\n`;
      }
      return `${line}\n`;
    };
    responseBody = responseBody.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, stream) {
          buffer += decoder.decode(chunk, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) stream.enqueue(encoder.encode(rewrite(line)));
          if (buffer.length > 1048576) throw new Error("MCP event exceeds transport capacity");
        },
        flush(stream) {
          buffer += decoder.decode();
          if (buffer) stream.enqueue(encoder.encode(rewrite(buffer)));
        },
      }),
    );
  }
  return new Response(responseBody, { status: response.status, headers: output });
}
