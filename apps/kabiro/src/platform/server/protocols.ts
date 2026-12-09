import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createApiProtocol } from "./api-protocol";
import type { KabiroApplication } from "./application";
import { json, kabiroRequestURL, protocolFailure } from "./http";
import { createInternalProtocol } from "./internal-protocol";
import { createRuntimeProtocol } from "./runtime-protocol";

export { createApiProtocol, createInternalProtocol, createRuntimeProtocol };

type HealthServices = Pick<KabiroApplication, "startupID" | "kabiroOrigin">;

export function createHealthProtocol(
  services: HealthServices,
  installationStateDirectory = process.env["KABIRO_STATE_DIRECTORY"] ?? "/var/lib/kabiro",
) {
  const { startupID, kabiroOrigin } = services;
  const readyFile =
    process.env["KABIRO_READY_FILE"] ||
    resolve(installationStateDirectory, "kubernetes-ready.json");
  let cachedStat: { mtimeMs: number; size: number; completed: boolean } | null = null;
  async function installationCompleted() {
    const info = await stat(readyFile).catch(() => null);
    if (!info) {
      cachedStat = null;
      return false;
    }
    if (cachedStat && cachedStat.mtimeMs === info.mtimeMs && cachedStat.size === info.size) {
      return cachedStat.completed;
    }
    const completed = await readFile(readyFile, "utf8")
      .then((text) => JSON.parse(text)?.startupID === startupID)
      .catch(() => false);
    cachedStat = { mtimeMs: info.mtimeMs, size: info.size, completed };
    return completed;
  }
  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, kabiroOrigin);
      if (url.pathname === "/health/ready") {
        if (request.method !== "GET" && request.method !== "HEAD")
          return new Response(null, { status: 405 });
        if (url.searchParams.get("installation") === "complete") {
          // Check the supervisor's exact startup marker in the existing server.
          // A port accepting HTTP is not proof that installation bootstrap has
          // finished. Avoid spawning a container exec for every readiness poll.
          if (!(await installationCompleted()))
            return json({ ready: false }, 503, { "cache-control": "no-store" });
        }
        return json({ ready: true }, 200, {
          "x-open-kabiro": "ready",
          "x-open-kabiro-startup": startupID,
          "cache-control": "no-store",
        });
      }
      return new Response("Not found", { status: 404 });
    } catch (cause) {
      return protocolFailure(request, cause);
    }
  };
}

type HookServices = Pick<KabiroApplication, "monitoringRoutes">;
type EditorServices = Pick<KabiroApplication, "developerIDEEdge">;

export type KabiroProtocolServices = Parameters<typeof createApiProtocol>[0] &
  Parameters<typeof createInternalProtocol>[0] &
  Parameters<typeof createRuntimeProtocol>[0] &
  Parameters<typeof createHealthProtocol>[0] &
  HookServices &
  EditorServices;

export function createKabiroProtocols(application: KabiroProtocolServices) {
  return {
    api: createApiProtocol(application),
    internal: createInternalProtocol(application),
    runtime: createRuntimeProtocol(application),
    health: createHealthProtocol(application),
    hooks: async (request: Request): Promise<Response> => {
      try {
        return (
          (await application.monitoringRoutes.intake(request)) ??
          new Response("Not found", { status: 404 })
        );
      } catch (cause) {
        return protocolFailure(request, cause);
      }
    },
    editor: async (request: Request): Promise<Response> => {
      try {
        return await application.developerIDEEdge.route(request);
      } catch (cause) {
        return protocolFailure(request, cause);
      }
    },
  };
}
export type KabiroProtocols = ReturnType<typeof createKabiroProtocols>;

// Keep Start's injected host context at the framework boundary. The RC route
// generics do not carry the optional fetch context through every parent route.
export function kabiroProtocolContext(context: unknown): KabiroProtocols {
  const protocols = (context as { protocols?: KabiroProtocols } | undefined)?.protocols;
  if (!protocols) throw new Response("Kabiro host unavailable", { status: 503 });
  return protocols;
}
