import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { AuthenticatedHookPreview, createMonitoringController } from "./controller";
import { decodeOtlpTracesProtobuf } from "./otlp-protobuf";
import { monitoringSignals } from "./payload";

type MonitoringController = ReturnType<typeof createMonitoringController>;

function response(value: unknown, status: number, headers?: HeadersInit) {
  const result = json(value, status);
  result.headers.set("cache-control", "no-store");
  result.headers.set("referrer-policy", "no-referrer");
  new Headers(headers).forEach((v, k) => {
    result.headers.set(k, v);
  });
  return result;
}

const rateLimited = () =>
  response({ error: "Webhook rate limit reached" }, 429, { "retry-after": "60" });

async function dispatchPayload(
  controller: MonitoringController,
  hookId: string,
  credential: string,
  isOtlp: boolean,
  digest: string,
  payload: unknown,
  auth: AuthenticatedHookPreview,
): Promise<Response> {
  if (isOtlp) {
    try {
      const res = await controller.receiveOtel(hookId, credential, digest, payload, auth);
      return res.limited
        ? rateLimited()
        : response(
            {
              partialSuccess: {},
              tracesAccepted: res.tracesAccepted,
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
  const res = await controller.receive(hookId, credential, digest, signals, auth);
  return res.limited
    ? rateLimited()
    : response({ accepted: res.accepted, duplicates: res.duplicates, ignored: res.ignored }, 202);
}

async function readPayloadBody(
  request: Request,
  maxBytes: number,
  protobuf: boolean,
  gzip: boolean,
) {
  const body = await readBoundedRequestBody(request, { maxBytes, timeoutMs: 10_000 });
  if (!body.ok) {
    if (body.reason === "too-large") {
      throw new CommandError("conflict", "Webhook body is too large");
    }
    if (body.reason === "timeout") {
      throw new CommandError("conflict", "Webhook body timed out");
    }
    throw new SyntaxError(protobuf ? "Protobuf body required" : "JSON body required");
  }
  let raw = Buffer.from(body.bytes);
  if (gzip) {
    try {
      raw = gunzipSync(raw, { maxOutputLength: maxBytes });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
        throw new CommandError("conflict", "Webhook body is too large");
      }
      throw new SyntaxError("Invalid gzip body");
    }
  }
  return {
    payload: protobuf
      ? decodeOtlpTracesProtobuf(raw)
      : (JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown),
    digest: createHash("sha256").update(raw).digest("hex"),
  };
}

function mapIntakeError(cause: unknown): Response {
  if (cause instanceof SyntaxError || cause instanceof TypeError) {
    return response({ error: "Send a valid OTLP JSON or Protobuf payload" }, 400);
  }
  if (cause instanceof CommandError) {
    return response({ error: cause.message }, cause.code === "not-found" ? 404 : 409);
  }
  throw cause;
}

function parseIntakeHeaders(
  request: Request,
  isOtlp: boolean,
): { ok: true; isProtobuf: boolean; gzip: boolean } | { ok: false; response: Response } {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  const isJson = /^application\/(?:[a-z0-9.-]+\+)?json$/i.test(contentType);
  const isProtobuf = isOtlp && /^application\/x-protobuf$/i.test(contentType);
  if (!isJson && !isProtobuf) {
    return {
      ok: false,
      response: response(
        {
          error: isOtlp
            ? "Send application/json or application/x-protobuf"
            : "Send application/json",
        },
        415,
      ),
    };
  }
  const contentEncoding = request.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  if (contentEncoding && contentEncoding !== "identity" && contentEncoding !== "gzip") {
    return {
      ok: false,
      response: response({ error: "Unsupported content-encoding; use identity or gzip" }, 415),
    };
  }
  return { ok: true, isProtobuf, gzip: contentEncoding === "gzip" };
}

export function createMonitoringRoutes(controller: MonitoringController) {
  return {
    async intake(request: Request): Promise<Response | undefined> {
      const { pathname } = new URL(request.url);
      if (!/^\/hooks\/(?:inputs|monitoring)\//.test(pathname)) return undefined;
      const route = pathname.match(
        /^\/hooks\/(?:inputs|monitoring)\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})(\/v1\/traces)?$/,
      );
      const [, hookId, credential, otlp] = route ?? [];
      if (
        !hookId ||
        !credential ||
        !z.uuid().safeParse(hookId).success ||
        request.headers.has("origin")
      ) {
        return response({ error: "Webhook not found" }, 404);
      }
      const auth = await controller.authenticate(hookId, credential);
      if (!auth) return response({ error: "Webhook not found" }, 404);
      if (request.method !== "POST") return response({ error: "Use POST" }, 405, { allow: "POST" });
      const headers = parseIntakeHeaders(request, Boolean(otlp));
      if (!headers.ok) return headers.response;
      try {
        const { payload, digest } = await readPayloadBody(
          request,
          otlp ? 512 * 1024 : 128 * 1024,
          headers.isProtobuf,
          headers.gzip,
        );
        return await dispatchPayload(
          controller,
          hookId,
          credential,
          Boolean(otlp),
          digest,
          payload,
          auth,
        );
      } catch (cause) {
        return mapIntakeError(cause);
      }
    },
  };
}
