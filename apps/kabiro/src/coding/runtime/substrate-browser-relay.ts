import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { routerURLSchema } from "./substrate-control";
import { substrateDigestImageSchema } from "./substrate-project-template";

const CONNECT_RETRY_DELAYS_MS = [50, 100, 200, 500] as const;
const [HTTP_HISTORY_SIZE, HTTP_PAGE_SIZE, HTTP_PAGE_MAX_BYTES] = [64, 8, 24 << 10];
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const HTTP_LIMITS_NOTICE =
  "Ephemeral proxied HTTP responses only. Counts and metadata exclude cookie values, credentials, and bodies. Truncated history is unknown.";

export class SubstrateBrowserOperationError extends Error {
  constructor(
    readonly action: string,
    message: string,
  ) {
    super(message);
  }
}

interface BrowserHttpObservation {
  sequence: number;
  observedAt: string;
  app: string;
  method: string;
  path: string;
  status: number;
  contentType: string | null;
  setCookieCount: number;
  corsOrigin: string | null;
}

export interface BrowserHttpObservationPage {
  observations: BrowserHttpObservation[];
  nextAfter: number;
  historyTruncated: boolean;
  more: boolean;
  limits: string;
}

export const substrateBrowserInstallationSchema = z.strictObject({
  image: substrateDigestImageSchema,
  routerURL: routerURLSchema,
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
export type SubstrateBrowserInstallation = z.infer<typeof substrateBrowserInstallationSchema>;

export const substrateBrowserConfigSchema = z.strictObject({
  routerURL: routerURLSchema,
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  actorName: z.string().regex(/^browser-[a-f0-9]{32}$/),
  actorUID: z.uuid(),
  runtimeAttemptId: z.uuid(),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  scope: z.strictObject({
    sessionId: z.uuid(),
    turnId: z.uuid(),
    agentSessionId: z.string().startsWith("ses").max(200),
    ownerId: z
      .string()
      .regex(/^(?:[a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i),
  }),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  apps: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
    .min(1)
    .max(8),
});
export type SubstrateBrowserConfiguration = z.infer<typeof substrateBrowserConfigSchema>;

export type SubstrateBrowserOperation = {
  operationId: string;
  action: string;
  runtimeAttemptId: string;
  generation: number;
  data: string;
};

export function createBrowserHttpObserver(
  _apps: ReadonlyArray<{ name: string; target: string }> = [],
) {
  let sequence = 0;
  const ring: BrowserHttpObservation[] = [];
  return {
    observe(app: string, request: Request, rawPath: string, response: Response) {
      const path = rawPath.split(/[?#]/, 1)[0] || "/";
      const ct = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || null;
      const acao = response.headers.get("access-control-allow-origin")?.trim() || null;
      const corsOrigin = !acao
        ? null
        : acao === "*" || acao === "null" || /^https?:\/\/[^,\s]+$/.test(acao)
          ? acao.slice(0, 128)
          : "redacted-or-invalid";
      if (ring.length >= HTTP_HISTORY_SIZE) ring.shift();
      ring.push({
        sequence: ++sequence,
        observedAt: new Date().toISOString(),
        app,
        method: ALLOWED_HTTP_METHODS.has(request.method) ? request.method : "OTHER",
        path:
          path.length > 512 || !path.startsWith("/") || /[\r\n\0]/.test(path)
            ? "[omitted invalid or oversized path]"
            : path,
        status: response.status,
        contentType: ct ? ct.slice(0, 128) : null,
        setCookieCount: response.headers.getSetCookie().length,
        corsOrigin,
      });
    },
    page(app: string, after: number): BrowserHttpObservationPage {
      const oldest = ring[0]?.sequence ?? sequence + 1;
      const matching = ring.filter((o) => o.app === app && o.sequence > after);
      const observations: BrowserHttpObservation[] = [];
      let bytes = 0;
      for (const item of matching) {
        if (observations.length >= HTTP_PAGE_SIZE) break;
        const size = Buffer.byteLength(JSON.stringify(item));
        if (observations.length > 0 && bytes + size > HTTP_PAGE_MAX_BYTES) break;
        observations.push(item);
        bytes += size;
      }
      return {
        observations,
        nextAfter: observations.at(-1)?.sequence ?? after,
        historyTruncated: after > 0 && after + 1 < oldest,
        more: matching.length > observations.length,
        limits: HTTP_LIMITS_NOTICE,
      };
    },
  };
}

const operationResponseSchema = z.object({
  operationId: z.string(),
  action: z.string(),
  data: z.string().optional(),
  error: z.string().optional(),
});

async function readBoundedBytes(stream: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      total += value.byteLength;
      if (total > maxBytes) throw new Error("Native Browser recording exceeds its bound");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function connectSubstrateBrowser(
  rawConfig: SubstrateBrowserConfiguration,
  signal?: AbortSignal,
) {
  const config = substrateBrowserConfigSchema.parse(rawConfig);
  const [ca, credential] = await Promise.all([
    readFile(config.caFile),
    readFile(config.credentialFile),
  ]);
  const authHeaders = {
    "ate-target-actor": `${config.atespace}/${config.actorName}`,
    Authorization: `Bearer ${config.token}`,
    "X-Kabiro-Actor-UID": config.actorUID,
    "X-Kabiro-Browser-Session": config.scope.sessionId,
  };
  const tls = {
    ca,
    cert: credential,
    key: credential,
    rejectUnauthorized: true,
    serverName: "atenet-router.ate-system.svc",
  };
  const httpBaseURL = config.routerURL.replace(/^ws(s?):/, "http$1:");
  const sessionAbort = new AbortController();
  let closed = false;
  const combineSignal = (timeoutMS: number, callSignal?: AbortSignal) =>
    AbortSignal.any([
      sessionAbort.signal,
      AbortSignal.timeout(timeoutMS),
      ...(callSignal ? [callSignal] : []),
    ]);

  // Verify the Browser Actor HTTP endpoint is ready before dispatching operations.
  for (let attempt = 1; ; attempt++) {
    try {
      const readyRes = await fetch(new URL("/readyz", httpBaseURL), {
        method: "GET",
        headers: { "ate-target-actor": authHeaders["ate-target-actor"] },
        tls,
        signal: combineSignal(10_000, signal),
      });
      await readyRes.body?.cancel().catch(() => {});
      if (readyRes.ok) break;
      if (attempt >= 5) throw new Error(`Native Browser readiness failed (${readyRes.status})`);
    } catch (cause) {
      if (signal?.aborted || attempt >= 5) throw cause;
    }
    await delay(CONNECT_RETRY_DELAYS_MS[Math.min(attempt - 1, 3)] ?? 500, undefined, { signal });
  }

  return {
    async operation(operation: SubstrateBrowserOperation, callSignal?: AbortSignal) {
      if (closed)
        throw new Error("Native Browser connection ended; do not replay unknown operations");
      const response = await fetch(new URL("/operation", httpBaseURL), {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ type: "operation-request", ...operation }),
        tls,
        signal: combineSignal(operation.action === "browser-call" ? 60_000 : 45_000, callSignal),
      });
      if (!response.ok)
        throw new Error("Native Browser operation was not confirmed; do not replay it");
      const parsed = operationResponseSchema.parse(await response.json());
      if (parsed.operationId !== operation.operationId || parsed.action !== operation.action)
        throw new Error("Native Browser response is invalid; do not replay unknown operations");
      if (parsed.error) throw new SubstrateBrowserOperationError(parsed.action, parsed.error);
      return parsed.data === undefined ? {} : { data: parsed.data };
    },
    async openRecordingStream(maxBytes: number, callSignal?: AbortSignal) {
      if (closed)
        throw new Error("Native Browser connection ended; do not replay unknown operations");
      const response = await fetch(new URL("/recording", httpBaseURL), {
        method: "GET",
        headers: authHeaders,
        tls,
        signal: combineSignal(45_000, callSignal),
      });
      if (!response.ok || !response.body)
        throw new Error("Native Browser recording download is unavailable");
      const rawLen = response.headers.get("content-length");
      const contentLength =
        rawLen !== null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : undefined;
      if (contentLength !== undefined && contentLength > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error("Native Browser recording exceeds its bound");
      }
      return { body: response.body, contentLength };
    },
    async downloadRecording(maxBytes: number, callSignal?: AbortSignal) {
      const { body } = await this.openRecordingStream(maxBytes, callSignal);
      return readBoundedBytes(body, maxBytes);
    },
    close() {
      if (closed) return;
      closed = true;
      sessionAbort.abort(new Error("Native Browser session closed"));
    },
  };
}
