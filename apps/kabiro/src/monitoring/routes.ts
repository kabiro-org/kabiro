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

export function createMonitoringRoutes(controller: ReturnType<typeof createMonitoringController>) {
  return {
    async intake(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (!/^\/hooks\/(?:inputs|monitoring)\//.test(url.pathname)) return undefined;
      const route = url.pathname.match(
        /^\/hooks\/(?:inputs|monitoring)\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})(\/v1\/traces)?$/,
      );
      const bearerOtlpRoute = route
        ? null
        : url.pathname.match(/^\/hooks\/(?:inputs|monitoring)\/([0-9a-f-]{36})\/v1\/traces$/);
      const authHeader = request.headers.get("authorization") ?? "";
      const bearerMatch = /^Bearer\s+([A-Za-z0-9_-]{20,128})$/i.exec(authHeader.trim());

      const hookId = route?.[1] ?? bearerOtlpRoute?.[1];
      const presentedCredential = route?.[2] ?? bearerMatch?.[1];
      const authKind: "secret" | "deploy-bearer" = route ? "secret" : "deploy-bearer";
      const isOtlpTraces = Boolean(route?.[3] || bearerOtlpRoute);

      if (
        !hookId ||
        !presentedCredential ||
        !z.uuid().safeParse(hookId).success ||
        request.headers.has("origin") ||
        !(authKind === "secret"
          ? await controller.authenticate(hookId, presentedCredential)
          : await controller.authenticateDeployOtel?.(hookId, presentedCredential))
      )
        return response({ error: "Webhook not found" }, 404);
      if (request.method !== "POST") return response({ error: "Use POST" }, 405, { allow: "POST" });
      const contentType = request.headers.get("content-type")?.split(";")[0]?.trim();
      if (!contentType || !/^application\/(?:[a-z0-9.-]+\+)?json$/i.test(contentType))
        return response({ error: "Send application/json" }, 415);
      try {
        const raw = await boundedBody(request, isOtlpTraces ? 512 * 1024 : 128 * 1024);
        const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
        const digest = createHash("sha256").update(raw).digest("hex");

        if (isOtlpTraces) {
          let result: Awaited<ReturnType<typeof controller.receiveOtel>>;
          try {
            result = await controller.receiveOtel(
              hookId,
              presentedCredential,
              digest,
              payload,
              authKind,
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

        let signals: ReturnType<typeof monitoringSignals>;
        try {
          signals = monitoringSignals(payload);
        } catch (cause) {
          return response({ error: cause instanceof Error ? cause.message : "Invalid alert" }, 400);
        }
        const result = await controller.receive(hookId, presentedCredential, digest, signals);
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
      } catch (cause) {
        if (cause instanceof SyntaxError || cause instanceof TypeError)
          return response({ error: "Send a valid UTF-8 JSON object" }, 400);
        if (cause instanceof CommandError)
          return response({ error: cause.message }, cause.code === "not-found" ? 404 : 409);
        throw cause;
      }
    },
  };
}
