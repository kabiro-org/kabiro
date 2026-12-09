import { createEffect, createMemo, createSignal, type Setter } from "solid-js";
import type { ProjectAgentChatMessage } from "#domain/project-agents";
import {
  compareProjectAgentPrompt,
  createProjectAgentEval,
  deleteProjectAgentEval,
  generateProjectAgentEvals,
  runProjectAgentEvals,
} from "../../platform/server-functions/project-agents";
import { serverCall } from "../../platform/server-functions/result";
import {
  buildChatThreads,
  errorText,
  hydrateThreadTurns,
  newChatThreadId,
  runGuardedAction,
  speakPreviewText,
  streamAgentChatTurn,
  totalRunTokens,
} from "./agent-detail-helpers";
import type { AgentDraftState } from "./agent-detail-state";
import type { AgentStudioChatTurn } from "./agent-studio-chat-pane";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import type { ParsedEvalCase } from "./format";

function patchTurn(
  setTurns: Setter<AgentStudioChatTurn[]>,
  turnId: string,
  update: (item: AgentStudioChatTurn) => AgentStudioChatTurn,
) {
  setTurns((prev) => prev.map((item) => (item.id === turnId ? update(item) : item)));
}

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
        await serverCall(createProjectAgentEval({ data: [props.projectID, target.id, item] }));
        created += 1;
      } catch (cause) {
        failed += 1;
        firstError ??= errorText(cause);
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
  const [evalFormOpen, setEvalFormOpen] = createSignal(false);
  const [evalName, setEvalName] = createSignal("");
  const [evalPrompt, setEvalPrompt] = createSignal("");
  const [evalExpected, setEvalExpected] = createSignal("");
  const [runningEvals, setRunningEvals] = createSignal(false);
  const [generatingEvals, setGeneratingEvals] = createSignal(false);

  const ensureAndFlush = async () => {
    const target = props.agent ?? (await props.onEnsureMaterialized());
    await draft.flushPendingAutosave();
    return target;
  };

  let chatScrollRef: HTMLDivElement | undefined;
  const scrollChatBottom = () => {
    queueMicrotask(() => {
      if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
    });
  };

  const agentChatRuns = createMemo(() => {
    const agentId = props.agent?.id;
    return agentId
      ? props.runs
          .filter((r) => r.agentId === agentId && r.kind === "chat" && r.source !== "production")
          .slice()
          .reverse()
      : [];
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
        setThreadId(newChatThreadId());
        setTurns([]);
      }
    },
  );

  createEffect(
    () => props.replayPrompt?.id,
    (replayId) => {
      if (!replayId || !props.replayPrompt?.text) return;
      setWorkbenchTab("chat");
      setThreadId(newChatThreadId());
      setTurns([]);
      setChatInput(props.replayPrompt.text);
      setReplayHintVisible(true);
    },
  );

  const voiceActive = () =>
    Boolean(draft.capabilities().voice && draft.capabilities().voice?.mode !== "off");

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

  async function sendChat(event?: Event) {
    event?.preventDefault();
    const message = chatInput().trim();
    if (!message || sending()) return;
    setSending(true);
    draft.setError("");
    const activeTid = threadId() || newChatThreadId();
    setThreadId(activeTid);
    const history: ProjectAgentChatMessage[] = turns().map((item) => ({
      role: item.role,
      content: item.content,
    }));
    const assistantTurnId = crypto.randomUUID();
    setTurns((prev) => [
      ...prev,
      { id: crypto.randomUUID(), role: "user", content: message },
      { id: assistantTurnId, role: "assistant", content: "", steps: [] },
    ]);
    setChatInput("");
    setReplayHintVisible(false);
    scrollChatBottom();

    try {
      const target = await ensureAndFlush();
      if (compareMode() && props.repoAgent && !isPublished()) {
        const compared = await serverCall(
          compareProjectAgentPrompt({ data: [props.projectID, target.id, message] }),
        );
        patchTurn(setTurns, assistantTurnId, (item) => ({
          ...item,
          content: compared.draft.outputText,
          durationMs: compared.draft.durationMs,
          tokens: compared.draft.tokens ?? undefined,
          comparison: { published: compared.published, draft: compared.draft },
        }));
      } else {
        await streamAgentChatTurn({
          projectID: props.projectID,
          agentID: target.id,
          threadId: activeTid,
          message,
          history,
          onDelta: (text) => {
            patchTurn(setTurns, assistantTurnId, (item) => ({
              ...item,
              content: `${item.content}${text}`,
            }));
            scrollChatBottom();
          },
          onStep: (step) =>
            patchTurn(setTurns, assistantTurnId, (item) => ({
              ...item,
              steps: [...(item.steps ?? []), step],
            })),
          onDone: (run) => {
            if (speakReplies() && voiceActive()) {
              speakPreviewText(run.outputText, draft.capabilities().voice?.language);
            }
            patchTurn(setTurns, assistantTurnId, (item) => ({
              ...item,
              id: run.id,
              content: run.outputText,
              durationMs: run.durationMs,
              tokens: totalRunTokens(run.inputTokens, run.outputTokens),
              steps: run.steps,
            }));
          },
        });
        await props.onChanged();
      }
    } catch (cause) {
      const msg = errorText(cause);
      patchTurn(setTurns, assistantTurnId, (item) => ({ ...item, error: msg }));
      draft.setError(msg);
    } finally {
      setSending(false);
      scrollChatBottom();
    }
  }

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
    runEvals: (evalID?: string) =>
      runGuardedAction(runningEvals, setRunningEvals, draft.setError, async () => {
        const target = await ensureAndFlush();
        await serverCall(
          runProjectAgentEvals({
            data: evalID ? [props.projectID, target.id, evalID] : [props.projectID, target.id],
          }),
        );
        await props.onChanged();
      }),
    generateEvals: () =>
      runGuardedAction(generatingEvals, setGeneratingEvals, draft.setError, async () => {
        const target = await ensureAndFlush();
        await serverCall(generateProjectAgentEvals({ data: [props.projectID, target.id] }));
        await props.onChanged();
      }),
    async removeEval(evalID: string) {
      draft.setError("");
      try {
        await serverCall(deleteProjectAgentEval({ data: [props.projectID, evalID] }));
        await props.onChanged();
      } catch (cause) {
        draft.setError(errorText(cause));
      }
    },
    importEvalBatch: (
      cases: readonly ParsedEvalCase[],
      onProgress: (done: number, total: number) => void,
    ) => executeImportEvalBatch(props, draft, cases, onProgress),
  };
}
