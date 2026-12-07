import { getRequestEvent } from "@solidjs/web";
import type { createAccessService } from "../access/service";
import type { createUserSSHKeys } from "../access/ssh-keys";
import type { createWriterService } from "../writer/writer-service";
import type { createAgentService } from "../agent/service";
import type { createAttachmentStore } from "../attachments/store";
import type { Bootstrap } from "../bootstrap/contracts";
import type { createBootstrapService } from "../bootstrap/service";
import type { createTicketService } from "../change/service";
import type { createDeliveryService } from "../delivery/service";
import type { createDeployTargetsController } from "../deploy-targets/controller";
import type { createEnvironmentController } from "../environments/controller";
import type { createInboxService } from "../inbox/service";
import type { createKnowledgeService } from "../knowledge/service";
import type { createLearningService } from "../learning/service";
import type { createMCPService } from "../mcp/service";
import type { createModelService } from "../models/service";
import type { createInputService } from "../monitoring/service";
import type { createDesktopStateController } from "../preferences/desktop-state";
import type { createConversationService } from "../project-agent/service";
import type { createProjectAgentsController } from "../project-agents/controller";
import type { createProjectService } from "../projects/service";
import type { createReleaseController } from "../releases/controller";
import type { createRepositoryMirrorController } from "../repository-mirrors/controller";
import type { createReviewService } from "../review/service";
import type { createRuntimeService } from "../runtime/service";
import type { createSetupService } from "../setup/service";
import type { createSkillService } from "../skills/service";
import type { createSystemTopologyController } from "../system-topology/controller";
import type { createUsageService } from "../usage/service";
import type { createWorkspaceService } from "../workspace/service";
import type { createWorkspaceSSHGateway } from "../workspace/ssh-gateway";
import type { ServerResult } from "./result";

export type KabiroServices = {
  repositoryMirrors: ReturnType<typeof createRepositoryMirrorController>;
  learning: ReturnType<typeof createLearningService>;
  inbox: ReturnType<typeof createInboxService>;
  releases: ReturnType<typeof createReleaseController>;
  usage: ReturnType<typeof createUsageService>;
  models: ReturnType<typeof createModelService>;
  environments: Pick<ReturnType<typeof createEnvironmentController>, "get" | "discard" | "save">;
  access: ReturnType<typeof createAccessService>;
  bootstrap: ReturnType<typeof createBootstrapService>;
  desktopState: ReturnType<typeof createDesktopStateController>;
  setup: ReturnType<typeof createSetupService>;
  skills: ReturnType<typeof createSkillService>;
  mcp: ReturnType<typeof createMCPService>;
  inputs: ReturnType<typeof createInputService>;
  writer: ReturnType<typeof createWriterService>;
  review: ReturnType<typeof createReviewService>;
  attachments: Pick<
    ReturnType<typeof createAttachmentStore>,
    "usage" | "metadata" | "begin" | "retainDraft"
  >;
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
  deployTargets: ReturnType<typeof createDeployTargetsController>;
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
