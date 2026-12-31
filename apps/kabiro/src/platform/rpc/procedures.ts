import { z } from "zod";
import {
  changeAgentHandBackInput,
  changeAgentPromptInput,
  changeAgentRewindInput,
  changeAgentStartInput,
  ticketWorkspaceSubmitInput,
} from "#domain/agent-execution";
import { conversationMessageInput, interviewAnswerCommandInput } from "#domain/conversation";
import { knowledgeCreateInput, knowledgeEditInput } from "#domain/knowledge";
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
  gitImportHostsSave,
  projectEnvironment,
  projectImportProbeInput,
  projectSetupCreate,
  publishRelease,
  repositoryMirrorCreate,
  repositoryMirrorRemove,
} from "#domain/project";
import { ticketDocumentInput } from "#domain/requirement";
import {
  candidateReviewRetryInput,
  feedbackCreateInput,
  feedbackDispatchInput,
  feedbackUpdateInput,
  verificationResumeInput,
  visualReviewReadInput,
} from "#domain/review";
import {
  mcpChoiceInput,
  mcpSaveInput,
  skillChoiceInput,
  skillLibrarySaveInput,
  skillRoleInput,
} from "#domain/skills-and-mcp";
import { executionPolicyCommand, personalSandboxPolicy, usageMonth } from "#domain/usage";
import {
  conversationObserveInput,
  conversationReadInput,
  conversationListInput,
  conversationSettleInput,
} from "../../agents/orchestrator/contracts";
import {
  personalCodingDeleteInput,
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
  epicRunInput,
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
  idAndInput as idWith,
  procedure as p,
  publicProcedure,
  streamProcedure as stream,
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
    v(
      z
        .strictObject({
          changeId: z.uuid(),
          history: z.boolean().default(true),
          afterMessageId: z.string().min(1).max(200).optional(),
          beforeCursor: z.string().min(1).max(4000).optional(),
        })
        .refine((input) => !input.beforeCursor || !input.afterMessageId, {
          message: "Choose older messages or live updates, not both.",
        }),
    ),
    (k, a, d) => k.agent.get(a, d.changeId, d.history, d.afterMessageId, d.beforeCursor),
  ),
  startCoding: byIdIn(changeAgentStartInput, (k, a, i, x) => k.agent.start(a, i, x)),
  stopCoding: byId((k, a, i) => k.agent.stop(a, i)),
  sendCodingPrompt: byIdIn(changeAgentPromptInput, (k, a, i, x) => k.agent.prompt(a, i, x)),
  takeOverCoding: byId((k, a, i) => k.agent.takeOver(a, i)),
  handBackCoding: byIdIn(changeAgentHandBackInput, (k, a, i, x) => k.agent.handBack(a, i, x)),
  rewindCoding: byIdIn(changeAgentRewindInput, (k, a, i, x) => k.agent.rewind(a, i, x)),
  submitTicketWorkspace: byIdIn(ticketWorkspaceSubmitInput, (k, a, i, x) =>
    k.workspaces.submission.submitTicket(a, i, x),
  ),

  // Conversations
  getConversation: p(
    v(z.strictObject({ projectId: z.uuid(), input: conversationReadInput.default({}) })),
    (k, a, d) =>
      k.conversations.get(
        d.projectId,
        d.input.ticketId,
        a,
        d.input.conversationId,
        d.input.afterOrdinal,
        d.input.beforeOrdinal,
      ),
  ),
  listConversations: p(v(conversationListInput), (k, a, i) =>
    k.conversations.listSessions(i.projectId, a, i),
  ),
  settleConversation: byIdIn(conversationSettleInput, (k, a, i, x) =>
    k.conversations.settleSession(i, x.conversationId, a, x.settled),
  ),
  sendConversationMessage: stream(idWith(conversationMessageInput), (k, a, d) =>
    k.conversations.streamMessage(a, d.id, d.input, k.signal),
  ),
  answerConversationQuestion: stream(idWith(interviewAnswerCommandInput), (k, a, d) =>
    k.conversations.streamAnswer(a, d.id, d.input, k.signal),
  ),
  stopConversationTurn: byIdIn(conversationObserveInput, (k, a, i, x) =>
    k.conversations.stop({ ...x, projectId: i, userId: a }),
  ),

  // Models & Skills
  getModelSettings: p(empty, (k, a) => k.models.getForManager(a)),
  getProjectModels: byId((k, a, i) => k.models.getInherited(i, a)),
  saveProjectModels: byIdIn(projectModelInput, (k, a, i, x) => k.models.setProject(i, a, x)),
  savePersonalModels: byIdIn(personalModelInput, (k, a, i, x) => k.models.setPersonal(i, a, x)),
  saveModelConnection: p(v(modelConnectionWrite), (k, a, d) => k.models.save(a, d)),
  selectModelRole: p(v(modelRoleConnectionInput), (k, a, d) => k.models.selectRole(a, d, k.signal)),
  getSkillLibrary: p(
    v(
      z
        .strictObject({ projectId: z.uuid().optional(), summaryOnly: z.boolean().optional() })
        .optional(),
    ),
    (k, a, d) => k.skills.view(a, d?.projectId, d?.summaryOnly),
  ),
  getSkillDetail: p(
    v(z.strictObject({ skillId: z.uuid(), projectId: z.uuid().optional() })),
    (k, a, d) => k.skills.detail(a, d.skillId, d.projectId),
  ),
  getSkillInvocations: p(
    v(z.strictObject({ projectId: z.uuid(), role: skillRoleInput, changeId: z.uuid().optional() })),
    (k, a, d) => k.skills.invocations(d.projectId, a, d.role, d.changeId),
  ),
  saveSkill: p(v(skillLibrarySaveInput), (k, a, d) => k.skills.save(d, a)),
  saveSkillChoice: p(v(skillChoiceInput), (k, a, d) => k.skills.choose(d, a, d.projectId)),
  getMCPLibrary: p(v(z.strictObject({ projectId: z.uuid().optional() }).optional()), (k, a, d) =>
    k.mcp.list(a, d?.projectId),
  ),
  saveMCPDefinition: p(v(mcpSaveInput), (k, a, d) => k.mcp.save(a, d)),
  deleteMCPDefinition: p(
    v(z.strictObject({ libraryId: z.uuid(), projectId: z.uuid().optional() })),
    (k, a, d) => k.mcp.remove(a, d.libraryId, d.projectId),
  ),
  chooseMCP: p(v(mcpChoiceInput), (k, a, d) => k.mcp.choose(a, d)),
  testMCPConnection: p(
    v(z.strictObject({ libraryId: z.uuid(), projectId: z.uuid().optional() })),
    (k, a, d) => k.mcp.testConnection(a, d.libraryId, d.projectId, k.signal),
  ),

  // Delivery & Review
  getDelivery: byId((k, a, i) => k.delivery.view(a, i)),
  getChangeDiff: p(
    v(
      z.union([
        z.uuid(),
        z.strictObject({
          id: z.uuid(),
          paths: z.array(z.string().min(1).max(512)).max(100).optional(),
        }),
      ]),
    ),
    (k, a, d) =>
      typeof d === "string"
        ? k.delivery.diff(a, d)
        : k.delivery.diff(a, d.id, d.paths ? { paths: d.paths } : undefined),
  ),
  approveDelivery: byId((k, a, i) => k.delivery.approveView(a, i)),
  dequeueDelivery: byId((k, a, i) => k.delivery.dequeueView(a, i)),
  exportTicketProvenance: byId((k, a, i) => k.delivery.exportProvenance(a, i)),
  retryCandidateReview: byIdIn(candidateReviewRetryInput, (k, a, i, x) =>
    k.delivery.retryStepView(a, i, { kind: "review", previousReviewID: x.reviewId }),
  ),
  resumeVerification: byIdIn(verificationResumeInput, (k, a, i, x) =>
    k.delivery.retryStepView(a, i, { kind: "bootstrap", verificationID: x.verificationId }),
  ),
  getVisualReview: p(v(visualReviewReadInput), (k, a, d) =>
    typeof d === "string"
      ? k.review.get(d, a)
      : k.review.get(d.id, a, { resolvedLimit: d.resolvedLimit }),
  ),
  createReviewFeedback: byIdIn(feedbackCreateInput, (k, a, i, x) => k.review.create(i, a, x)),
  updateReviewFeedback: byIdIn(feedbackUpdateInput, (k, a, i, x) => k.review.update(i, a, x)),
  sendReviewRevision: byIdIn(feedbackDispatchInput, (k, a, i, x) => k.review.send(a, i, x)),

  // Runtime & Workspaces
  listWorkspaces: p(
    v(z.strictObject({ projectId: z.uuid().nullable().optional() }).optional()),
    (k, a, d) => k.runtime.list(d?.projectId ?? undefined, a),
  ),
  pauseWorkspace: byId((k, a, i) => k.runtime.pauseWorkspace(a, i)),
  startPersonalWorkspace: byId((k, a, i) => k.runtime.start(i, a)),
  startTicketWorkspace: byId((k, a, i) => k.runtime.startTicket(a, i)),
  getProjectLifecycle: byId((k, a, i) => k.projectLifecycle(a, i)),
  ensureStaging: byId((k, a, i) => k.runtime.ensureStaging(i, a)),
  ensureWorkspaceSource: byId((k, a, i) => k.workspaces.sources.ensure(i, a)),
  ensurePersonalSource: byId((k, a, i) => k.workspaces.sources.ensurePersonal(i, a)),
  ensureChangeSource: byId((k, a, i) => k.workspaces.sources.ensureChange(i, a)),
  getPersonalCodingView: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.view(a, d.workspaceId, d.options),
  ),
  sendPersonalCodingPrompt: byIdIn(personalCodingPromptInput, (k, a, i, x) =>
    k.workspaces.personalCoding.prompt(a, i, x),
  ),
  replyPersonalCodingForm: byIdIn(personalCodingFormReplyInput, (k, a, i, x) =>
    k.workspaces.personalCoding.replyForm(a, i, x),
  ),
  stopPersonalCoding: p(pcView, (k, a, d) =>
    k.workspaces.personalCoding.stop(a, d.workspaceId, d.options),
  ),
  resetPersonalCoding: byId((k, a, i) => k.workspaces.personalCoding.reset(a, i)),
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
  endProjectPublication: byTwo((k, a, pid, i) => k.releases.end(a, pid, i)),
  exportReleaseProvenance: byTwo((k, a, pid, i) => k.releases.exportProvenance(a, pid, i)),
  getProjectSystemTopology: p(
    v(
      z.strictObject({
        projectId: z.uuid(),
        options: z.strictObject({ includeRepo: z.boolean().optional() }).optional(),
      }),
    ),
    (k, a, d) => k.systemTopology.snapshot(a, d.projectId, d.options),
  ),

  // Monitoring & Repository Mirrors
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
  createKnowledgePage: p(v(knowledgeCreateInput), (k, a, d) => k.knowledge.create(d, a)),
  saveKnowledgePage: byIdIn(knowledgeEditInput, (k, a, i, x) => k.knowledge.edit(i, x, a)),
  archiveKnowledgePage: byId(async (k, a, i) => {
    await k.knowledge.archive(i, a);
  }),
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
  setEpicRun: p(v(epicRunInput), (k, a, d) => k.epicRun.setEpicRun(a, d)),
  addPlanningTicketDependency: p(v(ticketDependencyInput), (k, a, d) =>
    k.planning.addTicketDependency(a, d),
  ),
  removePlanningTicketDependency: p(v(ticketDependencyInput), (k, a, d) =>
    k.planning.removeTicketDependency(a, d),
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
  deleteProject: byId((k, a, i) => k.setup.controller.deleteProject(a, i)),
  getGitImportHosts: p(empty, (k, a) => k.setup.controller.getImportHosts(a)),
  saveGitImportHosts: p(v(gitImportHostsSave), (k, a, d) =>
    k.setup.controller.saveImportHosts(a, d),
  ),
  probeImportRepository: p(v(projectImportProbeInput), (k, a, d) =>
    k.setup.controller.probeImport(a, d, k.signal),
  ),
  getProjectReadiness: byId((k, a, i) => k.setup.controller.readiness(a, i)),
  startProjectFactorySetup: byId((k, a, i) => k.setup.controller.startFactorySetup(a, i)),
  buildProjectWorkImage: byId((k, a, i) => k.setup.controller.buildWorkImage(a, i, k.signal)),
  openPersonalSandbox: p(
    v(z.strictObject({ locale: z.enum(["en", "de"]).optional() }).optional()),
    (k, a, d) => k.setup.controller.openPersonalSandbox(a, d?.locale ?? "en"),
  ),
  getPersonalSandboxPolicy: p(empty, (k, a) => k.setup.controller.getPersonalSandboxPolicy(a)),
  savePersonalSandboxPolicy: p(v(personalSandboxPolicy), (k, a, d) =>
    k.setup.controller.savePersonalSandboxPolicy(a, d),
  ),
  getUsage: p(
    v(z.strictObject({ projectId: z.uuid().nullable(), month: usageMonth.nullable().optional() })),
    (k, a, d) => k.usage.get(a, d.projectId, d.month ?? undefined),
  ),
  getPolicies: p(v(z.strictObject({ projectId: z.uuid().nullable() })), (k, a, d) =>
    k.usage.getPolicy(a, d.projectId),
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
  getPushNotificationConfig: p(empty, (k, a) => k.pushNotifications.getConfig(a)),
  subscribePushNotification: p(
    v(
      z.strictObject({
        endpoint: z.string().trim().min(1).max(2048),
        p256dh: z.string().trim().min(16).max(256),
        auth: z.string().trim().min(8).max(128),
        deviceLabel: z.string().trim().max(80).optional(),
      }),
    ),
    (k, a, d) => k.pushNotifications.subscribe(a, d),
  ),
  unsubscribePushNotification: p(
    v(
      z.strictObject({
        id: z.uuid().optional(),
        endpoint: z.string().trim().min(1).max(2048).optional(),
      }),
    ),
    (k, a, d) => k.pushNotifications.unsubscribe(a, d),
  ),
  sendTestPushNotification: p(
    v(
      z.strictObject({
        endpoint: z.string().trim().min(1).max(2048),
        locale: z.enum(["en", "de"]).optional(),
      }),
    ),
    (k, a, d) => k.pushNotifications.sendTest(a, d.endpoint, d.locale),
  ),
} as const;

export type KabiroProcedures = typeof kabiroProcedures;
export type KabiroProcedureName = keyof KabiroProcedures;
