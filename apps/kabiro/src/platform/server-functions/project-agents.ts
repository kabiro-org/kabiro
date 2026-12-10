import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type {
  ProjectAgentCreate,
  ProjectAgentEvalCreate,
  ProjectAgentKnowledgeUpload,
  ProjectAgentUpdate,
  ProjectAgentWorkflowRunInput,
} from "#domain/project-agents";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

type ProjectAgentsStudioSnapshotOptions = {
  includeRepo?: boolean | undefined;
  includeRuns?: boolean | undefined;
};

const snapshotOptionsInput = z
  .object({
    includeRepo: z.boolean().optional(),
    includeRuns: z.boolean().optional(),
  })
  .optional();

export const getProjectAgentsStudio = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, options?: ProjectAgentsStudioSnapshotOptions]) => args)
  .handler(async ({ data: [projectID, options] }) =>
    kabiroRead((context) =>
      context.projectAgents.snapshot(
        context.actorID,
        z.uuid().parse(projectID),
        snapshotOptionsInput.parse(options),
      ),
    ),
  );

export const createProjectAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: ProjectAgentCreate]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.createAgent(context.actorID, z.uuid().parse(projectID), input),
    ),
  );

export const updateProjectAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, input: ProjectAgentUpdate]) => args)
  .handler(async ({ data: [projectID, agentID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.updateAgent(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
        input,
      ),
    ),
  );

export const deleteProjectAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string]) => args)
  .handler(async ({ data: [projectID, agentID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.deleteAgent(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
      ),
    ),
  );

export const uploadProjectAgentKnowledge = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, agentID: string, input: ProjectAgentKnowledgeUpload]) => args,
  )
  .handler(async ({ data: [projectID, agentID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.uploadKnowledge(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
        input,
      ),
    ),
  );

export const deleteProjectAgentKnowledge = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, docID: string]) => args)
  .handler(async ({ data: [projectID, agentID, docID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.deleteKnowledge(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
        z.string().min(1).max(80).parse(docID),
      ),
    ),
  );

export const createProjectAgentEval = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, input: ProjectAgentEvalCreate]) => args)
  .handler(async ({ data: [projectID, agentID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.createEval(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
        input,
      ),
    ),
  );

export const deleteProjectAgentEval = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, evalID: string]) => args)
  .handler(async ({ data: [projectID, evalID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.deleteEval(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(evalID),
      ),
    ),
  );

export const runProjectAgentEvals = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, evalID?: string]) => args)
  .handler(async ({ data: [projectID, agentID, evalID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.runEvals(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
        evalID ? z.uuid().parse(evalID) : undefined,
      ),
    ),
  );

export const importProjectRepoAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, repoAgentId: string]) => args)
  .handler(async ({ data: [projectID, repoAgentId] }) =>
    kabiroWrite((context) =>
      context.projectAgents.importRepoAgent(
        context.actorID,
        z.uuid().parse(projectID),
        z.string().min(1).max(160).parse(repoAgentId),
      ),
    ),
  );

export const generateProjectAgentEvals = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string]) => args)
  .handler(async ({ data: [projectID, agentID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.generateEvals(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
      ),
    ),
  );

export const syncProjectAgentFromRepo = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string]) => args)
  .handler(async ({ data: [projectID, agentID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.syncFromRepo(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
      ),
    ),
  );

export const publishProjectAgentToRepo = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, targetMastraRoot?: string]) => args)
  .handler(async ({ data: [projectID, agentID, targetMastraRoot] }) =>
    kabiroWrite((context) =>
      context.projectAgents.publishToRepo(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
        targetMastraRoot ? z.string().trim().min(1).max(200).parse(targetMastraRoot) : undefined,
      ),
    ),
  );

export const runProjectAgentWorkflow = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: ProjectAgentWorkflowRunInput]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.runWorkflow(context.actorID, z.uuid().parse(projectID), input),
    ),
  );

export const compareProjectAgentPrompt = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, message: string]) => args)
  .handler(async ({ data: [projectID, agentID, message] }) =>
    kabiroWrite((context) =>
      context.projectAgents.comparePrompt(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(agentID),
        z.string().trim().min(1).max(8_000).parse(message),
      ),
    ),
  );

export const getProjectAgentEvalSummary = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.projectAgents.evalSummary(context.actorID, z.uuid().parse(projectID)),
    ),
  );

registerSharedReads(getProjectAgentsStudio, getProjectAgentEvalSummary);
