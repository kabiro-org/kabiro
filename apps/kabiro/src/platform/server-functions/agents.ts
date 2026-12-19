import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { changeAgentPromptInput, changeAgentStartInput } from "#domain/agent-execution";
import {
  confirmEpicProposalInput,
  conversationMessageInput,
  interviewAnswerCommandInput,
} from "#domain/conversation";
import {
  modelConnectionWrite,
  modelDefaultsInput,
  modelRoleConnectionInput,
  personalModelInput,
  projectModelInput,
} from "#domain/models";
import {
  libraryCoverInput,
  type SkillRole,
  skillChoiceInput,
  skillImportInput,
  skillLibrarySaveInput,
  skillRoleInput,
} from "#domain/skills-and-mcp";
import {
  conversationObserveInput,
  conversationReadInput,
} from "../../agents/orchestrator/contracts";
import {
  authMiddleware,
  idAnd,
  idArg,
  noArgs,
  twoIdsAnd,
  withActor,
  writeMiddleware,
  zodArgs,
} from "./context";

// --- Coding Agent ---

const agentViewArgs = z.tuple([z.uuid(), z.boolean().default(true)]);

export const getAgentView = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((args: [changeID: string, history?: boolean]) => agentViewArgs.parse(args))
  .handler(withActor((kabiro, actor, args) => kabiro.agent.get(actor, ...args)));

export const getAgentActivity = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(
    withActor((kabiro, actor, [changeID]) =>
      kabiro.agent.activity(actor, changeID, kabiro.signal, kabiro.assertSession),
    ),
  );

export const startCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(changeAgentStartInput))
  .handler(withActor((kabiro, actor, args) => kabiro.agent.start(actor, ...args)));

export const stopCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.agent.stop(actor, ...args)));

export const sendCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(changeAgentPromptInput))
  .handler(withActor((kabiro, actor, args) => kabiro.agent.prompt(actor, ...args)));

export const requestCodingChanges = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(changeAgentPromptInput))
  .handler(withActor((kabiro, actor, args) => kabiro.agent.requestChanges(actor, ...args)));

// --- Conversations ---

const conversationReadArgs = z.tuple([z.uuid(), conversationReadInput.default({})]);

export const getConversation = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((args: [projectID: string, input?: z.input<typeof conversationReadInput>]) =>
    conversationReadArgs.parse(args),
  )
  .handler(withActor((kabiro, actor, args) => kabiro.conversations.get(actor, ...args)));

export const sendConversationMessage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(conversationMessageInput))
  .handler(
    withActor((kabiro, actor, args) => kabiro.conversations.message(actor, ...args, kabiro.signal)),
  );

export const answerConversationQuestion = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(interviewAnswerCommandInput))
  .handler(withActor((kabiro, actor, args) => kabiro.conversations.answer(actor, ...args)));

export const confirmEpicProposal = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAnd(confirmEpicProposalInput))
  .handler(withActor((kabiro, actor, args) => kabiro.conversations.confirmEpic(actor, ...args)));

export const observeConversationTurn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAnd(conversationObserveInput))
  .handler(
    withActor((kabiro, actor, args) => kabiro.conversations.observe(actor, ...args, kabiro.signal)),
  );

export const stopConversationTurn = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(conversationObserveInput))
  .handler(withActor((kabiro, actor, args) => kabiro.conversations.stop(actor, ...args)));

// --- On-demand Repository Audit ---

export const runRepositoryAudit = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.learning.auditRepository(actor, ...args)));

// --- Models ---

export const getModelSettings = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.models.get(actor)));

export const saveModelSettings = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(modelDefaultsInput))
  .handler(withActor((kabiro, actor, args) => kabiro.models.set(actor, ...args)));

export const getProjectModels = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.models.inherited(actor, ...args)));

export const saveProjectModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(projectModelInput))
  .handler(withActor((kabiro, actor, args) => kabiro.models.setProject(actor, ...args)));

export const savePersonalModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(personalModelInput))
  .handler(withActor((kabiro, actor, args) => kabiro.models.setPersonal(actor, ...args)));

export const getModelConnections = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.models.catalogue(actor)));

export const saveModelConnection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(modelConnectionWrite))
  .handler(withActor((kabiro, actor, args) => kabiro.models.saveConnection(actor, ...args)));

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
  .handler(withActor((kabiro, actor, args) => kabiro.models.adoptDeployment(actor, ...args)));

export const selectModelRole = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(modelRoleConnectionInput))
  .handler(
    withActor((kabiro, actor, [input]) => kabiro.models.selectRole(actor, input, kabiro.signal)),
  );

// --- Skills ---

const skillLibraryArgs = z.union([z.tuple([]), z.tuple([z.uuid()])]);

export const getSkillLibrary = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((args: never[] | [string]): [] | [string] => skillLibraryArgs.parse(args))
  .handler(withActor((kabiro, actor, args) => kabiro.skills.getLibrary(actor, ...args)));

const skillInvocationsArgs = z.tuple([z.uuid(), skillRoleInput, z.uuid().optional()]);

export const getSkillInvocations = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((args: [projectID: string, role: SkillRole, changeID?: string | undefined]) =>
    skillInvocationsArgs.parse(args),
  )
  .handler(
    withActor((kabiro, actor, [projectID, role, changeID]) =>
      kabiro.skills.invocations(projectID, actor, role, changeID),
    ),
  );

export const previewSkillImport = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(skillImportInput))
  .handler(withActor((kabiro, actor, args) => kabiro.skills.library.preview(...args, actor)));

export const saveSkill = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(skillLibrarySaveInput))
  .handler(withActor((kabiro, actor, args) => kabiro.skills.library.save(...args, actor)));

export const saveSkillChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(skillChoiceInput))
  .handler(
    withActor((kabiro, actor, [input]) =>
      kabiro.skills.chooseLibrary(input, actor, input.projectId),
    ),
  );

export const saveSkillCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(libraryCoverInput))
  .handler(withActor((kabiro, actor, args) => kabiro.skills.library.saveCover(...args, actor)));
