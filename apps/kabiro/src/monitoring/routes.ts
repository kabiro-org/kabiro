import { createHash } from "node:crypto";
import { z } from "zod";
import { CommandError } from "../command-error";
import { json } from "../http";
import type { createMonitoringController } from "./controller";
import { monitoringSignals } from "./payload";

async function boundedBody(request: Request, limit: number) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit)
    throw new CommandError("conflict", "Webhook body is too large");
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("JSON body required");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new CommandError("conflict", "Webhook body timed out")),
      10_000,
    );
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) throw new CommandError("conflict", "Webhook body is too large");
      chunks.push(next.value);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
}
function response(value: unknown, status: number, headers?: HeadersInit) {
  const result = json(value, status);
  result.headers.set("cache-control", "no-store");
  result.headers.set("referrer-policy", "no-referrer");
  new Headers(headers).forEach((value, key) => {
    result.headers.set(key, value);
  });
  return result;
}

type MonitoringController = ReturnType<typeof createMonitoringController>;

type ParsedIntakeRoute = {
  hookId: string;
  presentedCredential: string;
  authKind: "secret" | "deploy-bearer";
  isOtlpTraces: boolean;
};

function parseIntakeRoute(request: Request, pathname: string): ParsedIntakeRoute | null {
  const route = pathname.match(
    /^\/hooks\/(?:inputs|monitoring)\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})(\/v1\/traces)?$/,
  );
  const bearerOtlpRoute = route
    ? null
    : pathname.match(/^\/hooks\/(?:inputs|monitoring)\/([0-9a-f-]{36})\/v1\/traces$/);
  const authHeader = request.headers.get("authorization") ?? "";
  const bearerMatch = /^Bearer\s+([A-Za-z0-9_-]{20,128})$/i.exec(authHeader.trim());

  const hookId = route?.[1] ?? bearerOtlpRoute?.[1];
  const presentedCredential = route?.[2] ?? bearerMatch?.[1];
  if (!hookId || !presentedCredential || !z.uuid().safeParse(hookId).success) return null;
  return {
    hookId,
    presentedCredential,
    authKind: route ? "secret" : "deploy-bearer",
    isOtlpTraces: Boolean(route?.[3] || bearerOtlpRoute),
  };
}

async function handleOtlpIntake(
  controller: MonitoringController,
  parsed: ParsedIntakeRoute,
  digest: string,
  payload: unknown,
): Promise<Response> {
  let result: Awaited<ReturnType<MonitoringController["receiveOtel"]>>;
  try {
    result = await controller.receiveOtel(
      parsed.hookId,
      parsed.presentedCredential,
      digest,
      payload,
      parsed.authKind,
    );
  } catch (cause) {
    if (cause instanceof CommandError) throw cause;
    return response(
      { error: cause instanceof Error ? cause.message : "Invalid OTLP payload" },
      400,
    );
  }
  if (result.limited)
    return response({ error: "Webhook rate limit reached" }, 429, { "retry-after": "60" });
  return response(
    {
      partialSuccess: {},
      tracesAccepted: result.tracesAccepted,
      incidentsAccepted: result.incidentsAccepted,
    },
    200,
  );
}

async function handleAlertIntake(
  controller: MonitoringController,
  parsed: ParsedIntakeRoute,
  digest: string,
  payload: unknown,
): Promise<Response> {
  let signals: ReturnType<typeof monitoringSignals>;
  try {
    signals = monitoringSignals(payload);
  } catch (cause) {
    return response({ error: cause instanceof Error ? cause.message : "Invalid alert" }, 400);
  }
  const result = await controller.receive(
    parsed.hookId,
    parsed.presentedCredential,
    digest,
    signals,
  );
  if (result.limited)
    return response({ error: "Webhook rate limit reached" }, 429, { "retry-after": "60" });
  return response(
    {
      accepted: result.accepted,
      duplicates: result.duplicates,
      ignored: result.ignored,
    },
    202,
  );
}

async function authenticateIntakeRoute(
  controller: MonitoringController,
  request: Request,
  parsed: ParsedIntakeRoute | null,
): Promise<boolean> {
  if (!parsed || request.headers.has("origin")) return false;
  return parsed.authKind === "secret"
    ? Boolean(await controller.authenticate(parsed.hookId, parsed.presentedCredential))
    : Boolean(await controller.authenticateDeployOtel?.(parsed.hookId, parsed.presentedCredential));
}

function validateIntakeHeaders(request: Request): Response | null {
  if (request.method !== "POST") return response({ error: "Use POST" }, 405, { allow: "POST" });
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (!contentType || !/^application\/(?:[a-z0-9.-]+\+)?json$/i.test(contentType))
    return response({ error: "Send application/json" }, 415);
  return null;
}

function mapIntakeError(cause: unknown): Response {
  if (cause instanceof SyntaxError || cause instanceof TypeError)
    return response({ error: "Send a valid UTF-8 JSON object" }, 400);
  if (cause instanceof CommandError)
    return response({ error: cause.message }, cause.code === "not-found" ? 404 : 409);
  throw cause;
}

export function createMonitoringRoutes(controller: MonitoringController) {
  return {
    async intake(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (!/^\/hooks\/(?:inputs|monitoring)\//.test(url.pathname)) return undefined;
      const parsed = parseIntakeRoute(request, url.pathname);
      if (!(await authenticateIntakeRoute(controller, request, parsed)) || !parsed)
        return response({ error: "Webhook not found" }, 404);
      const headerError = validateIntakeHeaders(request);
      if (headerError) return headerError;
      try {
        const raw = await boundedBody(request, parsed.isOtlpTraces ? 512 * 1024 : 128 * 1024);
        const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
        const digest = createHash("sha256").update(raw).digest("hex");
        return parsed.isOtlpTraces
          ? await handleOtlpIntake(controller, parsed, digest, payload)
          : await handleAlertIntake(controller, parsed, digest, payload);
      } catch (cause) {
        return mapIntakeError(cause);
      }
    },
  };
}
