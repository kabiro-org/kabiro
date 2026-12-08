import type { Accessor, Setter, SourceAccessor } from "solid-js";
import type { ConversationMode } from "#domain/conversation/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import type { createAgentCommandIds } from "./agent-command-ids";
import { readAttachmentContent } from "../../planning/attachments/composer";
import type { Change } from "../../coding/change/contracts";
import { t } from "../i18n/client";
import type { ConversationView } from "../../agents/project-agent/contracts";
import {
  getAgentView,
  requestCodingChanges,
  sendCodingPrompt,
  startCoding,
  stopCoding,
} from "../../platform/server-functions/agent";
import { serverCall } from "../../platform/server-functions/result";
import type { DesktopMutation } from "./contracts";
import {
  clearProvisionalUserMessage as clearActiveProvisionalUserMessage,
  markProvisionalUserMessageFailed as markActiveProvisionalUserMessageFailed,
  type ProvisionalUserMessage,
  publishProvisionalUserMessage as publishActiveProvisionalUserMessage,
} from "./conversation-state";

interface CodingCommandsDependencies {
  assistantContextLoading: () => boolean;
  selectedChange: Accessor<Change | undefined>;
  assistantKey: () => string;
  agentCommandScope: (
    kind: string,
    identity?: string | null | undefined,
    projectID?: string | undefined,
  ) => string;
  mutate: DesktopMutation;
  agentCommandIds: ReturnType<typeof createAgentCommandIds>;
  conversation: Accessor<ConversationView | undefined>;
  acknowledgeCommand: (scope: string, ...commandIds: string[]) => void;
  codingWriterBlocked: () => boolean;
  setError: Setter<string>;
  agent: Accessor<AgentView>;
  chosenCodingReasoning: () => "max" | "medium" | "high" | "xhigh" | undefined;
  publishAgentView: (
    changeID: string,
    view: AgentView,
    read?: ReturnType<() => { revision: number; read: number }>,
    historyRequested?: boolean,
  ) => void;
  refreshLifecycleState: () => Promise<void>;
  conversationMode: () => ConversationMode;
  agentReadFence: {
    beginRead: () => { revision: number; read: number };
    current: (token: { revision: number; read: number }) => boolean;
    commandPublished: () => void;
  };
  historicalCoding: () => boolean;
  correctionTarget: SourceAccessor<string | undefined>;
  publishProvisionalUserMessage?: (scope: string, message: ProvisionalUserMessage) => void;
  markProvisionalUserMessageFailed?: (scope: string, commandId: string) => void;
  clearProvisionalUserMessage?: (scope: string, commandId: string) => void;
}

export function createCodingCommands(dependencies: CodingCommandsDependencies) {
  function buildTargetCurrent(changeID: string, contextKey: string) {
    return (
      dependencies.selectedChange()?.id === changeID &&
      dependencies.assistantKey() === contextKey &&
      dependencies.conversationMode() === "build" &&
      !dependencies.historicalCoding()
    );
  }

  async function startAgent() {
    if (dependencies.assistantContextLoading()) return;
    const change = dependencies.selectedChange();
    if (!change) return;
    if (dependencies.codingWriterBlocked()) {
      dependencies.setError(t("desktop.errWriterBlockedStart"));
      return;
    }
    const scope = dependencies.agentCommandScope("change-start", change.id);
    const targetKey = dependencies.assistantKey();
    await dependencies.mutate(async () => {
      if (!buildTargetCurrent(change.id, targetKey)) return;
      const codingReasoning = dependencies.agent().turn
        ? undefined
        : dependencies.chosenCodingReasoning();
      const contextId = dependencies.conversation()?.contextId;
      const input = {
        ...(codingReasoning ? { codingReasoning } : {}),
        ...(contextId ? { contextId } : {}),
      };
      const commandId = dependencies.agentCommandIds.forInput(
        scope,
        codingReasoning ? JSON.stringify({ changeID: change.id, ...input }) : change.id,
      );
      const value = await serverCall(startCoding({ data: [change.id, { commandId, ...input }] }));
      dependencies.acknowledgeCommand(scope, commandId);
      if (dependencies.selectedChange()?.id === change.id)
        dependencies.publishAgentView(change.id, value);
      await dependencies.refreshLifecycleState();
    });
  }

  async function stopAgent() {
    const change = dependencies.selectedChange();
    if (!change) return;
    await dependencies.mutate(async () => {
      const value = await serverCall(stopCoding({ data: [change.id] }));
      if (dependencies.selectedChange()?.id === change.id)
        dependencies.publishAgentView(change.id, value);
    });
  }

  async function checkStopStatus() {
    const change = dependencies.selectedChange();
    if (!change) return;
    const read = dependencies.agentReadFence.beginRead();
    await dependencies.mutate(async () => {
      const value = await serverCall(getAgentView({ data: [change.id] }));
      if (dependencies.selectedChange()?.id === change.id)
        dependencies.publishAgentView(change.id, value, read);
    });
  }

  function promptTargetStillActive(changeID: string, targetKey: string) {
    return (
      dependencies.selectedChange()?.id === changeID && dependencies.assistantKey() === targetKey
    );
  }

  function resetSubmittedMessage(form: HTMLFormElement, text: string) {
    // Pending disables the composer, so FormData omits its submitted value.
    const input = form.elements.namedItem("message") as HTMLTextAreaElement | null;
    if (input && readAttachmentContent(input).trim() === text) form.reset();
  }

  async function executePromptMutation(
    change: Change,
    form: HTMLFormElement,
    text: string,
    scope: string,
    contextId: string | undefined,
    targetKey: string,
  ) {
    if (!buildTargetCurrent(change.id, targetKey)) return;
    const publishProvisionalUser =
      dependencies.publishProvisionalUserMessage ?? publishActiveProvisionalUserMessage;
    const markProvisionalUserFailed =
      dependencies.markProvisionalUserMessageFailed ?? markActiveProvisionalUserMessageFailed;
    const clearProvisionalUser =
      dependencies.clearProvisionalUserMessage ?? clearActiveProvisionalUserMessage;
    const commandId = dependencies.agentCommandIds.forInput(
      scope,
      JSON.stringify({ changeID: change.id, text }),
      text,
    );
    publishProvisionalUser(targetKey, {
      commandId,
      text,
      createdAt: new Date().toISOString(),
      state: "sending",
    });
    const send =
      dependencies.correctionTarget() === change.id ? requestCodingChanges : sendCodingPrompt;
    let value: AgentView;
    try {
      value = await serverCall(
        send({
          data: [change.id, { commandId, text, ...(contextId ? { contextId } : {}) }],
        }),
      );
    } catch (cause) {
      if (promptTargetStillActive(change.id, targetKey)) {
        markProvisionalUserFailed(targetKey, commandId);
      } else {
        clearProvisionalUser(targetKey, commandId);
      }
      throw cause;
    }
    dependencies.acknowledgeCommand(scope, commandId);
    clearProvisionalUser(targetKey, commandId);
    if (promptTargetStillActive(change.id, targetKey)) {
      dependencies.publishAgentView(change.id, value);
      resetSubmittedMessage(form, text);
    }
  }

  async function promptAgent(event: SubmitEvent) {
    event.preventDefault();
    if (dependencies.assistantContextLoading()) return;
    const change = dependencies.selectedChange();
    if (!change) return;
    if (dependencies.codingWriterBlocked()) {
      dependencies.setError(t("desktop.errWriterBlockedSend"));
      return;
    }
    const form = event.currentTarget as HTMLFormElement;
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    const text = input ? readAttachmentContent(input).trim() : "";
    if (!text) return;
    const scope = dependencies.agentCommandScope("change-prompt", change.id);
    const contextId = dependencies.conversation()?.contextId ?? undefined;
    const targetKey = dependencies.assistantKey();
    await dependencies.mutate(() =>
      executePromptMutation(change, form, text, scope, contextId, targetKey),
    );
  }

  return {
    startAgent,
    stopAgent,
    checkStopStatus,
    promptAgent,
  };
}
