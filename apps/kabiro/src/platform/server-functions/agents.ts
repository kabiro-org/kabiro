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
  skillLibrarySaveInput,
  skillRoleInput,
} from "#domain/skills-and-mcp";
import {
  conversationObserveInput,
  conversationReadInput,
} from "../../agents/orchestrator/contracts";
import {
  authMiddleware,
  idAndInput as idWith,
  idInput as id,
  noInput as empty,
  schemaInput as v,
  twoIdsAndInput as twoIdsWith,
  withActor as run,
  writeMiddleware,
} from "./context";

const agentViewIn = v(z.strictObject({ changeId: z.uuid(), history: z.boolean().default(true) }));
const convIn = v(z.strictObject({ projectId: z.uuid(), input: conversationReadInput.default({}) }));
const skillInvIn = v(
  z.strictObject({ projectId: z.uuid(), role: skillRoleInput, changeId: z.uuid().optional() }),
);

// Coding Agent
export const getAgentView = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(agentViewIn)
  .handler(run((kabiro, a, d) => kabiro.agent.get(a, d.changeId, d.history)));
export const getAgentActivity = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.agent.activity(a, d, kabiro.signal, kabiro.assertSession)));
export const startCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(changeAgentStartInput))
  .handler(run((kabiro, a, d) => kabiro.agent.start(a, d.id, d.input)));
export const stopCoding = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.agent.stop(a, d)));
export const sendCodingPrompt = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(changeAgentPromptInput))
  .handler(run((kabiro, a, d) => kabiro.agent.prompt(a, d.id, d.input)));

// Conversations & Repository Audit
export const getConversation = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(convIn)
  .handler(run((kabiro, a, d) => kabiro.conversations.get(a, d.projectId, d.input)));
export const sendConversationMessage = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(conversationMessageInput))
  .handler(run((kabiro, a, d) => kabiro.conversations.message(a, d.id, d.input, kabiro.signal)));
export const answerConversationQuestion = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(interviewAnswerCommandInput))
  .handler(run((kabiro, a, d) => kabiro.conversations.answer(a, d.id, d.input)));
export const confirmEpicProposal = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsWith(confirmEpicProposalInput))
  .handler(run((kabiro, a, d) => kabiro.conversations.confirmEpic(a, d.projectId, d.id, d.input)));
export const observeConversationTurn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idWith(conversationObserveInput))
  .handler(run((kabiro, a, d) => kabiro.conversations.observe(a, d.id, d.input, kabiro.signal)));
export const stopConversationTurn = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(conversationObserveInput))
  .handler(run((kabiro, a, d) => kabiro.conversations.stop(a, d.id, d.input)));
export const runRepositoryAudit = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.learning.auditRepository(a, d)));

// Models
export const getModelSettings = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.models.get(a)));
export const saveModelSettings = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(modelDefaultsInput))
  .handler(run((kabiro, a, d) => kabiro.models.set(a, d)));
export const getProjectModels = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.models.inherited(a, d)));
export const saveProjectModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(projectModelInput))
  .handler(run((kabiro, a, d) => kabiro.models.setProject(a, d.id, d.input)));
export const savePersonalModels = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(personalModelInput))
  .handler(run((kabiro, a, d) => kabiro.models.setPersonal(a, d.id, d.input)));
export const getModelConnections = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.models.catalogue(a)));
export const saveModelConnection = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(modelConnectionWrite))
  .handler(run((kabiro, a, d) => kabiro.models.saveConnection(a, d)));
export const selectModelRole = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(modelRoleConnectionInput))
  .handler(run((kabiro, a, d) => kabiro.models.selectRole(a, d, kabiro.signal)));

// Skills
export const getSkillLibrary = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    v(
      z
        .object({
          projectId: z.uuid().optional(),
          summaryOnly: z.boolean().optional(),
        })
        .optional(),
    ),
  )
  .handler(run((kabiro, a, d) => kabiro.skills.getLibrary(a, d?.projectId, d?.summaryOnly)));
export const getSkillInvocations = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(skillInvIn)
  .handler(run((kabiro, a, d) => kabiro.skills.invocations(d.projectId, a, d.role, d.changeId)));
export const saveSkill = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(skillLibrarySaveInput))
  .handler(run((kabiro, a, d) => kabiro.skills.library.save(d, a)));
export const saveSkillChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(skillChoiceInput))
  .handler(run((kabiro, a, d) => kabiro.skills.chooseLibrary(d, a, d.projectId)));
export const saveSkillCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(libraryCoverInput))
  .handler(run((kabiro, a, d) => kabiro.skills.library.saveCover(d, a)));
