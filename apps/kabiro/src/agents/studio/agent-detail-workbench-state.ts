import {
  createContext,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  untrack,
  useContext,
} from "solid-js";
import type {
  AgentEvalView,
  ContentWriteOutcome,
  ProjectAgentChatMessage,
  StudioEvalUpsert,
} from "#domain/project-agents";
import { createChangeEffect } from "../../app/realtime/reads";
import { createDuplexAudioEngine, type DuplexAudioEngine } from "../../integrations/voice/client";
import {
  compareProjectAgentPrompt,
  deleteProjectAgentEval,
  deleteProjectAgentKnowledge,
  runProjectAgentEvals,
  runProjectAgentRepoEvalSuite,
  saveProjectAgentInstructions,
  uploadProjectAgentKnowledge,
  upsertProjectAgentEval,
  upsertProjectAgentEvalBatch,
} from "../../platform/server-functions/agents";
import {
  buildChatThreads,
  errorText,
  fileToBase64,
  hydrateThreadTurns,
  newChatThreadId,
  runGuardedAction,
  streamAgentChatTurn,
  totalRunTokens,
} from "./agent-detail-helpers";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import type { AgentStudioChatTurn } from "./agent-studio-chat-pane";

type LiveVoiceAudioEvents = {
  onMicPcmBase64?: ((base64: string, rms: number) => void) | undefined;
  onPlaybackIdle?: (() => void) | undefined;
  onAudioBlocked?: ((blocked: boolean) => void) | undefined;
  onTrackEnded?: (() => void) | undefined;
};

export type DetailTab = "configure" | "chat" | "quality";
export type QualitySubTab = "evals" | "traces";

export function useAgentInstructionsState(props: AgentStudioDetailProps) {
  const [instructions, setInstructions] = createSignal(() => props.agent.instructions);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal(() => {
    void props.agent.slug;
    return "";
  });
  const [lastOutcome, setLastOutcome] = createSignal<ContentWriteOutcome | null>(() => {
    void props.agent.slug;
    return null;
  });

  const dirty = () => instructions().trim() !== props.agent.instructions.trim();

  async function save() {
    if (!dirty() || saving() || !props.agent.instructionsPath) return;
    await runGuardedAction(saving, setSaving, setError, async () => {
      const outcome = await saveProjectAgentInstructions({
        data: [props.projectID, props.agent.slug, { instructions: instructions() }],
      });
      setLastOutcome(outcome);
      await props.onChanged();
    });
  }

  return {
    instructions,
    setInstructions,
    dirty,
    saving,
    error,
    setError,
    lastOutcome,
    setLastOutcome,
    reset: () => {
      setInstructions(props.agent.instructions);
      setError("");
    },
    save,
  };
}

export type AgentInstructionsState = ReturnType<typeof useAgentInstructionsState>;

export function useAgentContentActions(
  props: AgentStudioDetailProps,
  instr: AgentInstructionsState,
) {
  const [uploading, setUploading] = createSignal(false);

  return {
    uploading,
    handleFileUpload: (file: File | undefined) =>
      file
        ? runGuardedAction(uploading, setUploading, instr.setError, async () => {
            const outcome = await uploadProjectAgentKnowledge({
              data: [
                props.projectID,
                props.agent.slug,
                {
                  fileName: file.name,
                  mediaType: file.type || "application/octet-stream",
                  base64: await fileToBase64(file),
                },
              ],
            });
            instr.setLastOutcome(outcome);
            await props.onChanged();
          })
        : Promise.resolve(),
    removeKnowledge: async (docPath: string) => {
      instr.setError("");
      try {
        const outcome = await deleteProjectAgentKnowledge({
          data: [props.projectID, props.agent.slug, docPath],
        });
        instr.setLastOutcome(outcome);
        await props.onChanged();
      } catch (cause) {
        instr.setError(errorText(cause));
      }
    },
  };
}

export function useAgentWorkbenchState(
  props: AgentStudioDetailProps,
  instr: AgentInstructionsState,
) {
  const [workbenchTab, setWorkbenchTab] = createSignal<DetailTab>("configure");
  const [qualitySubTab, setQualitySubTab] = createSignal<QualitySubTab>("evals");
  const agentChatRuns = createMemo(() =>
    props.runs
      .filter(
        (r) => r.agentSlug === props.agent.slug && r.kind === "chat" && r.source !== "production",
      )
      .slice()
      .reverse(),
  );
  const initialRuns = untrack(() => agentChatRuns());
  const initialThread = buildChatThreads(initialRuns)[0];
  const [threadId, setThreadId] = createSignal(initialThread?.id ?? newChatThreadId());
  const [turns, setTurns] = createStore<AgentStudioChatTurn[]>(
    initialThread ? hydrateThreadTurns(initialRuns, initialThread.id) : [],
  );
  const [chatInput, setChatInput] = createSignal("");
  const [replayHintVisible, setReplayHintVisible] = createSignal(false);
  const [compareMode, setCompareMode] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [runningEvals, setRunningEvals] = createSignal(false);
  const [runningRepoSuite, setRunningRepoSuite] = createSignal(false);
  const [startingLiveVoice, setStartingLiveVoice] = createSignal(false);
  const [liveVoiceSession, setLiveVoiceSession] = createSignal<{
    wsUrl: string;
    audio: DuplexAudioEngine;
    onAudioEvent: LiveVoiceAudioEvents;
  } | null>(null);

  let chatScrollRef: HTMLDivElement | undefined;
  let liveVoiceGeneration = 0;
  let pendingLiveAudio: DuplexAudioEngine | undefined;

  const scrollChatBottom = () =>
    queueMicrotask(() => {
      if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
    });

  const closeLiveVoice = () => {
    liveVoiceGeneration += 1;
    setStartingLiveVoice(false);
    pendingLiveAudio?.destroy();
    pendingLiveAudio = undefined;
    const current = liveVoiceSession();
    if (!current) return;
    setLiveVoiceSession(null);
    current.audio.destroy();
  };
  onCleanup(closeLiveVoice);

  const chatThreads = createMemo(() => buildChatThreads(agentChatRuns()));
  const patchTurn = (turnId: string, update: (item: AgentStudioChatTurn) => void) =>
    setTurns((list) => {
      const target = list.find((item) => item.id === turnId);
      if (target) update(target);
    });
  const loadThreadTurns = (tid: string) => {
    setThreadId(tid);
    setTurns(() => hydrateThreadTurns(agentChatRuns(), tid));
  };

  createChangeEffect(
    () => props.replayPrompt?.id,
    (replayId) => {
      if (!replayId || !props.replayPrompt?.text) return;
      setWorkbenchTab("chat");
      setThreadId(newChatThreadId());
      setTurns(() => []);
      setChatInput(props.replayPrompt.text);
      setReplayHintVisible(true);
    },
  );

  const hasVoiceAdapter = () =>
    props.agent.runtime?.kind === "http" && Boolean(props.agent.runtime.voiceWsPath);
  const voiceReady = () => hasVoiceAdapter() && props.workspaceAwake;

  async function startLiveVoice() {
    if (!voiceReady() || startingLiveVoice() || liveVoiceSession()) return;
    closeLiveVoice();
    const gen = liveVoiceGeneration;
    setStartingLiveVoice(true);
    instr.setError("");
    const onAudioEvent: LiveVoiceAudioEvents = {};
    const audio = createDuplexAudioEngine({
      onMicPcmBase64: (b64, rms) => onAudioEvent.onMicPcmBase64?.(b64, rms),
      onPlaybackIdle: () => onAudioEvent.onPlaybackIdle?.(),
      onAudioBlocked: (blocked) => onAudioEvent.onAudioBlocked?.(blocked),
      onTrackEnded: () => onAudioEvent.onTrackEnded?.(),
    });
    pendingLiveAudio = audio;
    try {
      if (gen !== liveVoiceGeneration || workbenchTab() !== "chat" || !voiceReady()) {
        if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
        audio.destroy();
        return;
      }
      pendingLiveAudio = undefined;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      setLiveVoiceSession({
        wsUrl: `${proto}//${window.location.host}/api/project-agents/${encodeURIComponent(props.projectID)}/agents/${encodeURIComponent(props.agent.slug)}/voice/live`,
        audio,
        onAudioEvent,
      });
    } catch (cause) {
      if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
      audio.destroy();
      if (gen === liveVoiceGeneration) instr.setError(errorText(cause));
    } finally {
      if (gen === liveVoiceGeneration) setStartingLiveVoice(false);
    }
  }

  async function sendChat(event?: Event) {
    event?.preventDefault();
    const message = chatInput().trim();
    if (!message || sending()) return;
    setSending(true);
    instr.setError("");
    const activeTid = threadId() || newChatThreadId();
    setThreadId(activeTid);
    const history: ProjectAgentChatMessage[] = turns.map(({ role, content }) => ({
      role,
      content,
    }));
    const assistantTurnId = crypto.randomUUID();
    setTurns((list) => {
      list.push(
        { id: crypto.randomUUID(), role: "user", content: message },
        { id: assistantTurnId, role: "assistant", content: "", steps: [] },
      );
    });
    setChatInput("");
    setReplayHintVisible(false);
    scrollChatBottom();
    try {
      if (compareMode() && props.agent.hasWorkspaceChanges) {
        const compared = await compareProjectAgentPrompt({
          data: [props.projectID, props.agent.slug, message],
        });
        patchTurn(assistantTurnId, (item) => {
          item.content = compared.draft.outputText;
          item.durationMs = compared.draft.durationMs;
          item.tokens = compared.draft.tokens ?? undefined;
          item.comparison = { published: compared.published, draft: compared.draft };
        });
      } else {
        await streamAgentChatTurn({
          projectID: props.projectID,
          agentSlug: props.agent.slug,
          threadId: activeTid,
          message,
          history,
          onDelta: (text) => {
            patchTurn(assistantTurnId, (item) => {
              item.content += text;
            });
            scrollChatBottom();
          },
          onStep: (step) =>
            patchTurn(assistantTurnId, (item) => {
              if (!item.steps) item.steps = [step];
              else item.steps.push(step);
            }),
          onDone: (run) => {
            patchTurn(assistantTurnId, (item) => {
              item.id = run.id;
              item.content = run.outputText;
              item.durationMs = run.durationMs;
              item.tokens = totalRunTokens(run.inputTokens, run.outputTokens);
              item.steps = run.steps;
            });
          },
        });
        await props.onChanged();
      }
    } catch (cause) {
      const msg = errorText(cause);
      patchTurn(assistantTurnId, (item) => {
        item.error = msg;
      });
      instr.setError(msg);
    } finally {
      setSending(false);
      scrollChatBottom();
    }
  }

  return {
    workbenchTab,
    setWorkbenchTab: (next: DetailTab) => {
      if (next !== "chat") closeLiveVoice();
      setWorkbenchTab(next);
    },
    qualitySubTab,
    setQualitySubTab,
    threadId,
    turns,
    resetChat: () => {
      setThreadId(newChatThreadId());
      setTurns(() => []);
    },
    chatInput,
    setChatInput,
    replayHintVisible,
    setReplayHintVisible,
    compareMode,
    setCompareMode,
    sending,
    chatThreads,
    loadThreadTurns,
    hasVoiceAdapter,
    voiceReady,
    startingLiveVoice,
    liveVoiceSession,
    closeLiveVoice,
    startLiveVoice,
    commitLiveVoiceTurn(turn: { userText: string; assistantText: string }) {
      setTurns((list) => {
        if (turn.userText)
          list.push({ id: crypto.randomUUID(), role: "user", content: turn.userText });
        if (turn.assistantText) {
          list.push({ id: crypto.randomUUID(), role: "assistant", content: turn.assistantText });
        }
      });
      scrollChatBottom();
    },
    sendChat,
    setChatScrollRef: (el: HTMLDivElement) => {
      chatScrollRef = el;
    },
    runningEvals,
    runningRepoSuite,
    upsertEval: async (item: StudioEvalUpsert) => {
      instr.setError("");
      try {
        const outcome = await upsertProjectAgentEval({
          data: [props.projectID, props.agent.slug, item],
        });
        instr.setLastOutcome(outcome);
        await props.onChanged();
        return true;
      } catch (cause) {
        instr.setError(errorText(cause));
        return false;
      }
    },
    runEvals: (evalKey?: string) =>
      runGuardedAction(runningEvals, setRunningEvals, instr.setError, async () => {
        await runProjectAgentEvals({
          data: evalKey
            ? [props.projectID, props.agent.slug, evalKey]
            : [props.projectID, props.agent.slug],
        });
        await props.onChanged();
      }),
    runRepoEvalSuite: () =>
      runGuardedAction(runningRepoSuite, setRunningRepoSuite, instr.setError, async () => {
        await runProjectAgentRepoEvalSuite({ data: [props.projectID, props.agent.slug] });
        await props.onChanged();
      }),
    removeEval: async (evalKey: string) => {
      instr.setError("");
      try {
        const outcome = await deleteProjectAgentEval({
          data: [props.projectID, props.agent.slug, evalKey],
        });
        instr.setLastOutcome(outcome);
        await props.onChanged();
      } catch (cause) {
        instr.setError(errorText(cause));
      }
    },
    async importEvalBatch(
      cases: readonly StudioEvalUpsert[],
      onProgress: (done: number, total: number) => void,
    ): Promise<{ created: number; failed: number; error?: string }> {
      instr.setError("");
      if (cases.length === 0) return { created: 0, failed: 0 };
      onProgress(0, cases.length);
      try {
        const outcome = await upsertProjectAgentEvalBatch({
          data: [props.projectID, props.agent.slug, [...cases]],
        });
        instr.setLastOutcome(outcome);
        onProgress(cases.length, cases.length);
        await props.onChanged();
        return { created: outcome.count, failed: 0 };
      } catch (cause) {
        const message = errorText(cause);
        instr.setError(message);
        return { created: 0, failed: cases.length, error: message };
      }
    },
  };
}

export interface AgentDetailContextValue {
  readonly detail: AgentStudioDetailProps;
  readonly instr: AgentInstructionsState;
  readonly contentActions: ReturnType<typeof useAgentContentActions>;
  readonly wb: ReturnType<typeof useAgentWorkbenchState>;
  readonly agentEvals: () => readonly AgentEvalView[];
  readonly activeModelLabel: () => string;
  readonly modelMismatch: () => string | undefined;
  readonly onGenerateEvals: () => void;
}

export const AgentDetailContext = createContext<AgentDetailContextValue>();
export const useAgentDetailContext = (): AgentDetailContextValue => useContext(AgentDetailContext);
