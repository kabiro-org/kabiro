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
import {
  projectAgentCreateInput,
  projectAgentEvalCreateInput,
  projectAgentKnowledgeUploadInput,
  projectAgentUpdateInput,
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
import {
  freshWriteMiddleware,
  idArg,
  noArgs,
  twoIdArgs,
  writeMiddleware,
  zodArgs,
} from "./context";
import { registerSharedReads } from "./shared-reads";

// --- Coding Agent ---

const agentViewArgs = z.tuple([z.uuid(), z.boolean().default(true)]);

export const getAgentView = createServerFn({ method: "POST" })
  .validator((args: [changeID: string, history?: boolean]) => agentViewArgs.parse(args))
  .handler(({ data: [changeID, history], context: { kabiro } }) =>
    kabiro.agent.get(kabiro.actorID, changeID, history),
  );

export const getAgentActivity = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.agent.activity(kabiro.actorID, changeID, kabiro.signal, kabiro.assertSession),
  );

export const startCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), changeAgentStartInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.agent.start(kabiro.actorID, changeID, input),
  );

export const stopCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [changeID], context: { kabiro } }) =>
    kabiro.agent.stop(kabiro.actorID, changeID),
  );

export const sendCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), changeAgentPromptInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.agent.prompt(kabiro.actorID, changeID, input),
  );

export const requestCodingChanges = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), changeAgentPromptInput))
  .handler(({ data: [changeID, input], context: { kabiro } }) =>
    kabiro.agent.requestChanges(kabiro.actorID, changeID, input),
  );

// --- Conversations ---

const conversationReadArgs = z.tuple([z.uuid(), conversationReadInput.default({})]);

export const getConversation = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input?: z.input<typeof conversationReadInput>]) =>
    conversationReadArgs.parse(args),
  )
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.conversations.get(kabiro.actorID, projectID, input),
  );

export const sendConversationMessage = createServerFn({
  method: "POST",
  strict: { output: false },
})
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), conversationMessageInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.conversations.message(kabiro.actorID, projectID, input, kabiro.signal),
  );

export const answerConversationQuestion = createServerFn({
  method: "POST",
  strict: { output: false },
})
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), interviewAnswerCommandInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.conversations.answer(kabiro.actorID, projectID, input),
  );

export const confirmEpicProposal = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), confirmEpicProposalInput))
  .handler(({ data: [projectID, entryID, input], context: { kabiro } }) =>
    kabiro.conversations.confirmEpic(kabiro.actorID, projectID, entryID, input),
  );

export const observeConversationTurn = createServerFn({
  method: "POST",
  strict: { output: false },
})
  .validator(zodArgs(z.uuid(), conversationObserveInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.conversations.observe(kabiro.actorID, projectID, input, kabiro.signal),
  );

export const stopConversationTurn = createServerFn({ method: "POST", strict: { output: false } })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), conversationStopInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.conversations.stop(kabiro.actorID, projectID, input),
  );

// --- Learning ---

const learningArgs = z.tuple([z.uuid().nullable(), z.boolean().default(false)]);

export const getLearning = createServerFn({ method: "POST" })
  .validator((args: [projectId: string | null, personal?: boolean | undefined]) =>
    learningArgs.parse(args),
  )
  .handler(({ data: [projectId, personal], context: { kabiro } }) =>
    kabiro.learning.get(kabiro.actorID, projectId, personal),
  );

export const saveLearning = createServerFn({ method: "POST", strict: { output: false } })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(learningPolicyCommand))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.learning.set(kabiro.actorID, input));

export const decideLearning = createServerFn({ method: "POST", strict: { output: false } })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(learningDecisionCommand))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.learning.decide(kabiro.actorID, input),
  );

export const rollbackLearning = createServerFn({ method: "POST", strict: { output: false } })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(learningRollbackCommand))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.learning.rollback(kabiro.actorID, input),
  );

export const reviewLearningNow = createServerFn({ method: "POST", strict: { output: false } })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(learningReviewNowCommand))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.learning.reviewNow(kabiro.actorID, input),
  );

// --- Models ---

export const getModelSettings = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.models.get(kabiro.actorID));

export const saveModelSettings = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(modelDefaultsInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.models.set(kabiro.actorID, input));

export const getProjectModels = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.models.inherited(kabiro.actorID, projectID),
  );

export const saveProjectModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), projectModelInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.models.setProject(kabiro.actorID, projectID, input),
  );

export const savePersonalModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), personalModelInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.models.setPersonal(kabiro.actorID, projectID, input),
  );

export const getModelConnections = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.models.catalogue(kabiro.actorID));

export const saveModelConnection = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(modelConnectionWrite))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.models.saveConnection(kabiro.actorID, input),
  );

const adoptDeploymentInput = z
  .object({
    role: z.enum(["planning", "build"]),
    commandID: z.uuid(),
    version: z.number().int().nonnegative(),
  })
  .strict();

export const adoptDeploymentModelConnection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(adoptDeploymentInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.models.adoptDeployment(kabiro.actorID, input),
  );

export const selectModelRole = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(modelRoleConnectionInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.models.selectRole(kabiro.actorID, input, kabiro.signal),
  );

// --- Skills ---

const skillLibraryArgs = z.tuple([z.uuid().optional()]);

export const getSkillLibrary = createServerFn({ method: "POST", strict: { input: false } })
  .validator((args: [projectID?: string | undefined]) => skillLibraryArgs.parse(args))
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.skills.library(kabiro.actorID, projectID),
  );

const skillInvocationsArgs = z.tuple([z.uuid(), skillRoleInput, z.uuid().optional()]);

export const getSkillInvocations = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, role: SkillRole, changeID?: string | undefined]) =>
    skillInvocationsArgs.parse(args),
  )
  .handler(({ data: [projectID, role, changeID], context: { kabiro } }) =>
    kabiro.skills.invocations(kabiro.actorID, projectID, role, changeID),
  );

export const previewSkillImport = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(skillImportInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.skills.previewImport(kabiro.actorID, input),
  );

export const previewRepositorySkill = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(repositorySkillImportInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.skills.previewRepository(kabiro.actorID, input),
  );

export const saveSkill = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(skillLibrarySaveInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.skills.save(kabiro.actorID, input));

export const saveSkillCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(libraryCoverInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.skills.cover(kabiro.actorID, input));

export const saveSkillChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(skillChoiceInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.skills.choose(kabiro.actorID, input));

const skillSourceUpdateArgs = z.tuple([z.uuid(), z.uuid().optional()]);

export const checkSkillSourceUpdate = createServerFn({ method: "POST" })
  .validator((args: [id: string, projectID?: string | undefined]) =>
    skillSourceUpdateArgs.parse(args),
  )
  .handler(({ data: [id, projectID], context: { kabiro } }) =>
    kabiro.skills.sourceUpdate(kabiro.actorID, id, projectID),
  );

// --- Project Agents Studio ---

const projectAgentsStudioSnapshotOptions = z
  .object({
    includeRepo: z.boolean().optional(),
    includeRuns: z.boolean().optional(),
  })
  .strict();

const projectAgentsStudioArgs = z.tuple([z.uuid(), projectAgentsStudioSnapshotOptions.optional()]);

export const getProjectAgentsStudio = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, options?: z.input<typeof projectAgentsStudioSnapshotOptions>]) =>
      projectAgentsStudioArgs.parse(args),
  )
  .handler(({ data: [projectID, options], context: { kabiro } }) =>
    kabiro.projectAgents.snapshot(kabiro.actorID, projectID, options),
  );

export const createProjectAgent = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), projectAgentCreateInput))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.projectAgents.createAgent(kabiro.actorID, projectID, input),
  );

export const updateProjectAgent = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), projectAgentUpdateInput))
  .handler(({ data: [projectID, agentID, input], context: { kabiro } }) =>
    kabiro.projectAgents.updateAgent(kabiro.actorID, projectID, agentID, input),
  );

export const deleteProjectAgent = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, agentID], context: { kabiro } }) =>
    kabiro.projectAgents.deleteAgent(kabiro.actorID, projectID, agentID),
  );

export const uploadProjectAgentKnowledge = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), projectAgentKnowledgeUploadInput))
  .handler(({ data: [projectID, agentID, input], context: { kabiro } }) =>
    kabiro.projectAgents.uploadKnowledge(kabiro.actorID, projectID, agentID, input),
  );

export const deleteProjectAgentKnowledge = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), z.string().min(1).max(80)))
  .handler(({ data: [projectID, agentID, docID], context: { kabiro } }) =>
    kabiro.projectAgents.deleteKnowledge(kabiro.actorID, projectID, agentID, docID),
  );

export const createProjectAgentEval = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), projectAgentEvalCreateInput))
  .handler(({ data: [projectID, agentID, input], context: { kabiro } }) =>
    kabiro.projectAgents.createEval(kabiro.actorID, projectID, agentID, input),
  );

export const deleteProjectAgentEval = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, evalID], context: { kabiro } }) =>
    kabiro.projectAgents.deleteEval(kabiro.actorID, projectID, evalID),
  );

const runProjectAgentEvalsArgs = z.tuple([
  z.uuid(),
  z.uuid(),
  z
    .union([z.literal(""), z.uuid()])
    .transform((value) => value || undefined)
    .optional(),
]);

export const runProjectAgentEvals = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator((args: [projectID: string, agentID: string, evalID?: string]) =>
    runProjectAgentEvalsArgs.parse(args),
  )
  .handler(({ data: [projectID, agentID, evalID], context: { kabiro } }) =>
    kabiro.projectAgents.runEvals(kabiro.actorID, projectID, agentID, evalID),
  );

export const importProjectRepoAgent = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.string().min(1).max(160)))
  .handler(({ data: [projectID, repoAgentId], context: { kabiro } }) =>
    kabiro.projectAgents.importRepoAgent(kabiro.actorID, projectID, repoAgentId),
  );

export const syncProjectAgentFromRepo = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdArgs)
  .handler(({ data: [projectID, agentID], context: { kabiro } }) =>
    kabiro.projectAgents.syncFromRepo(kabiro.actorID, projectID, agentID),
  );

const publishProjectAgentArgs = z.tuple([
  z.uuid(),
  z.uuid(),
  z
    .union([z.literal(""), z.string().trim().min(1).max(200)])
    .transform((value) => value || undefined)
    .optional(),
]);

export const publishProjectAgentToRepo = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator((args: [projectID: string, agentID: string, targetMastraRoot?: string]) =>
    publishProjectAgentArgs.parse(args),
  )
  .handler(({ data: [projectID, agentID, targetMastraRoot], context: { kabiro } }) =>
    kabiro.projectAgents.publishToRepo(kabiro.actorID, projectID, agentID, targetMastraRoot),
  );

export const compareProjectAgentPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), z.string().trim().min(1).max(8_000)))
  .handler(({ data: [projectID, agentID, message], context: { kabiro } }) =>
    kabiro.projectAgents.comparePrompt(kabiro.actorID, projectID, agentID, message),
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
