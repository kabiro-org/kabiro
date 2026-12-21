import { z } from "zod";
import { changeAgentPromptInput, changeAgentStartInput } from "#domain/agent-execution";
import {
  confirmEpicProposalInput,
  conversationMessageInput,
  interviewAnswerCommandInput,
} from "#domain/conversation";
import {
  modelConnectionWrite,
  modelRoleConnectionInput,
  personalModelInput,
  projectModelInput,
} from "#domain/models";
import { skillChoiceInput, skillLibrarySaveInput, skillRoleInput } from "#domain/skills-and-mcp";
import {
  conversationObserveInput,
  conversationReadInput,
} from "../../agents/orchestrator/contracts";
import {
  noInput as empty,
  idInput as id,
  idAndInput as idWith,
  procedure as p,
  streamProcedure as stream,
  twoIdsAndInput as twoIdsWith,
  schemaInput as v,
} from "./server";

const agentViewIn = v(z.strictObject({ changeId: z.uuid(), history: z.boolean().default(true) }));
const convIn = v(z.strictObject({ projectId: z.uuid(), input: conversationReadInput.default({}) }));
const skillInvIn = v(
  z.strictObject({ projectId: z.uuid(), role: skillRoleInput, changeId: z.uuid().optional() }),
);
const skillLibIn = v(
  z
    .strictObject({
      projectId: z.uuid().optional(),
      summaryOnly: z.boolean().optional(),
    })
    .optional(),
);

export const agentsProcedures = {
  // Coding Agent
  getAgentView: p(agentViewIn, (k, a, d) => k.agent.get(a, d.changeId, d.history)),
  getAgentActivity: stream(id, (k, a, d) => k.agent.activity(a, d, k.signal, k.assertSession)),
  startCoding: p(idWith(changeAgentStartInput), (k, a, d) => k.agent.start(a, d.id, d.input)),
  stopCoding: p(id, (k, a, d) => k.agent.stop(a, d)),
  sendCodingPrompt: p(idWith(changeAgentPromptInput), (k, a, d) =>
    k.agent.prompt(a, d.id, d.input),
  ),

  // Conversations
  getConversation: p(convIn, (k, a, d) => k.conversations.get(a, d.projectId, d.input)),
  sendConversationMessage: stream(idWith(conversationMessageInput), (k, a, d) =>
    k.conversations.message(a, d.id, d.input, k.signal),
  ),
  answerConversationQuestion: p(idWith(interviewAnswerCommandInput), (k, a, d) =>
    k.conversations.answer(a, d.id, d.input),
  ),
  confirmEpicProposal: p(twoIdsWith(confirmEpicProposalInput), (k, a, d) =>
    k.conversations.confirmEpic(a, d.projectId, d.id, d.input),
  ),
  observeConversationTurn: stream(idWith(conversationObserveInput), (k, a, d) =>
    k.conversations.observe(a, d.id, d.input, k.signal),
  ),
  stopConversationTurn: p(idWith(conversationObserveInput), (k, a, d) =>
    k.conversations.stop(a, d.id, d.input),
  ),

  // Models
  getModelSettings: p(empty, (k, a) => k.models.get(a)),
  getProjectModels: p(id, (k, a, d) => k.models.inherited(a, d)),
  saveProjectModels: p(idWith(projectModelInput), (k, a, d) =>
    k.models.setProject(a, d.id, d.input),
  ),
  savePersonalModels: p(idWith(personalModelInput), (k, a, d) =>
    k.models.setPersonal(a, d.id, d.input),
  ),
  getModelConnections: p(empty, (k, a) => k.models.catalogue(a)),
  saveModelConnection: p(v(modelConnectionWrite), (k, a, d) => k.models.saveConnection(a, d)),
  selectModelRole: p(v(modelRoleConnectionInput), (k, a, d) => k.models.selectRole(a, d, k.signal)),

  // Skills
  getSkillLibrary: p(skillLibIn, (k, a, d) => k.skills.getLibrary(a, d?.projectId, d?.summaryOnly)),
  getSkillInvocations: p(skillInvIn, (k, a, d) =>
    k.skills.invocations(d.projectId, a, d.role, d.changeId),
  ),
  saveSkill: p(v(skillLibrarySaveInput), (k, a, d) => k.skills.library.save(d, a)),
  saveSkillChoice: p(v(skillChoiceInput), (k, a, d) => k.skills.chooseLibrary(d, a, d.projectId)),
} as const;
