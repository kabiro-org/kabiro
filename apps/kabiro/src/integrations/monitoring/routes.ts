import { createHash } from "node:crypto";
import { z } from "zod";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { AuthenticatedHookPreview, createMonitoringController } from "./controller";
import { monitoringSignals } from "./payload";

async function boundedBody(request: Request, limit: number) {
  const result = await readBoundedRequestBody(request, { maxBytes: limit, timeoutMs: 10_000 });
  if (!result.ok) {
    if (result.reason === "too-large")
      throw new CommandError("conflict", "Webhook body is too large");
    if (result.reason === "timeout") throw new CommandError("conflict", "Webhook body timed out");
    throw new SyntaxError("JSON body required");
  }
  return Buffer.from(result.bytes);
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
  isOtlpTraces: boolean;
};

function parseIntakeRoute(pathname: string): ParsedIntakeRoute | null {
  const route = pathname.match(
    /^\/hooks\/(?:inputs|monitoring)\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})(\/v1\/traces)?$/,
  );
  const hookId = route?.[1];
  const presentedCredential = route?.[2];
  if (!hookId || !presentedCredential || !z.uuid().safeParse(hookId).success) return null;
  return {
    hookId,
    presentedCredential,
    isOtlpTraces: Boolean(route[3]),
  };
}

async function handleOtlpIntake(
  controller: MonitoringController,
  parsed: ParsedIntakeRoute,
  digest: string,
  payload: unknown,
  authenticated?: AuthenticatedHookPreview,
): Promise<Response> {
  let result: Awaited<ReturnType<MonitoringController["receiveOtel"]>>;
  try {
    result = await (authenticated
      ? controller.receiveOtel(
          parsed.hookId,
          parsed.presentedCredential,
          digest,
          payload,
          authenticated,
        )
      : controller.receiveOtel(parsed.hookId, parsed.presentedCredential, digest, payload));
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
  authenticated?: AuthenticatedHookPreview,
): Promise<Response> {
  let signals: ReturnType<typeof monitoringSignals>;
  try {
    signals = monitoringSignals(payload);
  } catch (cause) {
    return response({ error: cause instanceof Error ? cause.message : "Invalid alert" }, 400);
  }
  const result = await (authenticated
    ? controller.receive(parsed.hookId, parsed.presentedCredential, digest, signals, authenticated)
    : controller.receive(parsed.hookId, parsed.presentedCredential, digest, signals));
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
): Promise<AuthenticatedHookPreview | true | null> {
  if (!parsed || request.headers.has("origin")) return null;
  const authenticated = await controller.authenticate(parsed.hookId, parsed.presentedCredential);
  return authenticated || null;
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
      const parsed = parseIntakeRoute(url.pathname);
      const auth = await authenticateIntakeRoute(controller, request, parsed);
      if (!auth || !parsed) return response({ error: "Webhook not found" }, 404);
      const headerError = validateIntakeHeaders(request);
      if (headerError) return headerError;
      const preauthenticated = typeof auth === "object" ? auth : undefined;
      try {
        const raw = await boundedBody(request, parsed.isOtlpTraces ? 512 * 1024 : 128 * 1024);
        const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
        const digest = createHash("sha256").update(raw).digest("hex");
        return parsed.isOtlpTraces
          ? await handleOtlpIntake(controller, parsed, digest, payload, preauthenticated)
          : await handleAlertIntake(controller, parsed, digest, payload, preauthenticated);
      } catch (cause) {
        return mapIntakeError(cause);
      }
    },
  };
}
