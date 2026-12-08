import type { KabiroApplication } from "./application";
import { createApiProtocol } from "./protocols/api";
import { protocolFailure } from "./protocols/failure";
import { createHealthProtocol } from "./protocols/health";
import { createInternalProtocol } from "./protocols/internal";
import { createRuntimeProtocol } from "./protocols/runtime";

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
