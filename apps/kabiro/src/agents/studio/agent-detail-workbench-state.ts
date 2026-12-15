import { createContext, createMemo, createStore, onCleanup, untrack, useContext } from "solid-js";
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
import type { AgentStudioChatTurn } from "./agent-studio-chat-pane";
import type { AgentStudioDetailProps } from "./agent-studio-detail";

type LiveVoiceAudioEvents = {
  onMicPcmBase64?: ((base64: string, rms: number) => void) | undefined;
  onPlaybackIdle?: (() => void) | undefined;
  onAudioBlocked?: ((blocked: boolean) => void) | undefined;
  onTrackEnded?: (() => void) | undefined;
};

type LiveVoiceSession = {
  wsUrl: string;
  audio: DuplexAudioEngine;
  onAudioEvent: LiveVoiceAudioEvents;
};

export type DetailTab = "configure" | "chat" | "quality";
export type QualitySubTab = "evals" | "traces";

export function useAgentInstructionsState(props: AgentStudioDetailProps) {
  const initial = () => ({
    instructions: props.agent.instructions,
    saving: false,
    error: "",
    lastOutcome: null as ContentWriteOutcome | null,
  });
  const [state, setState] = createStore(() => {
    void props.agent.slug;
    return initial();
  }, untrack(initial));

  const setSaving = (v: boolean) =>
    setState((s) => {
      s.saving = v;
    });
  const setError = (v: string) =>
    setState((s) => {
      s.error = v;
    });
  const setLastOutcome = (v: ContentWriteOutcome | null) =>
    setState((s) => {
      s.lastOutcome = v;
    });
  const dirty = () => state.instructions.trim() !== props.agent.instructions.trim();

  async function save() {
    if (!dirty() || state.saving || !props.agent.instructionsPath) return;
    await runGuardedAction(
      () => state.saving,
      setSaving,
      setError,
      async () => {
        const outcome = await saveProjectAgentInstructions({
          data: [props.projectID, props.agent.slug, { instructions: state.instructions }],
        });
        setLastOutcome(outcome);
        await props.onChanged();
      },
    );
  }

  return {
    instructions: () => state.instructions,
    setInstructions: (v: string) =>
      setState((s) => {
        s.instructions = v;
      }),
    dirty,
    saving: () => state.saving,
    error: () => state.error,
    setError,
    lastOutcome: () => state.lastOutcome,
    setLastOutcome,
    reset: () =>
      setState((s) => {
        s.instructions = props.agent.instructions;
        s.error = "";
      }),
    save,
  };
}

export type AgentInstructionsState = ReturnType<typeof useAgentInstructionsState>;

export function useAgentContentActions(
  props: AgentStudioDetailProps,
  instr: AgentInstructionsState,
) {
  const [state, setState] = createStore({ uploading: false });
  return {
    uploading: () => state.uploading,
    handleFileUpload: (file: File | undefined) =>
      file
        ? runGuardedAction(
            () => state.uploading,
            (v) =>
              setState((s) => {
                s.uploading = v;
              }),
            instr.setError,
            async () => {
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
            },
          )
        : Promise.resolve(),
    removeKnowledge: async (docPath: string) => {
      instr.setError("");
      try {
        instr.setLastOutcome(
          await deleteProjectAgentKnowledge({ data: [props.projectID, props.agent.slug, docPath] }),
        );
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
  const [wb, setWb] = createStore<{
    workbenchTab: DetailTab;
    qualitySubTab: QualitySubTab;
    threadId: string;
    chatInput: string;
    replayHintVisible: boolean;
    compareMode: boolean;
    sending: boolean;
    runningEvals: boolean;
    runningRepoSuite: boolean;
    startingLiveVoice: boolean;
    liveVoiceSession: LiveVoiceSession | null;
  }>({
    workbenchTab: "configure",
    qualitySubTab: "evals",
    threadId: initialThread?.id ?? newChatThreadId(),
    chatInput: "",
    replayHintVisible: false,
    compareMode: false,
    sending: false,
    runningEvals: false,
    runningRepoSuite: false,
    startingLiveVoice: false,
    liveVoiceSession: null,
  });
  const [turns, setTurns] = createStore<AgentStudioChatTurn[]>(
    initialThread ? hydrateThreadTurns(initialRuns, initialThread.id) : [],
  );

  let chatScrollRef: HTMLDivElement | undefined;
  let liveVoiceGeneration = 0;
  let pendingLiveAudio: DuplexAudioEngine | undefined;

  const scrollChatBottom = () =>
    queueMicrotask(() => {
      if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
    });

  const closeLiveVoice = () => {
    liveVoiceGeneration += 1;
    pendingLiveAudio?.destroy();
    pendingLiveAudio = undefined;
    const current = wb.liveVoiceSession;
    setWb((s) => {
      s.startingLiveVoice = false;
      s.liveVoiceSession = null;
    });
    current?.audio.destroy();
  };
  onCleanup(closeLiveVoice);

  const chatThreads = createMemo(() => buildChatThreads(agentChatRuns()));
  const patchTurn = (turnId: string, update: (item: AgentStudioChatTurn) => void) =>
    setTurns((list) => {
      const target = list.find((item) => item.id === turnId);
      if (target) update(target);
    });
  const loadThreadTurns = (tid: string) => {
    setWb((s) => {
      s.threadId = tid;
    });
    setTurns(() => hydrateThreadTurns(agentChatRuns(), tid));
  };

  createChangeEffect(
    () => props.replayPrompt?.id,
    (replayId) => {
      if (!replayId || !props.replayPrompt?.text) return;
      const text = props.replayPrompt.text;
      setWb((s) => {
        s.workbenchTab = "chat";
        s.threadId = newChatThreadId();
        s.chatInput = text;
        s.replayHintVisible = true;
      });
      setTurns(() => []);
    },
  );

  const hasVoiceAdapter = () =>
    props.agent.runtime?.kind === "http" && Boolean(props.agent.runtime.voiceWsPath);
  const voiceReady = () => hasVoiceAdapter() && props.workspaceAwake;
  const compareMode = () => (props.agent.hasWorkspaceChanges ? wb.compareMode : false);

  async function startLiveVoice() {
    if (!voiceReady() || wb.startingLiveVoice || wb.liveVoiceSession) return;
    closeLiveVoice();
    const gen = liveVoiceGeneration;
    setWb((s) => {
      s.startingLiveVoice = true;
    });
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
      if (gen !== liveVoiceGeneration || wb.workbenchTab !== "chat" || !voiceReady()) {
        if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
        audio.destroy();
        return;
      }
      pendingLiveAudio = undefined;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      setWb((s) => {
        s.liveVoiceSession = {
          wsUrl: `${proto}//${window.location.host}/api/project-agents/${encodeURIComponent(props.projectID)}/agents/${encodeURIComponent(props.agent.slug)}/voice/live`,
          audio,
          onAudioEvent,
        };
      });
    } catch (cause) {
      if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
      audio.destroy();
      if (gen === liveVoiceGeneration) instr.setError(errorText(cause));
    } finally {
      if (gen === liveVoiceGeneration)
        setWb((s) => {
          s.startingLiveVoice = false;
        });
    }
  }

  async function sendChat(event?: Event) {
    event?.preventDefault();
    const message = wb.chatInput.trim();
    if (!message || wb.sending) return;
    const activeTid = wb.threadId || newChatThreadId();
    const history: ProjectAgentChatMessage[] = turns.map(({ role, content }) => ({
      role,
      content,
    }));
    const assistantTurnId = crypto.randomUUID();
    instr.setError("");
    setWb((s) => {
      s.sending = true;
      s.threadId = activeTid;
      s.chatInput = "";
      s.replayHintVisible = false;
    });
    setTurns((list) => {
      list.push(
        { id: crypto.randomUUID(), role: "user", content: message },
        { id: assistantTurnId, role: "assistant", content: "", steps: [] },
      );
    });
    scrollChatBottom();
    let activeAssistantTurnId: string = assistantTurnId;
    try {
      if (compareMode()) {
        const compared = await compareProjectAgentPrompt({
          data: [props.projectID, props.agent.slug, message],
        });
        patchTurn(activeAssistantTurnId, (item) => {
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
            patchTurn(activeAssistantTurnId, (item) => {
              item.content += text;
            });
            scrollChatBottom();
          },
          onStep: (step) =>
            patchTurn(activeAssistantTurnId, (item) => {
              if (!item.steps) item.steps = [step];
              else item.steps.push(step);
            }),
          onDone: (run) => {
            patchTurn(activeAssistantTurnId, (item) => {
              item.id = run.id;
              item.content = run.outputText;
              item.durationMs = run.durationMs;
              item.tokens = totalRunTokens(run.inputTokens, run.outputTokens);
              item.steps = run.steps;
            });
            activeAssistantTurnId = run.id;
          },
        });
        await props.onChanged();
      }
    } catch (cause) {
      const msg = errorText(cause);
      patchTurn(activeAssistantTurnId, (item) => {
        item.error = msg;
      });
      instr.setError(msg);
    } finally {
      setWb((s) => {
        s.sending = false;
      });
      scrollChatBottom();
    }
  }

  return {
    workbenchTab: () => wb.workbenchTab,
    setWorkbenchTab: (next: DetailTab) => {
      if (next !== "chat") closeLiveVoice();
      setWb((s) => {
        s.workbenchTab = next;
      });
    },
    qualitySubTab: () => wb.qualitySubTab,
    setQualitySubTab: (next: QualitySubTab) =>
      setWb((s) => {
        s.qualitySubTab = next;
      }),
    threadId: () => wb.threadId,
    turns,
    resetChat: () => {
      setWb((s) => {
        s.threadId = newChatThreadId();
      });
      setTurns(() => []);
    },
    chatInput: () => wb.chatInput,
    setChatInput: (v: string) =>
      setWb((s) => {
        s.chatInput = v;
      }),
    replayHintVisible: () => wb.replayHintVisible,
    setReplayHintVisible: (v: boolean) =>
      setWb((s) => {
        s.replayHintVisible = v;
      }),
    compareMode,
    setCompareMode: (v: boolean | ((prev: boolean) => boolean)) =>
      setWb((s) => {
        s.compareMode = typeof v === "function" ? v(s.compareMode) : v;
      }),
    sending: () => wb.sending,
    chatThreads,
    loadThreadTurns,
    hasVoiceAdapter,
    voiceReady,
    startingLiveVoice: () => wb.startingLiveVoice,
    liveVoiceSession: () => wb.liveVoiceSession,
    closeLiveVoice,
    startLiveVoice,
    commitLiveVoiceTurn(turn: { userText: string; assistantText: string }) {
      setTurns((list) => {
        if (turn.userText)
          list.push({ id: crypto.randomUUID(), role: "user", content: turn.userText });
        if (turn.assistantText)
          list.push({ id: crypto.randomUUID(), role: "assistant", content: turn.assistantText });
      });
      scrollChatBottom();
    },
    sendChat,
    setChatScrollRef: (el: HTMLDivElement) => {
      chatScrollRef = el;
    },
    runningEvals: () => wb.runningEvals,
    runningRepoSuite: () => wb.runningRepoSuite,
    upsertEval: async (item: StudioEvalUpsert) => {
      instr.setError("");
      try {
        instr.setLastOutcome(
          await upsertProjectAgentEval({ data: [props.projectID, props.agent.slug, item] }),
        );
        await props.onChanged();
        return true;
      } catch (cause) {
        instr.setError(errorText(cause));
        return false;
      }
    },
    runEvals: (evalKey?: string) =>
      runGuardedAction(
        () => wb.runningEvals,
        (v) =>
          setWb((s) => {
            s.runningEvals = v;
          }),
        instr.setError,
        async () => {
          await runProjectAgentEvals({
            data: evalKey
              ? [props.projectID, props.agent.slug, evalKey]
              : [props.projectID, props.agent.slug],
          });
          await props.onChanged();
        },
      ),
    runRepoEvalSuite: () =>
      runGuardedAction(
        () => wb.runningRepoSuite,
        (v) =>
          setWb((s) => {
            s.runningRepoSuite = v;
          }),
        instr.setError,
        async () => {
          await runProjectAgentRepoEvalSuite({ data: [props.projectID, props.agent.slug] });
          await props.onChanged();
        },
      ),
    removeEval: async (evalKey: string) => {
      instr.setError("");
      try {
        instr.setLastOutcome(
          await deleteProjectAgentEval({ data: [props.projectID, props.agent.slug, evalKey] }),
        );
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
