import { z } from "zod";
import { changeAgentPromptInput, changeAgentStartInput } from "#domain/agent-execution";
import {
  attachmentInput,
  confirmEpicProposalInput,
  conversationMessageInput,
  interviewAnswerCommandInput,
} from "#domain/conversation";
import { knowledgeEditInput } from "#domain/knowledge";
import {
  codingReasoningInput,
  modelConnectionWrite,
  modelRoleConnectionInput,
  personalModelInput,
  projectModelInput,
} from "#domain/models";
import { monitoringSave } from "#domain/monitoring";
import {
  environmentWrite,
  externalAccessInput,
  projectEnvironment,
  projectSetupCreate,
  publishRelease,
  repositoryMirrorCreate,
  repositoryMirrorRemove,
  setupTask,
} from "#domain/project";
import { saveTechnicalDesignInput, ticketDocumentInput } from "#domain/requirement";
import {
  candidateReviewRetryInput,
  feedbackCreateInput,
  feedbackDispatchInput,
  feedbackUpdateInput,
  verificationResumeInput,
} from "#domain/review";
import {
  mcpChoiceInput,
  mcpConnectInput,
  mcpGrantInput,
  mcpReviewInput,
  mcpSaveInput,
  skillChoiceInput,
  skillLibrarySaveInput,
  skillRoleInput,
} from "#domain/skills-and-mcp";
import { executionPolicyCommand, usageMonth } from "#domain/usage";
import {
  conversationObserveInput,
  conversationReadInput,
  conversationSettleInput,
} from "../../agents/orchestrator/contracts";
import {
  personalCodingDeleteInput,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingRenameInput,
  personalCodingRevertInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "../../coding/workspace/personal-coding";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  moveKnowledgePageInput,
  moveTicketInput,
  planningBoardQueryInput,
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "../../planning/board/contracts";
import { inboxStateInput, responsibilityInput } from "../../planning/inbox/contracts";
import {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "../access/contracts";
import {
  byId,
  byIdIn,
  byTwo,
  noInput as empty,
  idInput as id,
  idAndInput as idWith,
  optionalProjectInput as optProject,
  procedure as p,
  publicProcedure,
  streamProcedure as stream,
  twoIdsAndInput as twoIdsWith,
  schemaInput as v,
} from "./server";

const filePath = z.string().min(1).max(500);
const pcView = v(
  z.strictObject({ workspaceId: z.uuid(), options: personalCodingViewInput.optional() }),
);
const saveEnv = v(
  z.strictObject({
    projectId: z.uuid(),
    environment: projectEnvironment,
    input: environmentWrite.refine(
      (x) => new TextEncoder().encode(JSON.stringify(x)).byteLength <= 2_097_152,
      { message: "Environment settings are too large" },
    ),
  }),
);

export const kabiroProcedures = {
  // Coding Agent
  getAgentView: p(
    v(z.strictObject({ changeId: z.uuid(), history: z.boolean().default(true) })),
    (k, a, d) => k.agent.get(a, d.changeId, d.history),
  ),
  getAgentActivity: stream(id, (k, a, d) => k.agent.activity(a, d, k.signal, k.assertSession)),
  startCoding: byIdIn(changeAgentStartInput, (k, a, i, x) => k.agent.start(a, i, x)),
  stopCoding: byId((k, a, i) => k.agent.stop(a, i)),
  sendCodingPrompt: byIdIn(changeAgentPromptInput, (k, a, i, x) => k.agent.prompt(a, i, x)),

  // Conversations
  getConversation: p(
    v(z.strictObject({ projectId: z.uuid(), input: conversationReadInput.default({}) })),
    (k, a, d) => k.conversations.get(d.projectId, d.input.ticketId, a, d.input.conversationId),
  ),
  listConversations: byId((k, a, i) => k.conversations.listSessions(i, a)),
  settleConversation: byIdIn(conversationSettleInput, (k, a, i, x) =>
    k.conversations.settleSession(i, x.conversationId, a, x.settled),
  ),
  sendConversationMessage: stream(idWith(conversationMessageInput), (k, a, d) =>
    k.conversations.streamMessage(a, d.id, d.input, k.signal),
  ),
  answerConversationQuestion: stream(idWith(interviewAnswerCommandInput), (k, a, d) =>
    k.conversations.streamAnswer(a, d.id, d.input, k.signal),
  ),
  confirmEpicProposal: p(twoIdsWith(confirmEpicProposalInput), (k, a, d) =>
    k.conversations.confirmEpic(d.projectId, d.id, a, d.input),
  ),
  observeConversationTurn: stream(idWith(conversationObserveInput), (k, a, d) =>
    k.conversations.streamObserve(a, d.id, d.input, k.signal),
  ),
  stopConversationTurn: byIdIn(conversationObserveInput, (k, a, i, x) =>
    k.conversations.stop({ ...x, projectId: i, userId: a }),
  ),

  // Models & Skills
  getModelSettings: p(empty, (k, a) => k.modelSettings.getForManager(a)),
  getProjectModels: byId((k, a, i) => k.modelSettings.getInherited(i, a)),
  saveProjectModels: byIdIn(projectModelInput, (k, a, i, x) => k.modelSettings.setProject(i, a, x)),
  savePersonalModels: byIdIn(personalModelInput, (k, a, i, x) =>
    k.modelSettings.setPersonal(i, a, x),
  ),
  getModelConnections: p(empty, (k, a) => k.modelConnections.catalogue(a)),
  saveModelConnection: p(v(modelConnectionWrite), (k, a, d) => k.modelConnections.save(a, d)),
  selectModelRole: p(v(modelRoleConnectionInput), (k, a, d) =>
    k.modelConnections.selectRole(a, d, k.signal),
  ),
  getSkillLibrary: p(
    v(
      z
        .strictObject({ projectId: z.uuid().optional(), summaryOnly: z.boolean().optional() })
        .optional(),
    ),
    (k, a, d) => k.skills.getLibrary(a, d?.projectId, d?.summaryOnly),
  ),
  getSkillInvocations: p(
    v(z.strictObject({ projectId: z.uuid(), role: skillRoleInput, changeId: z.uuid().optional() })),
    (k, a, d) => k.skills.invocations(d.projectId, a, d.role, d.changeId),
  ),
  saveSkill: p(v(skillLibrarySaveInput), (k, a, d) => k.skills.library.save(d, a)),
  saveSkillChoice: p(v(skillChoiceInput), (k, a, d) => k.skills.chooseLibrary(d, a, d.projectId)),

  // Delivery & Review
  getDelivery: byId((k, a, i) => k.delivery.view(a, i)),
  getChangeDiff: byId((k, a, i) => k.delivery.diff(a, i)),
  approveDelivery: byId((k, a, i) => k.delivery.approveView(a, i)),
  retryCandidateReview: byIdIn(candidateReviewRetryInput, (k, a, i, x) =>
    k.delivery.retryStepView(a, i, { kind: "review", previousReviewID: x.reviewId }),
  ),
  resumeVerification: byIdIn(verificationResumeInput, (k, a, i, x) =>
    k.delivery.retryStepView(a, i, { kind: "bootstrap", verificationID: x.verificationId }),
  ),
  getVisualReview: byId((k, a, i) => k.review.get(i, a)),
  createReviewFeedback: byIdIn(feedbackCreateInput, (k, a, i, x) => k.review.create(i, a, x)),
  updateReviewFeedback: byIdIn(feedbackUpdateInput, (k, a, i, x) => k.review.update(i, a, x)),
  sendReviewRevision: byIdIn(feedbackDispatchInput, (k, a, i, x) => k.review.send(a, i, x)),

  // Runtime & Workspaces
  startPersonalWorkspace: byId((k, a, i) => k.runtime.start(i, a)),
  startTicketWorkspace: byId((k, a, i) => k.runtime.startTicket(a, i)),
  getProjectLifecycle: byId((k, a, i) => k.projectLifecycle(a, i)),
  ensureStaging: byId((k, a, i) => k.runtime.ensureStaging(i, a)),
  getWorkspaceSource: byId((k, a, i) => k.workspaces.sources.get(i, a)),
  ensureWorkspaceSource: byId((k, a, i) => k.workspaces.sources.ensure(i, a)),
  ensurePersonalSource: byId((k, a, i) => k.workspaces.sources.ensurePersonal(i, a)),
  ensureChangeSource: byId((k, a, i) => k.workspaces.sources.ensureChange(i, a)),
  listPersonalCodingSessions: byId((k, a, i) => k.workspaces.personalCoding.listSessions(a, i)),
  getPersonalCodingView: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.view(a, d.workspaceId, d.options),
  ),
  sendPersonalCodingPrompt: byIdIn(personalCodingPromptInput, (k, a, i, x) =>
    k.workspaces.personalCoding.prompt(a, i, x),
  ),
  replyPersonalCodingForm: byIdIn(personalCodingFormReplyInput, (k, a, i, x) =>
    k.workspaces.personalCoding.replyForm(a, i, x),
  ),
  cancelPersonalCodingForm: byIdIn(personalCodingFormCancelInput, (k, a, i, x) =>
    k.workspaces.personalCoding.cancelForm(a, i, x),
  ),
  stopPersonalCoding: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.stop(a, d.workspaceId, d.options),
  ),
  resetPersonalCoding: byId((k, a, i) => k.workspaces.personalCoding.reset(a, i)),
  undoPersonalCoding: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.undoLast(a, d.workspaceId, d.options),
  ),
  revertPersonalCoding: byIdIn(personalCodingRevertInput, (k, a, i, x) =>
    k.workspaces.personalCoding.revertToMessage(a, i, x),
  ),
  renamePersonalCodingSession: byIdIn(personalCodingRenameInput, (k, a, i, x) =>
    k.workspaces.personalCoding.renameSession(a, i, x),
  ),
  deletePersonalCodingSession: byIdIn(personalCodingDeleteInput, (k, a, i, x) =>
    k.workspaces.personalCoding.deleteSession(a, i, x),
  ),
  compactPersonalCodingSession: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.compactSession(a, d.workspaceId, d.options),
  ),
  diffPersonalCodingFile: byIdIn(filePath, (k, a, i, x) =>
    k.workspaces.personalCoding.diffFile(a, i, x),
  ),
  discardPersonalCoding: p(
    v(
      z.strictObject({
        workspaceId: z.uuid(),
        path: filePath.nullish().transform((x) => x ?? undefined),
        options: personalCodingViewInput.optional(),
      }),
    ),
    (k, a, d) => k.workspaces.personalCoding.discard(a, d.workspaceId, d.path, d.options),
  ),
  shipPersonalCoding: p(
    v(z.strictObject({ workspaceId: z.uuid(), input: personalCodingShipInput.optional() })),
    (k, a, d) => k.workspaces.personalCoding.shipToReview(a, d.workspaceId, d.input),
  ),

  // Environments, Releases & Topology
  getEnvironment: byIdIn(projectEnvironment, (k, a, i, x) => k.environments.get(i, a, x)),
  saveEnvironment: p(saveEnv, (k, a, d) =>
    k.environments.save(d.projectId, a, d.environment, d.input),
  ),
  getProjectReleases: byId((k, a, i) => k.releases.view(a, i)),
  publishProjectRelease: byIdIn(publishRelease, (k, a, i, x) => k.releases.publish(a, i, x)),
  createReleaseAccess: byIdIn(externalAccessInput, (k, a, i, x) =>
    k.releases.createAccess(a, i, x),
  ),
  revokeReleaseAccess: byTwo((k, a, pid, i) => k.releases.revokeAccess(a, pid, i)),
  rotateReleaseAccess: byTwo((k, a, pid, i) => k.releases.rotateAccess(a, pid, i)),
  endProjectPublication: byTwo((k, a, pid, i) => k.releases.end(a, pid, i)),
  getProjectSystemTopology: p(
    v(
      z.strictObject({
        projectId: z.uuid(),
        options: z.strictObject({ includeRepo: z.boolean().optional() }).optional(),
      }),
    ),
    (k, a, d) => k.systemTopology.snapshot(a, d.projectId, d.options),
  ),

  // MCP, Monitoring & Repository Mirrors
  getMCPLibrary: p(optProject, (k, a, d) => k.mcp.library.view(a, d?.projectId)),
  saveMCPDefinition: p(v(mcpSaveInput), (k, a, d) => k.mcp.library.save(d, a)),
  saveMCPChoice: p(v(mcpChoiceInput), (k, a, d) => k.mcp.library.choose(d, a)),
  connectMCP: byIdIn(mcpConnectInput, (k, a, i, x) => k.mcp.connect(i, a, x)),
  reviewMCPAccess: byIdIn(mcpReviewInput, (k, a, i, x) => k.mcp.library.review(i, a, x.tools)),
  grantMCPProject: byIdIn(mcpGrantInput, (k, a, i, x) =>
    k.mcp.library.grant(i, x.projectId, a, x.enabled),
  ),
  disconnectMCP: byId((k, a, i) => k.mcp.library.disconnect(i, a)),
  getProjectMonitoring: byId((k, a, i) => k.monitoring.view(i, a)),
  saveProjectMonitoring: byIdIn(monitoringSave, (k, a, i, x) => k.monitoring.save(i, a, x)),
  disableProjectMonitoring: byTwo((k, a, pid, i) => k.monitoring.change(pid, i, a, "disable")),
  rotateProjectMonitoring: byTwo((k, a, pid, i) => k.monitoring.change(pid, i, a, "rotate")),
  getRepositoryMirrorProjects: p(empty, (k, a) => k.repositoryMirrors.projects(a)),
  getRepositoryMirrors: byId((k, a, i) => k.repositoryMirrors.get(a, i)),
  createRepositoryMirror: byIdIn(repositoryMirrorCreate, (k, a, i, x) =>
    k.repositoryMirrors.create(a, i, x),
  ),
  removeRepositoryMirror: byIdIn(repositoryMirrorRemove, (k, a, i, x) =>
    k.repositoryMirrors.remove(a, i, x),
  ),
  syncRepositoryMirrors: byId((k, a, i) => k.repositoryMirrors.sync(a, i)),

  // Planning, Inbox, Knowledge & Tickets
  getPlanningProjects: p(empty, (k, a) => k.planning.listProjects(a)),
  setProjectBackground: p(v(projectBackgroundInput), (k, a, d) =>
    k.planning.setProjectBackground(a, d),
  ),
  beginAttachment: p(v(attachmentInput), (k, a, d) => k.attachments.begin(a, d)),
  getInbox: p(empty, (k, a) => k.inbox.list(a)),
  getAttentionPeople: byId((k, a, i) => k.inbox.people(a, i)),
  getTicketAttention: byId((k, a, i) => k.inbox.ticket(a, i)),
  setTicketResponsibility: byIdIn(responsibilityInput, (k, a, i, x) =>
    k.inbox.responsibility(a, i, x),
  ),
  setTicketFollowing: byIdIn(z.boolean(), (k, a, i, x) => k.inbox.follow(a, i, x)),
  markInboxItem: p(v(inboxStateInput), (k, a, d) => k.inbox.setState(a, d)),
  getPlanningKnowledgeOutline: byId((k, a, i) => k.planning.listKnowledgeOutline(a, i)),
  getPlanningKnowledgePage: byTwo((k, a, pid, i) => k.planning.getKnowledgePage(a, pid, i)),
  movePlanningKnowledgePage: p(v(moveKnowledgePageInput), (k, a, d) =>
    k.planning.moveKnowledgePage(a, d),
  ),
  getKnowledgeGeneration: byId((k, a, i) => k.knowledge.generation(i, a)),
  generateKnowledge: byId((k, a, i) => k.knowledge.generate(i, a)),
  saveKnowledgePage: byIdIn(knowledgeEditInput, (k, a, i, x) => k.knowledge.edit(i, x, a)),
  archiveKnowledgePage: byId(async (k, a, i) => {
    await k.knowledge.archive(i, a);
  }),
  getKnowledgeSources: byId((k, a, i) => k.knowledge.sources(i, a)),
  searchKnowledge: byIdIn(z.string(), (k, a, i, x) => k.knowledge.searchForUser(a, i, x)),
  getRepositoryDocuments: byId((k, a, i) => k.knowledge.documentsForUser(a, i)),
  getRepositoryDocument: byIdIn(z.string().min(1), (k, a, i, x) =>
    k.knowledge.documentForUser(a, i, x),
  ),
  getPlanningBoard: p(v(planningBoardQueryInput), (k, a, d) =>
    k.planning.getProjectBoard(a, d.projectId, {
      activeLimit: d.activeLimit,
      historyLimit: d.historyLimit,
    }),
  ),
  getPlanningTrash: p(v(planningTrashQueryInput), (k, a, d) =>
    k.planning.listTrashTickets(a, d.projectId, d.limit),
  ),
  createPlanningTicket: p(v(createTicketInput), (k, a, d) => k.planning.createTicket(a, d)),
  movePlanningTicket: p(v(moveTicketInput), (k, a, d) => k.planning.moveTicket(a, d)),
  assignPlanningTicketEpic: p(v(assignTicketEpicInput), (k, a, d) =>
    k.planning.assignTicketEpic(a, d),
  ),
  createPlanningEpic: p(v(createEpicInput), (k, a, d) => k.planning.createEpic(a, d)),
  updatePlanningEpic: p(v(updateEpicInput), (k, a, d) => k.planning.updateEpic(a, d)),
  addPlanningTicketDependency: p(v(ticketDependencyInput), (k, a, d) =>
    k.planning.addTicketDependency(a, d),
  ),
  removePlanningTicketDependency: p(v(ticketDependencyInput), (k, a, d) =>
    k.planning.removeTicketDependency(a, d),
  ),
  saveTicketTechnicalDesign: byIdIn(saveTechnicalDesignInput, (k, a, i, x) =>
    k.tickets.saveTechnicalDesign(a, i, x),
  ),
  getTicketDetail: byId((k, a, i) => k.tickets.detail(a, i)),
  saveTicketDocument: byIdIn(ticketDocumentInput, (k, a, i, x) => k.tickets.save(a, i, x)),
  createTicketFollowUp: byId((k, a, i) => k.tickets.followUp(a, i)),
  trashTicket: byId((k, a, i) => k.tickets.trash(a, i)),
  restoreTicket: byId((k, a, i) => k.tickets.restore(a, i)),
  implementTicket: p(
    v(
      z.strictObject({
        id: z.uuid(),
        input: z
          .strictObject({
            codingReasoning: codingReasoningInput.optional(),
            text: z.string().max(4_000).optional(),
          })
          .optional(),
      }),
    ),
    (k, a, d) => k.tickets.implement(a, d.id, d.input),
  ),

  // Platform: Bootstrap, Setup, Usage, Access & SSH
  getBootstrap: publicProcedure(
    v(z.strictObject({ pathname: z.string().max(2048).optional() }).optional()),
    (k, d) => k.readBootstrap(d?.pathname !== undefined ? { pathname: d.pathname } : undefined),
  ),
  getModelAvailability: p(empty, async (k) => ({
    modelRelayConfigured: await k.bootstrap.modelAvailability(),
  })),
  createSetupProject: p(v(projectSetupCreate), (k, a, d) => k.setup.controller.create(a, d)),
  getSetupInspection: byId((k, a, i) => k.setup.inspection.view(i, a)),
  startSetupInspection: byId((k, a, i) => k.setup.inspection.start(i, a)),
  getSetupReadiness: byId((k, a, i) => k.setup.readiness.status(i, a)),
  retrySetupTask: byIdIn(setupTask, (k, a, i, x) => k.setup.readiness.retryTask(a, i, x)),
  getUsage: p(
    v(z.strictObject({ projectId: z.uuid().nullable(), month: usageMonth.nullable().optional() })),
    (k, a, d) => k.usage.get(a, d.projectId, d.month ?? undefined),
  ),
  saveUsage: p(
    v(z.strictObject({ projectId: z.uuid().nullable(), input: executionPolicyCommand })),
    (k, a, d) => k.usage.set(a, d.projectId, d.input),
  ),
  listAccessTokens: p(empty, (k, a) => k.access.listAccessTokens(a)),
  createAccessToken: p(
    v(
      z.strictObject({
        name: z.string().trim().min(1).max(120),
        scopes: z.array(z.enum(["kabiro:read", "kabiro:work"])).optional(),
        expiresInDays: z.number().int().min(1).max(365).optional(),
      }),
    ),
    (k, a, d) => k.access.createAccessToken(a, d),
  ),
  revokeAccessToken: byId((k, a, i) => k.access.revokeAccessToken(a, i)),
  getPasswordChangeState: p(empty, (k, a) => k.access.passwordChange(a)),
  changeOwnPassword: p(v(passwordChangeInput), (k, a, d) =>
    k.access.changePassword(a, k.sessionID, d),
  ),
  updateOwnProfile: p(v(ownProfileInput), (k, a, d) => k.access.updateOwnProfile(a, d)),
  endOwnSessions: p(empty, (k, a) => k.access.endOwnSessions(a)),
  getAccounts: p(empty, (k, a) => k.access.users(a)),
  createAccount: p(v(managedUserInput), (k, a, d) => k.access.createUser(a, d)),
  setAccountAccess: byIdIn(z.boolean(), (k, a, i, x) => k.access.setAccountAccess(a, i, x)),
  endAccountSessions: byId((k, a, i) => k.access.endAccountSessions(a, i)),
  getProjectMembers: byId((k, a, i) => k.access.members(a, i)),
  saveProjectMember: byIdIn(memberInput, (k, a, i, x) => k.access.setMember(a, i, x)),
  removeProjectMember: byTwo((k, a, pid, i) => k.access.removeMember(a, pid, i)),
  listSSHKeys: p(empty, (k, a) => k.sshKeys.list(a)),
  addSSHKey: p(
    v(
      z.strictObject({
        title: z.string().trim().max(80).optional(),
        publicKey: z.string().trim().min(16).max(16384),
      }),
    ),
    (k, a, d) => k.sshKeys.add(a, d),
  ),
  removeSSHKey: byId((k, a, i) => k.sshKeys.remove(a, i)),
  getSSHGatewayInfo: p(empty, async (k) => k.sshGateway.publicConfig()),
} as const;

export type KabiroProcedures = typeof kabiroProcedures;
export type KabiroProcedureName = keyof KabiroProcedures;
