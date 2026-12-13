import { getRequestEvent } from "@solidjs/web";
import { z } from "zod";
import type { createAgentService } from "../../agents/agent/service";
import type { createLearningService } from "../../agents/learning/service";
import type { createModelService } from "../../agents/models/api";
import type { createConversationService } from "../../agents/orchestrator/service";
import type { createSkillService } from "../../agents/skills/api";
import type { createProjectAgentsController } from "../../agents/studio/controller";
import type { Bootstrap } from "../../app/bootstrap/contracts";
import type { createBootstrapService } from "../../app/bootstrap/service";
import type { createTicketService } from "../../coding/change/service";
import type { createDeliveryService } from "../../coding/delivery/controller";
import type { createEnvironmentController } from "../../coding/environments/controller";
import type { createReleaseController } from "../../coding/releases/controller";
import type { createReviewService } from "../../coding/review/controller";
import type { createRuntimeService } from "../../coding/runtime/api";
import type { createSystemTopologyController } from "../../coding/system-topology/controller";
import type { createWorkspaceService } from "../../coding/workspace/api";
import type { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import type { createMCPService } from "../../integrations/mcp/connections";
import type { createMonitoringService } from "../../integrations/monitoring/controller";
import type { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import type { createAttachmentStore } from "../../planning/attachments/store";
import type { createPlanningService } from "../../planning/board/service";
import type { createInboxService } from "../../planning/inbox/service";
import type { createKnowledgeService } from "../../planning/knowledge/controller";
import type { createProjectService } from "../../planning/projects/service";
import type { createAccessService } from "../access/service";
import type { createUserSSHKeys } from "../access/ssh-keys";
import type { createSetupService } from "../setup/service";
import type { createUsageService } from "../usage/service";
import type { ServerResult } from "./result";

export type KabiroServices = {
  repositoryMirrors: ReturnType<typeof createRepositoryMirrorController>;
  learning: ReturnType<typeof createLearningService>;
  inbox: ReturnType<typeof createInboxService>;
  planning: ReturnType<typeof createPlanningService>;
  releases: ReturnType<typeof createReleaseController>;
  usage: ReturnType<typeof createUsageService>;
  models: ReturnType<typeof createModelService>;
  environments: Pick<ReturnType<typeof createEnvironmentController>, "get" | "save">;
  access: ReturnType<typeof createAccessService>;
  bootstrap: ReturnType<typeof createBootstrapService>;
  setup: ReturnType<typeof createSetupService>;
  skills: ReturnType<typeof createSkillService>;
  mcp: ReturnType<typeof createMCPService>;
  monitoring: ReturnType<typeof createMonitoringService>;
  review: ReturnType<typeof createReviewService>;
  attachments: Pick<ReturnType<typeof createAttachmentStore>, "metadata" | "begin">;
  workspaces: ReturnType<typeof createWorkspaceService>;
  knowledge: ReturnType<typeof createKnowledgeService>;
  tickets: ReturnType<typeof createTicketService>;
  projects: ReturnType<typeof createProjectService>;
  delivery: ReturnType<typeof createDeliveryService>;
  runtime: ReturnType<typeof createRuntimeService>;
  agent: ReturnType<typeof createAgentService>;
  conversations: ReturnType<typeof createConversationService>;
  projectAgents: ReturnType<typeof createProjectAgentsController>;
  systemTopology: ReturnType<typeof createSystemTopologyController>;
  sshKeys?: ReturnType<typeof createUserSSHKeys>;
  sshGateway?: ReturnType<typeof createWorkspaceSSHGateway>;
};

export type KabiroFunctionContext = KabiroServices & {
  actorID: string;
  sessionID: string;
  signal: AbortSignal;
  assertSession(): Promise<void>;
  readBootstrap(): Promise<Bootstrap>;
  isFresh(): Promise<boolean>;
  beforeWrite(fresh: boolean): Promise<void>;
  run<T>(execute: () => Promise<T>): Promise<ServerResult<T>>;
};

export const noArgs = (args: never[]) => args;
export const idArg = (args: [id: string]) => args;
export const twoIdArgs = (args: [first: string, second: string]) => args;
export const uuid = (value: string) => z.uuid().parse(value);
export const optUuid = (value: string | undefined) => z.uuid().optional().parse(value);

function kabiroFunctionContext(): KabiroFunctionContext {
  const context = getRequestEvent()?.locals["kabiro"] as KabiroFunctionContext | undefined;
  if (!context) throw new Error("Missing authenticated Kabiro request context");
  return context;
}

export async function kabiroRead<T>(
  execute: (context: KabiroFunctionContext) => Promise<T>,
): Promise<ServerResult<T>> {
  // The host owns error classification too. A compiled bundle must not create
  // another copy of an application's error classes and lose their identity.
  const context = kabiroFunctionContext();
  return context.run(() => execute(context));
}

export async function kabiroWrite<T>(
  execute: (context: KabiroFunctionContext) => Promise<T>,
): Promise<ServerResult<T>> {
  const context = kabiroFunctionContext();
  return context.run(async () => {
    await context.beforeWrite(false);
    return execute(context);
  });
}

export async function kabiroFreshWrite<T>(
  execute: (context: KabiroFunctionContext) => Promise<T>,
): Promise<ServerResult<T>> {
  const context = kabiroFunctionContext();
  return context.run(async () => {
    await context.beforeWrite(true);
    return execute(context);
  });
}
