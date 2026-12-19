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
  idAndInput,
  idInput,
  noInput,
  schemaInput,
  twoIdsAndInput,
  withActor,
  writeMiddleware,
} from "./context";

// --- Coding Agent ---

const agentViewInput = schemaInput(
  z.strictObject({
    changeId: z.uuid(),
    history: z.boolean().default(true),
  }),
);

export const getAgentView = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(agentViewInput)
  .handler(
    withActor((kabiro, actor, { changeId, history }) => kabiro.agent.get(actor, changeId, history)),
  );

export const getAgentActivity = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(
    withActor((kabiro, actor, changeID) =>
      kabiro.agent.activity(actor, changeID, kabiro.signal, kabiro.assertSession),
    ),
  );

export const startCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(changeAgentStartInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.agent.start(actor, id, input)));

export const stopCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.agent.stop(actor, id)));

export const sendCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(changeAgentPromptInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.agent.prompt(actor, id, input)));

export const requestCodingChanges = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(changeAgentPromptInput))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.agent.requestChanges(actor, id, input)),
  );

// --- Conversations ---

const getConversationInput = schemaInput(
  z.strictObject({
    projectId: z.uuid(),
    input: conversationReadInput.default({}),
  }),
);

export const getConversation = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(getConversationInput)
  .handler(
    withActor((kabiro, actor, { projectId, input }) =>
      kabiro.conversations.get(actor, projectId, input),
    ),
  );

export const sendConversationMessage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(conversationMessageInput))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      kabiro.conversations.message(actor, id, input, kabiro.signal),
    ),
  );

export const answerConversationQuestion = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(interviewAnswerCommandInput))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.conversations.answer(actor, id, input)),
  );

export const confirmEpicProposal = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAndInput(confirmEpicProposalInput))
  .handler(
    withActor((kabiro, actor, { projectId, id, input }) =>
      kabiro.conversations.confirmEpic(actor, projectId, id, input),
    ),
  );

export const observeConversationTurn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idAndInput(conversationObserveInput))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      kabiro.conversations.observe(actor, id, input, kabiro.signal),
    ),
  );

export const stopConversationTurn = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(conversationObserveInput))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.conversations.stop(actor, id, input)),
  );

// --- On-demand Repository Audit ---

export const runRepositoryAudit = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.learning.auditRepository(actor, id)));

// --- Models ---

export const getModelSettings = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.models.get(actor)));

export const saveModelSettings = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(modelDefaultsInput))
  .handler(withActor((kabiro, actor, input) => kabiro.models.set(actor, input)));

export const getProjectModels = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.models.inherited(actor, id)));

export const saveProjectModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(projectModelInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.models.setProject(actor, id, input)));

export const savePersonalModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(personalModelInput))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.models.setPersonal(actor, id, input)),
  );

export const getModelConnections = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.models.catalogue(actor)));

export const saveModelConnection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(modelConnectionWrite))
  .handler(withActor((kabiro, actor, input) => kabiro.models.saveConnection(actor, input)));

const adoptDeploymentInput = z
  .object({
    role: z.enum(["planning", "build"]),
    commandID: z.uuid(),
    version: z.number().int().nonnegative(),
  })
  .strict();

export const adoptDeploymentModelConnection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(adoptDeploymentInput))
  .handler(withActor((kabiro, actor, input) => kabiro.models.adoptDeployment(actor, input)));

export const selectModelRole = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(modelRoleConnectionInput))
  .handler(
    withActor((kabiro, actor, input) => kabiro.models.selectRole(actor, input, kabiro.signal)),
  );

// --- Skills ---

const optionalProjectInput = schemaInput(
  z.strictObject({ projectId: z.uuid().optional() }).optional(),
);

export const getSkillLibrary = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(optionalProjectInput)
  .handler(withActor((kabiro, actor, input) => kabiro.skills.getLibrary(actor, input?.projectId)));

const skillInvocationsInput = schemaInput(
  z.strictObject({
    projectId: z.uuid(),
    role: skillRoleInput,
    changeId: z.uuid().optional(),
  }),
);

export const getSkillInvocations = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(skillInvocationsInput)
  .handler(
    withActor((kabiro, actor, { projectId, role, changeId }) =>
      kabiro.skills.invocations(projectId, actor, role, changeId),
    ),
  );

export const previewSkillImport = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(skillImportInput))
  .handler(withActor((kabiro, actor, input) => kabiro.skills.library.preview(input, actor)));

export const saveSkill = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(skillLibrarySaveInput))
  .handler(withActor((kabiro, actor, input) => kabiro.skills.library.save(input, actor)));

export const saveSkillChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(skillChoiceInput))
  .handler(
    withActor((kabiro, actor, input) => kabiro.skills.chooseLibrary(input, actor, input.projectId)),
  );

export const saveSkillCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(libraryCoverInput))
  .handler(withActor((kabiro, actor, input) => kabiro.skills.library.saveCover(input, actor)));
