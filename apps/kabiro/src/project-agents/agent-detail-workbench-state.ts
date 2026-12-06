import { createEffect, createMemo, createSignal, type Setter } from "solid-js";
import type { ProjectAgentChatMessage } from "#domain/project/agents";
import {
  compareProjectAgentPrompt,
  createProjectAgentEval,
  deleteProjectAgentEval,
  generateProjectAgentEvals,
  runProjectAgentEvals,
} from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import {
  buildChatThreads,
  errorText,
  hydrateThreadTurns,
  speakPreviewText,
  streamAgentChatTurn,
} from "./agent-detail-helpers";
import type { AgentDraftState } from "./agent-detail-state";
import type { AgentStudioChatTurn } from "./agent-studio-chat-pane";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import type { ParsedEvalCase } from "./format";

async function executeImportEvalBatch(
  props: AgentStudioDetailProps,
  draft: AgentDraftState,
  cases: readonly ParsedEvalCase[],
  onProgress: (done: number, total: number) => void,
): Promise<{ created: number; failed: number; error?: string }> {
  draft.setError("");
  let created = 0;
  let failed = 0;
  let firstError: string | undefined;
  try {
    const target = props.agent ?? (await props.onEnsureMaterialized());
    for (let i = 0; i < cases.length; i += 1) {
      const item = cases[i];
      if (!item) continue;
      try {
        await serverCall(
          createProjectAgentEval({
            data: [
              props.projectID,
              target.id,
              { name: item.name, prompt: item.prompt, expected: item.expected },
            ],
          }),
        );
        created += 1;
      } catch (cause) {
        failed += 1;
        if (!firstError) firstError = errorText(cause);
      }
      onProgress(i + 1, cases.length);
    }
    if (created > 0) await props.onChanged();
  } catch (cause) {
    failed = cases.length - created;
    firstError = errorText(cause);
  }
  if (firstError) draft.setError(firstError);
  return { created, failed, ...(firstError ? { error: firstError } : {}) };
}

async function runStreamedChatTurn(params: {
  props: AgentStudioDetailProps;
  draft: AgentDraftState;
  isPublished: () => boolean;
  compareMode: boolean;
  speakReplies: boolean;
  voiceActive: boolean;
  activeTid: string;
  message: string;
  history: readonly ProjectAgentChatMessage[];
  assistantTurnId: string;
  setTurns: Setter<AgentStudioChatTurn[]>;
  scrollChatBottom: () => void;
}) {
  const { props, draft, assistantTurnId, setTurns, scrollChatBottom } = params;
  const target = props.agent ?? (await props.onEnsureMaterialized());
  await draft.flushPendingAutosave();

  if (params.compareMode && props.repoAgent && !params.isPublished()) {
    const compared = await serverCall(
      compareProjectAgentPrompt({ data: [props.projectID, target.id, params.message] }),
    );
    setTurns((prev) =>
      prev.map((item) =>
        item.id === assistantTurnId
          ? {
              ...item,
              content: compared.draft.outputText,
              durationMs: compared.draft.durationMs,
              tokens: compared.draft.tokens ?? undefined,
              comparison: { published: compared.published, draft: compared.draft },
            }
          : item,
      ),
    );
    return;
  }

  await streamAgentChatTurn({
    projectID: props.projectID,
    agentID: target.id,
    threadId: params.activeTid,
    message: params.message,
    history: params.history,
    onDelta: (text) => {
      setTurns((prev) =>
        prev.map((item) =>
          item.id === assistantTurnId ? { ...item, content: `${item.content}${text}` } : item,
        ),
      );
      scrollChatBottom();
    },
    onStep: (step) =>
      setTurns((prev) =>
        prev.map((item) =>
          item.id === assistantTurnId ? { ...item, steps: [...(item.steps ?? []), step] } : item,
        ),
      ),
    onDone: (run) => {
      if (params.speakReplies && params.voiceActive) {
        speakPreviewText(run.outputText, draft.capabilities().voice?.language);
      }
      setTurns((prev) =>
        prev.map((item) =>
          item.id === assistantTurnId
            ? {
                ...item,
                id: run.id,
                content: run.outputText,
                durationMs: run.durationMs,
                tokens:
                  run.inputTokens !== null || run.outputTokens !== null
                    ? (run.inputTokens ?? 0) + (run.outputTokens ?? 0)
                    : undefined,
                steps: run.steps,
              }
            : item,
        ),
      );
    },
  });
  await props.onChanged();
}

function useEvalControls(props: AgentStudioDetailProps, draft: AgentDraftState) {
  const [evalFormOpen, setEvalFormOpen] = createSignal(false);
  const [evalName, setEvalName] = createSignal("");
  const [evalPrompt, setEvalPrompt] = createSignal("");
  const [evalExpected, setEvalExpected] = createSignal("");
  const [runningEvals, setRunningEvals] = createSignal(false);
  const [generatingEvals, setGeneratingEvals] = createSignal(false);

  async function addEval(event: Event) {
    event.preventDefault();
    if (!evalName().trim() || !evalPrompt().trim() || !evalExpected().trim()) return;
    draft.setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      await serverCall(
        createProjectAgentEval({
          data: [
            props.projectID,
            target.id,
            {
              name: evalName().trim(),
              prompt: evalPrompt().trim(),
              expected: evalExpected().trim(),
            },
          ],
        }),
      );
      setEvalName("");
      setEvalPrompt("");
      setEvalExpected("");
      setEvalFormOpen(false);
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    }
  }

  async function runEvals(evalID?: string) {
    if (runningEvals()) return;
    setRunningEvals(true);
    draft.setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      await draft.flushPendingAutosave();
      await serverCall(
        runProjectAgentEvals({
          data: evalID ? [props.projectID, target.id, evalID] : [props.projectID, target.id],
        }),
      );
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    } finally {
      setRunningEvals(false);
    }
  }

  async function generateEvals() {
    if (generatingEvals()) return;
    setGeneratingEvals(true);
    draft.setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      await draft.flushPendingAutosave();
      await serverCall(generateProjectAgentEvals({ data: [props.projectID, target.id] }));
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    } finally {
      setGeneratingEvals(false);
    }
  }

  async function removeEval(evalID: string) {
    draft.setError("");
    try {
      await serverCall(deleteProjectAgentEval({ data: [props.projectID, evalID] }));
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    }
  }

  return {
    evalFormOpen,
    setEvalFormOpen,
    evalName,
    setEvalName,
    evalPrompt,
    setEvalPrompt,
    evalExpected,
    setEvalExpected,
    runningEvals,
    generatingEvals,
    addEval,
    runEvals,
    generateEvals,
    removeEval,
    importEvalBatch: (
      cases: readonly ParsedEvalCase[],
      onProgress: (done: number, total: number) => void,
    ) => executeImportEvalBatch(props, draft, cases, onProgress),
  };
}

function createChatSender(deps: {
  props: AgentStudioDetailProps;
  draft: AgentDraftState;
  isPublished: () => boolean;
  chatInput: () => string;
  setChatInput: Setter<string>;
  sending: () => boolean;
  setSending: Setter<boolean>;
  threadId: () => string;
  setThreadId: Setter<string>;
  turns: () => AgentStudioChatTurn[];
  setTurns: Setter<AgentStudioChatTurn[]>;
  setReplayHintVisible: Setter<boolean>;
  compareMode: () => boolean;
  speakReplies: () => boolean;
  voiceActive: () => boolean;
  scrollChatBottom: () => void;
}) {
  return async function sendChat(event?: Event) {
    event?.preventDefault();
    const message = deps.chatInput().trim();
    if (!message || deps.sending()) return;
    deps.setSending(true);
    deps.draft.setError("");
    const activeTid = deps.threadId() || `thread-${crypto.randomUUID().slice(0, 8)}`;
    deps.setThreadId(activeTid);
    const history: ProjectAgentChatMessage[] = deps.turns().map((item) => ({
      role: item.role,
      content: item.content,
    }));
    const assistantTurnId = crypto.randomUUID();
    deps.setTurns((prev) => [
      ...prev,
      { id: crypto.randomUUID(), role: "user", content: message },
      { id: assistantTurnId, role: "assistant", content: "", steps: [] },
    ]);
    deps.setChatInput("");
    deps.setReplayHintVisible(false);
    deps.scrollChatBottom();

    try {
      await runStreamedChatTurn({
        props: deps.props,
        draft: deps.draft,
        isPublished: deps.isPublished,
        compareMode: deps.compareMode(),
        speakReplies: deps.speakReplies(),
        voiceActive: deps.voiceActive(),
        activeTid,
        message,
        history,
        assistantTurnId,
        setTurns: deps.setTurns,
        scrollChatBottom: deps.scrollChatBottom,
      });
    } catch (cause) {
      const msg = errorText(cause);
      deps.setTurns((prev) =>
        prev.map((item) => (item.id === assistantTurnId ? { ...item, error: msg } : item)),
      );
      deps.draft.setError(msg);
    } finally {
      deps.setSending(false);
      deps.scrollChatBottom();
    }
  };
}

export function useAgentWorkbenchState(
  props: AgentStudioDetailProps,
  draft: AgentDraftState,
  isPublished: () => boolean,
) {
  const [workbenchTab, setWorkbenchTab] = createSignal<"chat" | "evals">("chat");
  const [threadId, setThreadId] = createSignal("");
  const [turns, setTurns] = createSignal<AgentStudioChatTurn[]>([]);
  const [chatInput, setChatInput] = createSignal("");
  const [replayHintVisible, setReplayHintVisible] = createSignal(false);
  const [compareMode, setCompareMode] = createSignal(false);
  const [speakReplies, setSpeakReplies] = createSignal(false);
  const [sending, setSending] = createSignal(false);

  let chatScrollRef: HTMLDivElement | undefined;
  const scrollChatBottom = () => {
    queueMicrotask(() => {
      if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
    });
  };

  const agentChatRuns = createMemo(() => {
    const agentId = props.agent?.id;
    if (!agentId) return [];
    return props.runs
      .filter((r) => r.agentId === agentId && r.kind === "chat" && r.source !== "production")
      .slice()
      .reverse();
  });
  const chatThreads = createMemo(() => buildChatThreads(agentChatRuns()));

  function loadThreadTurns(tid: string) {
    setThreadId(tid);
    setTurns(hydrateThreadTurns(agentChatRuns(), tid));
  }

  createEffect(
    () => props.activeOptionKey,
    () => {
      const first = chatThreads()[0];
      if (first) loadThreadTurns(first.id);
      else {
        setThreadId(`thread-${crypto.randomUUID().slice(0, 8)}`);
        setTurns([]);
      }
    },
  );

  createEffect(
    () => props.replayPrompt?.id,
    (replayId) => {
      if (!replayId || !props.replayPrompt?.text) return;
      setWorkbenchTab("chat");
      setThreadId(`thread-${crypto.randomUUID().slice(0, 8)}`);
      setTurns([]);
      setChatInput(props.replayPrompt.text);
      setReplayHintVisible(true);
    },
  );

  const voiceActive = () =>
    Boolean(draft.capabilities().voice && draft.capabilities().voice?.mode !== "off");

  const sendChat = createChatSender({
    props,
    draft,
    isPublished,
    chatInput,
    setChatInput,
    sending,
    setSending,
    threadId,
    setThreadId,
    turns,
    setTurns,
    setReplayHintVisible,
    compareMode,
    speakReplies,
    voiceActive,
    scrollChatBottom,
  });

  return {
    workbenchTab,
    setWorkbenchTab,
    threadId,
    setThreadId,
    turns,
    setTurns,
    chatInput,
    setChatInput,
    replayHintVisible,
    setReplayHintVisible,
    compareMode,
    setCompareMode,
    speakReplies,
    setSpeakReplies,
    sending,
    chatThreads,
    loadThreadTurns,
    voiceActive,
    sendChat,
    setChatScrollRef: (el: HTMLDivElement) => {
      chatScrollRef = el;
    },
    ...useEvalControls(props, draft),
  };
}
