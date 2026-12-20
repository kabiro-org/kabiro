import { existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { and, eq, exists, isNull } from "drizzle-orm";
import { hasActivePolicySession } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import { authUser, projectMembership } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  buildGrantRedeemResponse,
  type RuntimeIdentityPolicyReader,
  readGrantCookies,
} from "../../platform/access/runtime";
import { acceptsEncoding, negotiateEncoding } from "../../platform/server/compression";
import { json, kabiroRequestURL } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { developerIDEOrigin } from "../../shared/runtime-origins";
import { scopeRuntimeEmbedding } from "../runtime/api";
import type { createDeveloperIDERuntime } from "./developer-ide-runtime";
import { linkAbortSignal, trackStreamingResponse } from "./source-controller";
import type { createWorkspaceSourceController } from "./source-controller";

const DEFAULT_IDE_DIR = resolve(process.cwd(), "deploy/theia-ide/browser-app/lib/frontend");

export interface DeveloperIDEGrant {
  readonly userID: string;
  readonly sessionID: string;
  readonly expires: number;
  readonly embedded: boolean;
}
type CachedIDEGrant = DeveloperIDEGrant & { readonly kind: "exchange" | "access" };
export const developerIDEPath = (userID: string, epoch = 1) => `/editor/${userID}/${epoch}/`;

const MAX_IDE_GRANTS = 4_096;
const editorRoute = /^\/editor\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/1(\/.*)$/;
const sourceContextRoute = /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/context$/;
const sourceActionRoute =
  /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/(stat|list|files|read|write|mkdir|rename|delete|search|events)$/;
const editorApplicationFile =
  /^\/(?:[\w.-]+\/)*[\w.-]+\.(?:m?js|css|json|map|wasm|woff2?|ttf|eot|svg)$/;
const HASHED_ASSET_RE = /-[A-Z0-9]{8}\.[a-z0-9]+$/i;

export const IDE_ACCENT_PATTERN = /^#[0-9a-f]{3,8}$/i;
export const IDE_SURFACE_PATTERN = /^\d{1,3}\s+\d{1,3}\s+\d{1,3}$/;
export const isEditorApplicationFile = (suffix: string) =>
  !suffix.startsWith("/__kabiro/") &&
  editorApplicationFile.test(suffix) &&
  !suffix.split("/").includes("..");

async function assertDeveloperAccess(
  database: ReturnType<typeof createDatabase>,
  userID: string,
): Promise<void> {
  const [access] = await database.db
    .select({
      administratorSince: authUser.administratorSince,
      isDeveloper: exists(
        database.db
          .select({ userID: projectMembership.userId })
          .from(projectMembership)
          .where(
            and(eq(projectMembership.userId, userID), eq(projectMembership.role, "developer")),
          ),
      ),
    })
    .from(authUser)
    .where(and(eq(authUser.id, userID), isNull(authUser.disabledAt)));
  if (!access) throw new CommandError("forbidden", "Account access is disabled");
  if (!access.administratorSince && !access.isDeveloper)
    throw new CommandError("forbidden", "Developer access required");
}

function injectKabiroOriginMeta(response: Response, originMeta: string): Response {
  if (!response.body || !response.headers.get("content-type")?.includes("text/html"))
    return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("etag");
  const transformed = new HTMLRewriter()
    .on('meta[name="kabiro-origin"]', {
      element(el) {
        el.remove();
      },
    })
    .on("head", {
      element(head) {
        head.prepend(originMeta, { html: true });
      },
    })
    .transform(response);
  return new Response(transformed.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function resolveSafeEditorFile(rootDir: string, suffix: string): string | number {
  let rel: string;
  try {
    rel = decodeURIComponent(suffix === "/" ? "/index.html" : suffix);
  } catch {
    return 400;
  }
  if (
    rel.includes("\0") ||
    rel.split("/").some((p) => p === ".." || p.startsWith(".")) ||
    /\.(?:br|gz)$/.test(rel)
  )
    return 404;
  const fullPath = resolve(rootDir, `.${rel}`);
  return fullPath !== rootDir && !fullPath.startsWith(`${rootDir}${sep}`) ? 404 : fullPath;
}

function pickCompressedVariant(
  fullPath: string,
  acceptEncoding: string | null,
): { encoding: "br" | "gzip" | "identity"; path: string } {
  const preferred = negotiateEncoding(acceptEncoding, false);
  if (preferred === "br" && existsSync(`${fullPath}.br`))
    return { encoding: "br", path: `${fullPath}.br` };
  if (acceptsEncoding(acceptEncoding, "gzip") && existsSync(`${fullPath}.gz`))
    return { encoding: "gzip", path: `${fullPath}.gz` };
  return { encoding: "identity", path: fullPath };
}

function serveStaticEditorFile(
  rootDir: string,
  suffix: string,
  request: Request,
  originMeta: string,
): Response {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  const fullPath = resolveSafeEditorFile(rootDir, suffix);
  if (typeof fullPath === "number") return new Response(null, { status: fullPath });
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(fullPath);
    if (!info.isFile()) return new Response(null, { status: 404 });
  } catch {
    return new Response(null, { status: 404 });
  }
  const isIndex = fullPath === resolve(rootDir, "index.html");
  const { encoding, path: servedPath } = isIndex
    ? { encoding: "identity" as const, path: fullPath }
    : pickCompressedVariant(fullPath, request.headers.get("accept-encoding"));
  const servedInfo = encoding !== "identity" ? statSync(servedPath) : info;
  const etag = `W/"${encoding}-${servedInfo.size.toString(16)}-${Math.trunc(servedInfo.mtimeMs).toString(16)}"`;
  const headers = new Headers({
    "content-type": isIndex
      ? "text/html; charset=utf-8"
      : Bun.file(fullPath).type || "application/octet-stream",
    vary: "Accept-Encoding",
    "x-content-type-options": "nosniff",
    "cache-control":
      !isIndex && HASHED_ASSET_RE.test(fullPath)
        ? "private, max-age=31536000, immutable"
        : !isIndex
          ? "private, max-age=86400, stale-while-revalidate=604800"
          : "private, no-cache",
  });
  if (encoding !== "identity") headers.set("content-encoding", encoding);
  if (!isIndex) {
    headers.set("etag", etag);
    if (
      request.headers
        .get("if-none-match")
        ?.split(",")
        .some((v) => v.trim() === "*" || v.trim() === etag)
    )
      return new Response(null, { status: 304, headers });
  }
  const response = new Response(request.method === "HEAD" ? null : Bun.file(servedPath), {
    status: 200,
    headers,
  });
  return isIndex && request.method === "GET"
    ? injectKabiroOriginMeta(response, originMeta)
    : response;
}

export function createDeveloperIDEEdge(
  database: ReturnType<typeof createDatabase>,
  configuredIDEDir: string | undefined,
  sources: ReturnType<typeof createWorkspaceSourceController>,
  kabiroOrigin: string,
  runtime: ReturnType<typeof createDeveloperIDERuntime>,
  options?: { now?: () => number; policy?: RuntimeIdentityPolicyReader; skipAccessCheck?: boolean },
) {
  const originURL = new URL(kabiroOrigin);
  if (!["http:", "https:"].includes(originURL.protocol) || originURL.origin !== kabiroOrigin)
    throw new Error("Kabiro embedding requires its configured HTTP origin");
  const originMeta = `<meta name="kabiro-origin" content="${originURL.origin.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">`;
  const rawDir = (
    configuredIDEDir ??
    process.env["KABIRO_DEVELOPER_IDE_DIR"] ??
    DEFAULT_IDE_DIR
  ).trim();
  if (!rawDir) throw new CommandError("unavailable", "Developer IDE bundle is not configured");
  const ideDir = resolve(rawDir);

  const requests = new Map<AbortController, string>();
  const grantMap = new Map<string, CachedIDEGrant>();
  const now = options?.now ?? Date.now;
  const revokeGrant = (token: string) => {
    grantMap.delete(token);
    runtime.revokeEditor(token);
    for (const [controller, owner] of requests) if (owner === token) controller.abort();
  };
  const grantMatches = (grant: CachedIDEGrant, url: URL, userID: string) =>
    grant.userID === userID && url.origin === developerIDEOrigin(kabiroOrigin, grant.userID);
  const parseRoute = (request: Request) => {
    const url = kabiroRequestURL(request, kabiroOrigin);
    const m = url.pathname.match(editorRoute);
    return m?.[1] && m[2] ? { url, userID: m[1], suffix: m[2] } : null;
  };
  const hasValidSession = (grant: DeveloperIDEGrant) =>
    grant.expires <= now()
      ? Promise.resolve(false)
      : hasActivePolicySession(database.db, {
          userId: grant.userID,
          sessionId: grant.sessionID,
          policy: options?.policy?.(),
        });

  async function authorizeAccess(request: Request, userID: string, requireFresh = false) {
    const tokens = readGrantCookies(request, "kabiro_editor_access");
    if (!tokens.length) return undefined;
    const url = kabiroRequestURL(request, kabiroOrigin);
    const currentNow = now();
    for (const token of tokens) {
      const grant = grantMap.get(token);
      if (grant?.kind !== "access" || !grantMatches(grant, url, userID)) continue;
      if (grant.expires <= currentNow) {
        revokeGrant(token);
        continue;
      }
      if (!requireFresh) return { token, grant };
      if (!(await hasValidSession(grant)) || grantMap.get(token) !== grant) {
        revokeGrant(token);
        continue;
      }
      return { token, grant };
    }
    return undefined;
  }

  async function redeemExchangeGrant(url: URL, userID: string) {
    const grantParam = url.searchParams.get("kabiro-grant");
    const exchange = grantParam ? grantMap.get(grantParam) : undefined;
    if (!grantParam || exchange?.kind !== "exchange" || !grantMatches(exchange, url, userID))
      return undefined;
    if (!(await hasValidSession(exchange)) || grantMap.get(grantParam) !== exchange) {
      revokeGrant(grantParam);
      return undefined;
    }
    if (!grantMap.delete(grantParam)) return undefined;
    const accessToken = crypto.randomUUID();
    grantMap.set(accessToken, { ...exchange, kind: "access" });
    url.searchParams.delete("kabiro-grant");
    return buildGrantRedeemResponse({
      url,
      cookieName: "kabiro_editor_access",
      accessToken,
      cookiePath: developerIDEPath(userID),
      embedded: exchange.embedded,
      noStore: true,
    });
  }

  async function dispatch(
    parsed: NonNullable<ReturnType<typeof parseRoute>>,
    request: Request,
    authorized: NonNullable<Awaited<ReturnType<typeof authorizeAccess>>>,
    signal: AbortSignal,
  ): Promise<Response> {
    const scopedReq = new Request(request, { signal });
    const execution = await runtime.route(parsed.suffix, scopedReq, authorized);
    if (execution) return scopeRuntimeEmbedding(execution, kabiroOrigin);
    const sourceMatch = parsed.suffix.match(sourceActionRoute);
    const res =
      sourceMatch?.[1] && sourceMatch[2]
        ? await sources.forward(sourceMatch[1], parsed.userID, sourceMatch[2], scopedReq)
        : parsed.suffix.startsWith("/__kabiro/")
          ? json({ error: "Editor operation is unavailable" }, 404)
          : serveStaticEditorFile(ideDir, parsed.suffix, request, originMeta);
    return scopeRuntimeEmbedding(res, kabiroOrigin);
  }

  const storeGrant = (grant: CachedIDEGrant) => {
    const t = now();
    for (const [tok, g] of [...grantMap]) if (g.expires <= t) revokeGrant(tok);
    while (grantMap.size >= MAX_IDE_GRANTS) {
      const oldest = grantMap.keys().next().value;
      if (oldest === undefined) break;
      revokeGrant(oldest);
    }
    const token = crypto.randomUUID();
    grantMap.set(token, grant);
    return token;
  };

  return {
    matches: (path: string) => editorRoute.test(path),
    async issue(
      userID: string,
      sessionID: string,
      embedded: boolean,
      workspaceID?: string,
      theme?: "light" | "dark",
      issueOpts?: { accent?: string; surface?: string; projectID?: string },
    ) {
      if (!options?.skipAccessCheck) await assertDeveloperAccess(database, userID);
      let resolvedWorkspaceID: string | undefined;
      if (workspaceID) {
        await sources.get(workspaceID, userID);
        resolvedWorkspaceID = workspaceID;
      } else if (issueOpts?.projectID) {
        const candidateID = personalWorkspaceIdentity(issueOpts.projectID, userID).workspaceID;
        resolvedWorkspaceID = await sources.get(candidateID, userID).then(
          () => candidateID,
          (cause: unknown) => {
            if (cause instanceof CommandError) return undefined;
            throw cause;
          },
        );
      }
      const grant: CachedIDEGrant = {
        userID,
        sessionID,
        expires: now() + 8 * 60 * 60 * 1000,
        embedded,
        kind: "exchange",
      };
      if (!(await hasValidSession(grant)))
        throw new CommandError("forbidden", "Editor access required");
      const token = storeGrant(grant);
      const url = new URL(developerIDEPath(userID), developerIDEOrigin(kabiroOrigin, userID));
      url.searchParams.set("kabiro-grant", token);
      if (resolvedWorkspaceID) url.searchParams.set("workspace", resolvedWorkspaceID);
      if (theme) url.searchParams.set("theme", theme);
      if (issueOpts?.accent && IDE_ACCENT_PATTERN.test(issueOpts.accent))
        url.searchParams.set("accent", issueOpts.accent);
      if (issueOpts?.surface && IDE_SURFACE_PATTERN.test(issueOpts.surface))
        url.searchParams.set("surface", issueOpts.surface);
      return url.href;
    },
    async executionSocketData(request: Request) {
      const parsed = parseRoute(request);
      if (!parsed || request.headers.get("origin") !== parsed.url.origin)
        return json({ error: "Editor origin is invalid" }, 403);
      const authorized = await authorizeAccess(request, parsed.userID, true);
      if (!authorized) return json({ error: "Editor access required" }, 401);
      return (
        (await runtime.socketData(parsed.suffix, authorized)) ??
        json({ error: "Interactive path is invalid" }, 404)
      );
    },
    async route(request: Request) {
      const parsed = parseRoute(request);
      if (!parsed) return json({ error: "Editor path is invalid" }, 404);
      const redeemed = await redeemExchangeGrant(parsed.url, parsed.userID);
      if (redeemed) return redeemed;
      const isRead = request.method === "GET" || request.method === "HEAD";
      const isFastPath =
        (isRead &&
          (isEditorApplicationFile(parsed.suffix) ||
            parsed.suffix === "/__kabiro/context" ||
            sourceContextRoute.test(parsed.suffix))) ||
        sourceActionRoute.test(parsed.suffix) ||
        parsed.suffix.startsWith("/__kabiro/workspaces/");
      const authorized = await authorizeAccess(request, parsed.userID, !isFastPath);
      if (!authorized) return json({ error: "Editor access required" }, 401);
      if (!isRead && request.headers.get("origin") !== parsed.url.origin)
        return json({ error: "Editor origin is invalid" }, 403);
      if (parsed.suffix === "/__kabiro/context" && request.method === "GET")
        return json({ kabiroOrigin, userID: parsed.userID });
      const sourceCtx = parsed.suffix.match(sourceContextRoute);
      if (sourceCtx?.[1]) {
        if (request.method !== "GET") return new Response(null, { status: 405 });
        const source = await sources.get(sourceCtx[1], parsed.userID);
        return json({ workspaceID: source.workspaceID, label: source.label });
      }
      const { controller, unlink } = linkAbortSignal(request.signal);
      requests.set(controller, authorized.token);
      const finish = () => {
        requests.delete(controller);
        unlink();
      };
      try {
        const response = await dispatch(parsed, request, authorized, controller.signal);
        if (response.headers.get("content-type")?.includes("text/event-stream"))
          return trackStreamingResponse(response, controller, finish, {
            errorMessage: "Editor connection closed",
          });
        finish();
        return response;
      } catch (cause) {
        finish();
        controller.abort();
        throw cause;
      }
    },
    async revokeUser(userID: string) {
      for (const [token, grant] of [...grantMap]) if (grant.userID === userID) revokeGrant(token);
    },
    async sweep(userID?: string): Promise<boolean> {
      const currentNow = now();
      const active: Array<readonly [string, CachedIDEGrant]> = [];
      let swept = false;
      for (const [token, grant] of [...grantMap]) {
        if (userID && grant.userID !== userID) continue;
        swept = true;
        if (grant.expires <= currentNow) revokeGrant(token);
        else active.push([token, grant]);
      }
      const sessionResults = new Map<string, boolean>();
      const devResults = new Map<string, boolean>();
      const isGrantAllowed = async (grant: CachedIDEGrant): Promise<boolean> => {
        const sKey = `${grant.userID}:${grant.sessionID}`;
        let sessionOk = sessionResults.get(sKey);
        if (sessionOk === undefined) {
          sessionOk = await hasValidSession(grant);
          sessionResults.set(sKey, sessionOk);
        }
        if (!sessionOk) return false;
        if (options?.skipAccessCheck) return true;
        let devOk = devResults.get(grant.userID);
        if (devOk === undefined) {
          devOk = await assertDeveloperAccess(database, grant.userID).then(
            () => true,
            (cause: unknown) => {
              if (cause instanceof CommandError) return false;
              throw cause;
            },
          );
          devResults.set(grant.userID, devOk);
        }
        return devOk;
      };
      for (const [token, grant] of active) {
        if (!(await isGrantAllowed(grant))) revokeGrant(token);
      }
      runtime.sweep();
      return swept || requests.size > 0;
    },
  };
}
