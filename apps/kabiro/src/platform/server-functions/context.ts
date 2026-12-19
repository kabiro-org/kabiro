import { createMiddleware } from "@tanstack/solid-start";
import { z } from "zod";
import type { createAgentService } from "../../agents/agent/service";
import type { createLearningService } from "../../agents/learning/service";
import type { createModelService } from "../../agents/models/api";
import type { createConversationService } from "../../agents/orchestrator/service";
import type { createSkillController } from "../../agents/skills/api";
import type { Bootstrap, BootstrapRouteContext } from "../../app/bootstrap/contracts";
import type { createBootstrapService } from "../../app/bootstrap/service";
import type { createTicketService } from "../../coding/change/service";
import type { createDeliveryController } from "../../coding/delivery/controller";
import type { createEnvironmentController } from "../../coding/environments/controller";
import type { createReleaseController } from "../../coding/releases/controller";
import type { createVisualReviewController } from "../../coding/review/controller";
import type { createRuntimeService } from "../../coding/runtime/api";
import type { createSystemTopologyController } from "../../coding/system-topology/controller";
import type { createPersonalCoding } from "../../coding/workspace/personal-coding";
import type { createWorkspaceSourceController } from "../../coding/workspace/source-controller";
import type { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import type { createMCPConnections } from "../../integrations/mcp/connections";
import type { createMonitoringController } from "../../integrations/monitoring/controller";
import type { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import type { createAttachmentStore } from "../../planning/attachments/store";
import type { createPlanningService } from "../../planning/board/service";
import type { createInboxService } from "../../planning/inbox/service";
import type { createKnowledgeController } from "../../planning/knowledge/controller";
import type { createAccessService } from "../access/service";
import type { createUserSSHKeys } from "../access/ssh-keys";
import type { createProjectSetupController } from "../setup/controller";
import type { createSetupInspection } from "../setup/inspection";
import type { createSetupReadiness } from "../setup/readiness";
import type { createUsagePolicy } from "../usage/policy";

export type KabiroServices = {
  repositoryMirrors: ReturnType<typeof createRepositoryMirrorController>;
  learning: ReturnType<typeof createLearningService>;
  inbox: ReturnType<typeof createInboxService>;
  planning: ReturnType<typeof createPlanningService>;
  releases: ReturnType<typeof createReleaseController>;
  usage: ReturnType<typeof createUsagePolicy>;
  models: ReturnType<typeof createModelService>;
  environments: Pick<ReturnType<typeof createEnvironmentController>, "get" | "save">;
  access: ReturnType<typeof createAccessService>;
  bootstrap: ReturnType<typeof createBootstrapService>;
  setup: {
    controller: ReturnType<typeof createProjectSetupController>;
    inspection: ReturnType<typeof createSetupInspection>;
    readiness: Pick<ReturnType<typeof createSetupReadiness>, "status" | "retryTask">;
  };
  skills: ReturnType<typeof createSkillController>;
  mcp: Pick<ReturnType<typeof createMCPConnections>, "library" | "connect">;
  monitoring: Pick<ReturnType<typeof createMonitoringController>, "view" | "save" | "change">;
  review: Pick<ReturnType<typeof createVisualReviewController>, "get" | "create" | "update"> & {
    send(
      userID: string,
      changeID: string,
      input: Parameters<ReturnType<typeof createVisualReviewController>["dispatch"]>[2],
    ): ReturnType<ReturnType<typeof createVisualReviewController>["dispatch"]>;
  };
  attachments: Pick<ReturnType<typeof createAttachmentStore>, "metadata" | "begin">;
  workspaces: {
    sources: Pick<
      ReturnType<typeof createWorkspaceSourceController>,
      "get" | "ensure" | "ensurePersonal" | "ensureChange"
    >;
    personalCoding?: ReturnType<typeof createPersonalCoding>;
  };
  knowledge: ReturnType<typeof createKnowledgeController>;
  tickets: ReturnType<typeof createTicketService>;
  delivery: ReturnType<typeof createDeliveryController>;
  runtime: ReturnType<typeof createRuntimeService>;
  agent: ReturnType<typeof createAgentService>;
  conversations: ReturnType<typeof createConversationService>;
  systemTopology: ReturnType<typeof createSystemTopologyController>;
  sshKeys?: ReturnType<typeof createUserSSHKeys>;
  sshGateway?: ReturnType<typeof createWorkspaceSSHGateway>;
};

export type KabiroFunctionContext = KabiroServices & {
  actorID: string;
  sessionID: string;
  systemManager?: boolean;
  signal: AbortSignal;
  requireAuth(): void;
  assertSession(): Promise<void>;
  readBootstrap(route?: BootstrapRouteContext): Promise<Bootstrap>;
  beforeWrite(): Promise<void>;
  toSafeError(cause: unknown): Error & { status: number };
};

const emptyInput = z.undefined().optional();
const uuidSchema = z.uuid();
const twoIdsSchema = z.strictObject({ projectId: z.uuid(), id: z.uuid() });

export const schemaInput =
  <T extends z.ZodType>(schema: T) =>
  (input: z.input<T>): z.output<T> =>
    schema.parse(input);

export const noInput = (input: undefined): undefined => emptyInput.parse(input);
export const idInput = (input: string): string => uuidSchema.parse(input);
export const twoIdsInput = schemaInput(twoIdsSchema);
export const idAndInput = <T extends z.ZodType>(schema: T) =>
  schemaInput(z.strictObject({ id: z.uuid(), input: schema }));
export const twoIdsAndInput = <T extends z.ZodType>(schema: T) =>
  schemaInput(z.strictObject({ projectId: z.uuid(), id: z.uuid(), input: schema }));

export const withActor =
  <TData, TResult>(run: (kabiro: KabiroFunctionContext, actor: string, data: TData) => TResult) =>
  ({ data, context: { kabiro } }: { data: TData; context: { kabiro: KabiroFunctionContext } }) =>
    run(kabiro, kabiro.actorID, data);

function requireKabiroContext(context: unknown): KabiroFunctionContext {
  const kabiro = (context as { kabiro?: KabiroFunctionContext } | undefined)?.kabiro;
  if (!kabiro) throw new Error("Missing authenticated Kabiro request context");
  return kabiro;
}

export const authMiddleware = createMiddleware({ type: "function" }).server(
  async ({ context, next }) => {
    const kabiro = requireKabiroContext(context);
    kabiro.requireAuth();
    return next({ context: { kabiro } });
  },
);

export const writeMiddleware = createMiddleware({ type: "function" })
  .middleware([authMiddleware])
  .server(async ({ context, next }) => {
    const kabiro = requireKabiroContext(context);
    await kabiro.beforeWrite();
    return next({ context: { kabiro } });
  });
