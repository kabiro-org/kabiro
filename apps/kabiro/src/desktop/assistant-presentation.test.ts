import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { AgentView } from "../agent/contracts";
import type { ConversationView } from "../project-agent/contracts";
import { createAssistantPresentation } from "./assistant-presentation";

function makeChange(ticketId: string, id: string = crypto.randomUUID()) {
  return {
    id,
    projectId: "proj-1",
    ticketId,
    branchName: `ticket/${ticketId.slice(0, 6)}`,
    baseSha: "a".repeat(40),
    state: "active",
    branchState: "ready",
    runtimeState: "ready",
  };
}

function makeAgentView(messages: AgentView["messages"] = []): AgentView {
  return {
    state: "waiting",
    messages,
    admittedMessages: [],
    messagesAvailable: true,
    sessionAvailable: true,
    runtimeConnected: true,
    runtimeState: "ready",
    stopPending: false,
    stopId: null,
  };
}

function evaluateScenario(input: {
  selectedTicketID: string | undefined;
  assistantTicketID: string | undefined;
  changeTicketID: string;
}) {
  const changeID = "00000000-0000-4000-8000-0000000000bb";
  const changeB = makeChange(input.changeTicketID, changeID);
  const agent = makeAgentView([
    {
      id: "msg-1",
      role: "assistant",
      text: "Implemented warm palette tokens.",
      at: 1_700_000_000_000,
    },
  ]);
  const conversation = {
    id: "conv-b",
    projectId: "proj-1",
    ticketId: input.assistantTicketID ?? null,
    mode: input.assistantTicketID === input.changeTicketID ? "build" : "plan",
    version: 1,
    entries: [],
    contexts: [],
    isActiveCoding: input.assistantTicketID === input.changeTicketID,
    activeCodingContextId: null,
    contextId: null,
    turn: null,
  } as unknown as ConversationView;

  return createRoot((dispose) => {
    try {
      const [selectedTicketID] = createSignal(input.selectedTicketID);
      const [observedAgentChangeID] = createSignal<string | undefined>(changeB.id);
      const [implementationPreparation] = createSignal<undefined>(undefined);
      const [selectedProjectID] = createSignal<string | undefined>("proj-1");
      const [correctionTarget] = createSignal<string | undefined>(undefined);
      const [pendingInterviewAnswer] = createSignal<undefined>(undefined);
      const [agentOpen] = createSignal(true);
      const [codingWriter] = createSignal<undefined>(undefined);
      const presentation = createAssistantPresentation({
        selectedTicketID,
        changeFor: (id) => (id === input.changeTicketID ? changeB : undefined),
        observedAgentChangeID,
        implementationPreparation,
        selectedProjectID,
        assistantTicketID: () => input.assistantTicketID,
        detail: () => undefined,
        canDevelopProject: () => true,
        conversation: () => conversation,
        correctionTarget,
        workspaceView: () => (input.selectedTicketID ? "ticket" : undefined),
        activeWorkspaceTab: () => undefined,
        pendingInterviewAnswer,
        assistantKey: () => `proj-1:${input.assistantTicketID ?? "none"}:original`,
        clarificationPaused: () => false,
        assistantPending: () => false,
        clarificationOrigins: new Set(),
        agentOpen,
        agent: () => agent,
        codingWriter,
        agentCommandScope: (kind, id) => `${kind}:${id ?? "none"}`,
        messageDrafts: new Map(),
        userID: "user-1",
        agentCommandIds: {
          forInput: () => "cmd-1",
          latest: () => undefined,
          forget: () => false,
        },
      });
      return {
        selectedChangeID: presentation.selectedChange()?.id,
        threadChangeID: presentation.threadChange()?.id,
        conversationMode: presentation.conversationMode(),
        agentViewLoaded: presentation.agentViewLoaded(),
        agentCanRun: presentation.agentCanRun(),
        canPromptBuild: presentation.canPromptBuild(),
        visibleCount: presentation.visibleConversation().length,
      };
    } finally {
      dispose();
    }
  });
}

describe("assistant-presentation decoupled threadChange vs selectedChange", () => {
  const ticketA = "00000000-0000-4000-8000-00000000000a";
  const ticketB = "00000000-0000-4000-8000-00000000000b";
  const changeBId = "00000000-0000-4000-8000-0000000000bb";

  test("drilling into a Build ticket thread from Home activates Build mode and live agent messages", () => {
    expect(
      evaluateScenario({
        selectedTicketID: undefined,
        assistantTicketID: ticketB,
        changeTicketID: ticketB,
      }),
    ).toEqual({
      selectedChangeID: undefined,
      threadChangeID: changeBId,
      conversationMode: "build",
      agentViewLoaded: true,
      agentCanRun: true,
      canPromptBuild: true,
      visibleCount: 1,
    });
  });

  test("viewing Ticket A (no Change) while Chat stays on Build Ticket B preserves Build messages", () => {
    expect(
      evaluateScenario({
        selectedTicketID: ticketA,
        assistantTicketID: ticketB,
        changeTicketID: ticketB,
      }),
    ).toEqual({
      selectedChangeID: undefined,
      threadChangeID: changeBId,
      conversationMode: "build",
      agentViewLoaded: true,
      agentCanRun: true,
      canPromptBuild: true,
      visibleCount: 1,
    });
  });

  test("viewing Build Ticket B while Chat stays in Main Orchestrator keeps Orchestrator clean in plan mode", () => {
    expect(
      evaluateScenario({
        selectedTicketID: ticketB,
        assistantTicketID: undefined,
        changeTicketID: ticketB,
      }),
    ).toEqual({
      selectedChangeID: changeBId,
      threadChangeID: undefined,
      conversationMode: "plan",
      agentViewLoaded: true,
      agentCanRun: false,
      canPromptBuild: false,
      visibleCount: 0,
    });
  });
});
