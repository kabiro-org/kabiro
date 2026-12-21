import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { AuthenticatedHookPreview, createMonitoringController } from "./controller";
import { monitoringSignals } from "./payload";

const gunzipAsync = promisify(gunzip);
type MonitoringController = ReturnType<typeof createMonitoringController>;

const response = (value: unknown, status: number, headers?: HeadersInit) =>
  json(value, status, {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    ...Object.fromEntries(new Headers(headers).entries()),
  });
const rateLimited = () =>
  response({ error: "Webhook rate limit reached" }, 429, { "retry-after": "60" });

async function readPayloadBody(request: Request, maxBytes: number, gzip: boolean) {
  const body = await readBoundedRequestBody(request, { maxBytes, timeoutMs: 10_000 });
  if (!body.ok) {
    if (body.reason === "too-large")
      throw new CommandError("conflict", "Webhook body is too large");
    if (body.reason === "timeout") throw new CommandError("conflict", "Webhook body timed out");
    throw new SyntaxError("JSON body required");
  }
  let raw = Buffer.from(body.bytes);
  if (gzip) {
    try {
      raw = await gunzipAsync(raw, { maxOutputLength: maxBytes });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE")
        throw new CommandError("conflict", "Webhook body is too large");
      throw new SyntaxError("Invalid gzip body");
    }
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
}

async function dispatchPayload(
  controller: MonitoringController,
  hookId: string,
  credential: string,
  otlp: boolean,
  payload: unknown,
  auth: AuthenticatedHookPreview,
) {
  if (otlp) {
    try {
      const res = await controller.receiveOtel(hookId, credential, payload, auth);
      return res.limited
        ? rateLimited()
        : response(
            {
              partialSuccess: {},
              servicesObserved: res.servicesObserved,
              incidentsAccepted: res.incidentsAccepted,
            },
            200,
          );
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      return response(
        { error: cause instanceof Error ? cause.message : "Invalid OTLP payload" },
        400,
      );
    }
  }
  let signals: ReturnType<typeof monitoringSignals>;
  try {
    signals = monitoringSignals(payload);
  } catch (cause) {
    return response({ error: cause instanceof Error ? cause.message : "Invalid alert" }, 400);
  }
  const res = await controller.receive(hookId, credential, signals, auth);
  return res.limited
    ? rateLimited()
    : response({ accepted: res.accepted, duplicates: res.duplicates, ignored: res.ignored }, 202);
}

function checkRequestHeaders(request: Request): boolean | Response {
  const ct = request.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!/^application\/(?:[a-z0-9.-]+\+)?json$/i.test(ct))
    return response({ error: "Send application/json" }, 415);
  const enc = request.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  if (enc && enc !== "identity" && enc !== "gzip")
    return response({ error: "Unsupported content-encoding; use identity or gzip" }, 415);
  return enc === "gzip";
}

const mapError = (cause: unknown) => {
  if (cause instanceof SyntaxError || cause instanceof TypeError)
    return response({ error: "Send a valid JSON payload" }, 400);
  if (cause instanceof CommandError)
    return response({ error: cause.message }, cause.code === "not-found" ? 404 : 409);
  throw cause;
};

export function createMonitoringRoutes(controller: MonitoringController) {
  return {
    async intake(request: Request): Promise<Response | undefined> {
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith("/hooks/inputs/")) return undefined;
      const [, hookId, credential, otlp] =
        pathname.match(/^\/hooks\/inputs\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})(\/v1\/traces)?$/) ??
        [];
      if (
        !hookId ||
        !credential ||
        !z.uuid().safeParse(hookId).success ||
        request.headers.has("origin")
      )
        return response({ error: "Webhook not found" }, 404);
      const auth = await controller.authenticate(hookId, credential);
      if (!auth) return response({ error: "Webhook not found" }, 404);
      if (request.method !== "POST") return response({ error: "Use POST" }, 405, { allow: "POST" });
      const gzip = checkRequestHeaders(request);
      if (gzip instanceof Response) return gzip;
      try {
        const payload = await readPayloadBody(request, otlp ? 512 * 1024 : 128 * 1024, gzip);
        return await dispatchPayload(controller, hookId, credential, Boolean(otlp), payload, auth);
      } catch (cause) {
        return mapError(cause);
      }
    },
  };
}
