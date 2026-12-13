import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { changeAgentPromptInput, changeAgentStartInput } from "#domain/agent-execution";
import {
  confirmEpicProposalInput,
  conversationMessageInput,
  interviewAnswerCommandInput,
} from "#domain/conversation";
import {
  learningDecisionCommand,
  learningPolicyCommand,
  learningReviewNowCommand,
  learningRollbackCommand,
} from "#domain/learning";
import {
  modelConnectionWrite,
  modelDefaultsInput,
  modelRoleConnectionInput,
  personalModelInput,
  projectModelInput,
} from "#domain/models";
import type {
  ProjectAgentCreate,
  ProjectAgentEvalCreate,
  ProjectAgentKnowledgeUpload,
  ProjectAgentUpdate,
} from "#domain/project-agents";
import {
  libraryCoverInput,
  type SkillRole,
  skillChoiceInput,
  skillLibrarySaveInput,
  skillRoleInput,
} from "#domain/skills-and-mcp";
import {
  conversationObserveInput,
  conversationReadInput,
  conversationStopInput,
} from "../../agents/orchestrator/commands";
import { repositorySkillImportInput, skillImportInput } from "../../agents/skills/commands";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

const noArgs = (args: never[]) => args;
const uuid = (value: string) => z.uuid().parse(value);
const optUuid = (value: string | undefined) => z.uuid().optional().parse(value);

// --- Coding Agent ---

export const getAgentView = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, history?: boolean]) => args)
  .handler(async ({ data: [changeID, history = true] }) =>
    kabiroRead((context) =>
      context.agent.get(context.actorID, uuid(changeID), z.boolean().parse(history)),
    ),
  );

export const getAgentActivity = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroRead((context) =>
      context.agent.activity(
        context.actorID,
        uuid(changeID),
        context.signal,
        context.assertSession,
      ),
    ),
  );

export const startCoding = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof changeAgentStartInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.agent.start(context.actorID, uuid(changeID), changeAgentStartInput.parse(input)),
    ),
  );

export const stopCoding = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) => context.agent.stop(context.actorID, uuid(changeID))),
  );

export const sendCodingPrompt = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof changeAgentPromptInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.agent.prompt(context.actorID, uuid(changeID), changeAgentPromptInput.parse(input)),
    ),
  );

export const requestCodingChanges = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, input: z.input<typeof changeAgentPromptInput>]) => args)
  .handler(async ({ data: [changeID, input] }) =>
    kabiroWrite((context) =>
      context.agent.requestChanges(
        context.actorID,
        uuid(changeID),
        changeAgentPromptInput.parse(input),
      ),
    ),
  );

// --- Conversations ---

export const getConversation = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input?: z.input<typeof conversationReadInput>]) => args)
  .handler(async ({ data: [projectID, input = {}] }) =>
    kabiroRead((context) =>
      context.conversations.get(
        context.actorID,
        uuid(projectID),
        conversationReadInput.parse(input),
      ),
    ),
  );

export const sendConversationMessage = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input: z.input<typeof conversationMessageInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.message(
        context.actorID,
        uuid(projectID),
        conversationMessageInput.parse(input),
        context.signal,
      ),
    ),
  );

export const answerConversationQuestion = createServerFn({
  method: "POST",
  strict: { output: false },
})
  .validator(
    (args: [projectID: string, input: z.input<typeof interviewAnswerCommandInput>]) => args,
  )
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.answer(
        context.actorID,
        uuid(projectID),
        interviewAnswerCommandInput.parse(input),
      ),
    ),
  );

export const confirmEpicProposal = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, entryID: string, input: z.input<typeof confirmEpicProposalInput>]) =>
      args,
  )
  .handler(async ({ data: [projectID, entryID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.confirmEpic(
        context.actorID,
        uuid(projectID),
        uuid(entryID),
        confirmEpicProposalInput.parse(input),
      ),
    ),
  );

export const observeConversationTurn = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input: z.input<typeof conversationObserveInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroRead((context) =>
      context.conversations.observe(
        context.actorID,
        uuid(projectID),
        conversationObserveInput.parse(input),
        context.signal,
      ),
    ),
  );

export const stopConversationTurn = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input: z.input<typeof conversationStopInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.stop(
        context.actorID,
        uuid(projectID),
        conversationStopInput.parse(input),
      ),
    ),
  );

// --- Learning ---

export const getLearning = createServerFn({ method: "POST" })
  .validator((args: [projectId: string | null, personal?: boolean | undefined]) => args)
  .handler(async ({ data: [projectId, personal = false] }) =>
    kabiroRead((context) =>
      context.learning.get(
        context.actorID,
        z.uuid().nullable().parse(projectId),
        z.boolean().parse(personal),
      ),
    ),
  );

export const saveLearning = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningPolicyCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.set(context.actorID, learningPolicyCommand.parse(input)),
    ),
  );

export const decideLearning = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningDecisionCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.decide(context.actorID, learningDecisionCommand.parse(input)),
    ),
  );

export const rollbackLearning = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningRollbackCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.rollback(context.actorID, learningRollbackCommand.parse(input)),
    ),
  );

export const reviewLearningNow = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [input: z.input<typeof learningReviewNowCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.learning.reviewNow(context.actorID, learningReviewNowCommand.parse(input)),
    ),
  );

// --- Models ---

export const getModelSettings = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.models.get(context.actorID)));

export const saveModelSettings = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof modelDefaultsInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.models.set(context.actorID, modelDefaultsInput.parse(input))),
  );

export const getProjectModels = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.models.inherited(context.actorID, uuid(projectID))),
  );

export const saveProjectModels = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof projectModelInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.models.setProject(context.actorID, uuid(projectID), projectModelInput.parse(input)),
    ),
  );

export const savePersonalModels = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof personalModelInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.models.setPersonal(context.actorID, uuid(projectID), personalModelInput.parse(input)),
    ),
  );

export const getModelConnections = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () => kabiroRead((context) => context.models.catalogue(context.actorID)));

export const saveModelConnection = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof modelConnectionWrite>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.models.saveConnection(context.actorID, modelConnectionWrite.parse(input)),
    ),
  );

const adoptDeploymentInput = z
  .object({
    role: z.enum(["planning", "build"]),
    commandID: z.uuid(),
    version: z.number().int().nonnegative(),
  })
  .strict();

export const adoptDeploymentModelConnection = createServerFn({ method: "POST" })
  .validator(
    (
      args: [
        input: {
          role: "planning" | "build";
          commandID: string;
          version: number;
        },
      ],
    ) => args,
  )
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.models.adoptDeployment(context.actorID, adoptDeploymentInput.parse(input)),
    ),
  );

export const selectModelRole = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof modelRoleConnectionInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.models.selectRole(
        context.actorID,
        modelRoleConnectionInput.parse(input),
        context.signal,
      ),
    ),
  );

// --- Skills ---

export const getSkillLibrary = createServerFn({ method: "POST", strict: { input: false } })
  .validator((args: [projectID?: string | undefined]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.skills.library(context.actorID, optUuid(projectID))),
  );

export const getSkillInvocations = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, role: SkillRole, changeID?: string | undefined]) => args)
  .handler(async ({ data: [projectID, role, changeID] }) =>
    kabiroRead((context) =>
      context.skills.invocations(
        context.actorID,
        uuid(projectID),
        skillRoleInput.parse(role),
        optUuid(changeID),
      ),
    ),
  );

export const previewSkillImport = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof skillImportInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.skills.previewImport(context.actorID, skillImportInput.parse(input)),
    ),
  );

export const previewRepositorySkill = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof repositorySkillImportInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.skills.previewRepository(context.actorID, repositorySkillImportInput.parse(input)),
    ),
  );

export const saveSkill = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof skillLibrarySaveInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.skills.save(context.actorID, skillLibrarySaveInput.parse(input)),
    ),
  );

export const saveSkillCover = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof libraryCoverInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.skills.cover(context.actorID, libraryCoverInput.parse(input))),
  );

export const saveSkillChoice = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof skillChoiceInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.skills.choose(context.actorID, skillChoiceInput.parse(input))),
  );

export const checkSkillSourceUpdate = createServerFn({ method: "POST" })
  .validator((args: [id: string, projectID?: string | undefined]) => args)
  .handler(async ({ data: [id, projectID] }) =>
    kabiroRead((context) =>
      context.skills.sourceUpdate(context.actorID, uuid(id), optUuid(projectID)),
    ),
  );

// --- Project Agents Studio ---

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
        uuid(projectID),
        snapshotOptionsInput.parse(options),
      ),
    ),
  );

export const createProjectAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: ProjectAgentCreate]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.createAgent(context.actorID, uuid(projectID), input),
    ),
  );

export const updateProjectAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, input: ProjectAgentUpdate]) => args)
  .handler(async ({ data: [projectID, agentID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.updateAgent(context.actorID, uuid(projectID), uuid(agentID), input),
    ),
  );

export const deleteProjectAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string]) => args)
  .handler(async ({ data: [projectID, agentID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.deleteAgent(context.actorID, uuid(projectID), uuid(agentID)),
    ),
  );

export const uploadProjectAgentKnowledge = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, agentID: string, input: ProjectAgentKnowledgeUpload]) => args,
  )
  .handler(async ({ data: [projectID, agentID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.uploadKnowledge(context.actorID, uuid(projectID), uuid(agentID), input),
    ),
  );

export const deleteProjectAgentKnowledge = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, docID: string]) => args)
  .handler(async ({ data: [projectID, agentID, docID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.deleteKnowledge(
        context.actorID,
        uuid(projectID),
        uuid(agentID),
        z.string().min(1).max(80).parse(docID),
      ),
    ),
  );

export const createProjectAgentEval = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, input: ProjectAgentEvalCreate]) => args)
  .handler(async ({ data: [projectID, agentID, input] }) =>
    kabiroWrite((context) =>
      context.projectAgents.createEval(context.actorID, uuid(projectID), uuid(agentID), input),
    ),
  );

export const deleteProjectAgentEval = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, evalID: string]) => args)
  .handler(async ({ data: [projectID, evalID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.deleteEval(context.actorID, uuid(projectID), uuid(evalID)),
    ),
  );

export const runProjectAgentEvals = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, evalID?: string]) => args)
  .handler(async ({ data: [projectID, agentID, evalID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.runEvals(
        context.actorID,
        uuid(projectID),
        uuid(agentID),
        evalID ? uuid(evalID) : undefined,
      ),
    ),
  );

export const importProjectRepoAgent = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, repoAgentId: string]) => args)
  .handler(async ({ data: [projectID, repoAgentId] }) =>
    kabiroWrite((context) =>
      context.projectAgents.importRepoAgent(
        context.actorID,
        uuid(projectID),
        z.string().min(1).max(160).parse(repoAgentId),
      ),
    ),
  );

export const syncProjectAgentFromRepo = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string]) => args)
  .handler(async ({ data: [projectID, agentID] }) =>
    kabiroWrite((context) =>
      context.projectAgents.syncFromRepo(context.actorID, uuid(projectID), uuid(agentID)),
    ),
  );

export const publishProjectAgentToRepo = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, targetMastraRoot?: string]) => args)
  .handler(async ({ data: [projectID, agentID, targetMastraRoot] }) =>
    kabiroWrite((context) =>
      context.projectAgents.publishToRepo(
        context.actorID,
        uuid(projectID),
        uuid(agentID),
        targetMastraRoot ? z.string().trim().min(1).max(200).parse(targetMastraRoot) : undefined,
      ),
    ),
  );

export const compareProjectAgentPrompt = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, agentID: string, message: string]) => args)
  .handler(async ({ data: [projectID, agentID, message] }) =>
    kabiroWrite((context) =>
      context.projectAgents.comparePrompt(
        context.actorID,
        uuid(projectID),
        uuid(agentID),
        z.string().trim().min(1).max(8_000).parse(message),
      ),
    ),
  );

registerSharedReads(
  getAgentView,
  getConversation,
  getLearning,
  getModelSettings,
  getProjectModels,
  getModelConnections,
  getSkillLibrary,
  getSkillInvocations,
  getProjectAgentsStudio,
);
