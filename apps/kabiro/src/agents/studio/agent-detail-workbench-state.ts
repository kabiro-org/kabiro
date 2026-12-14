import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  untrack,
  useContext,
} from "solid-js";
import {
  type AgentReasoningEffort,
  DEFAULT_AGENT_CAPABILITIES,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentChatMessage,
  type ProjectAgentEvalView,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentSkill,
  type ProjectAgentView,
} from "#domain/project-agents";
import { createDuplexAudioEngine, type DuplexAudioEngine } from "../../integrations/voice/client";
import {
  compareProjectAgentPrompt,
  createProjectAgentEval,
  deleteProjectAgent,
  deleteProjectAgentEval,
  deleteProjectAgentKnowledge,
  publishProjectAgentToRepo,
  runProjectAgentEvals,
  syncProjectAgentFromRepo,
  updateProjectAgent,
  uploadProjectAgentKnowledge,
} from "../../platform/server-functions/agents";
import { createChangeEffect } from "../../shared/change-effect";
import {
  buildChatThreads,
  errorText,
  fileToBase64,
  hydrateThreadTurns,
  newChatThreadId,
  type ParsedEvalCase,
  runGuardedAction,
  speakPreviewText,
  streamAgentChatTurn,
  totalRunTokens,
} from "./agent-detail-helpers";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import type { AgentStudioChatTurn } from "./agent-studio-evals-pane";

type LiveVoiceAudioEvents = {
  onMicPcmBase64?: ((base64: string, rms: number) => void) | undefined;
  onPlaybackIdle?: (() => void) | undefined;
  onAudioBlocked?: ((blocked: boolean) => void) | undefined;
  onTrackEnded?: (() => void) | undefined;
};

export type WorkbenchStore = {
  tab: "configure" | "chat" | "evals";
  threadId: string;
  turns: AgentStudioChatTurn[];
  chatInput: string;
  replayHintVisible: boolean;
  compareMode: boolean;
  speakReplies: boolean;
  voiceAutoSend: boolean;
  voicePlaybackSource: "idle" | "browser";
  sending: boolean;
  runningEvals: boolean;
  startingLiveVoice: boolean;
};

const commitAgentUpdate = (props: AgentStudioDetailProps, updated: ProjectAgentView) =>
  props.onAgentUpdated ? props.onAgentUpdated(updated) : props.onChanged();

async function runWithErrorCleared(setError: (msg: string) => void, action: () => Promise<void>) {
  setError("");
  try {
    await action();
    return true;
  } catch (cause) {
    setError(errorText(cause));
    return false;
  }
}

export function useAgentWorkbenchState(
  props: AgentStudioDetailProps,
  draft: AgentDraftState,
  isPublished: () => boolean,
) {
  const [state, setState] = createStore<WorkbenchStore>({
    tab: "configure",
    threadId: "",
    turns: [],
    chatInput: "",
    replayHintVisible: false,
    compareMode: false,
    speakReplies: false,
    voiceAutoSend: false,
    voicePlaybackSource: "idle",
    sending: false,
    runningEvals: false,
    startingLiveVoice: false,
  });
  const [liveVoiceSession, setLiveVoiceSession] = createSignal<{
    wsUrl: string;
    audio: DuplexAudioEngine;
    onAudioEvent: LiveVoiceAudioEvents;
  } | null>(null);

  let chatScrollRef: HTMLDivElement | undefined;
  let liveVoiceGeneration = 0;
  let pendingLiveAudio: DuplexAudioEngine | undefined;

  const patch = (updates: Partial<WorkbenchStore>) =>
    setState((s) => void Object.assign(s, updates));
  const ensureAndFlush = async () => {
    const target = props.agent ?? (await props.onEnsureMaterialized());
    await draft.flushPendingAutosave();
    return target;
  };
  const scrollChatBottom = () =>
    queueMicrotask(() => {
      if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
    });
  const stopVoicePlayback = () => {
    if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    patch({ voicePlaybackSource: "idle" });
  };
  const speakTurnText = (rawText: string) => {
    if (!rawText.trim()) return;
    stopVoicePlayback();
    patch({ voicePlaybackSource: "browser" });
    speakPreviewText(rawText, draft.capabilities().voice?.language, () =>
      patch({ voicePlaybackSource: "idle" }),
    );
  };
  const closeLiveVoice = () => {
    liveVoiceGeneration += 1;
    patch({ startingLiveVoice: false });
    pendingLiveAudio?.destroy();
    pendingLiveAudio = undefined;
    const current = liveVoiceSession();
    if (!current) return;
    setLiveVoiceSession(null);
    current.audio.destroy();
  };
  onCleanup(() => {
    stopVoicePlayback();
    closeLiveVoice();
  });

  const agentChatRuns = createMemo(() =>
    props.agent?.id
      ? props.snapshot.runs
          .filter(
            (r) => r.agentId === props.agent?.id && r.kind === "chat" && r.source !== "production",
          )
          .slice()
          .reverse()
      : [],
  );
  const chatThreads = createMemo(() => buildChatThreads(agentChatRuns()));
  const patchTurn = (turnId: string, update: (item: AgentStudioChatTurn) => void) =>
    setState((s) => {
      const target = s.turns.find((item) => item.id === turnId);
      if (target) update(target);
    });
  const loadThreadTurns = (tid: string) =>
    patch({ threadId: tid, turns: hydrateThreadTurns(agentChatRuns(), tid) });

  const optionKey = createMemo(() => props.activeOptionKey);
  createEffect(optionKey, () => {
    closeLiveVoice();
    stopVoicePlayback();
    const first = untrack(chatThreads)[0];
    if (first) loadThreadTurns(first.id);
    else patch({ threadId: newChatThreadId(), turns: [] });
  });

  const replayId = createMemo(() => props.replayPrompt?.id);
  createEffect(replayId, (id) => {
    if (!id) return;
    const text = untrack(() => props.replayPrompt?.text);
    if (!text) return;
    patch({
      tab: "chat",
      threadId: newChatThreadId(),
      turns: [],
      chatInput: text,
      replayHintVisible: true,
    });
  });

  const voiceActive = () =>
    Boolean(draft.capabilities().voice && draft.capabilities().voice?.mode !== "off");
  const realtimeVoiceActive = () => draft.capabilities().voice?.mode === "realtime";

  async function startLiveVoice() {
    if (!realtimeVoiceActive() || state.startingLiveVoice || liveVoiceSession()) return;
    stopVoicePlayback();
    closeLiveVoice();
    const gen = liveVoiceGeneration;
    patch({ startingLiveVoice: true });
    draft.setError("");
    const onAudioEvent: LiveVoiceAudioEvents = {};
    const audio = createDuplexAudioEngine({
      onMicPcmBase64: (b64, rms) => onAudioEvent.onMicPcmBase64?.(b64, rms),
      onPlaybackIdle: () => onAudioEvent.onPlaybackIdle?.(),
      onAudioBlocked: (blocked) => onAudioEvent.onAudioBlocked?.(blocked),
      onTrackEnded: () => onAudioEvent.onTrackEnded?.(),
    });
    pendingLiveAudio = audio;
    try {
      const target = await ensureAndFlush();
      if (gen !== liveVoiceGeneration || state.tab !== "chat" || !realtimeVoiceActive()) {
        if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
        audio.destroy();
        return;
      }
      pendingLiveAudio = undefined;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      setLiveVoiceSession({
        wsUrl: `${proto}//${window.location.host}/api/project-agents/${encodeURIComponent(props.projectID)}/agents/${encodeURIComponent(target.id)}/voice/live`,
        audio,
        onAudioEvent,
      });
    } catch (cause) {
      if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
      audio.destroy();
      if (gen === liveVoiceGeneration) draft.setError(errorText(cause));
    } finally {
      if (gen === liveVoiceGeneration) patch({ startingLiveVoice: false });
    }
  }

  async function sendChat(event?: Event, overrideText?: string) {
    event?.preventDefault();
    const message = (overrideText ?? state.chatInput).trim();
    if (!message || state.sending) return;
    const activeTid = state.threadId || newChatThreadId();
    const history: ProjectAgentChatMessage[] = state.turns.map(({ role, content }) => ({
      role,
      content,
    }));
    const assistantTurnId = crypto.randomUUID();
    draft.setError("");
    setState((s) => {
      s.sending = true;
      s.threadId = activeTid;
      s.chatInput = "";
      s.replayHintVisible = false;
      s.turns.push(
        { id: crypto.randomUUID(), role: "user", content: message },
        { id: assistantTurnId, role: "assistant", content: "", steps: [] },
      );
    });
    scrollChatBottom();
    try {
      const target = await ensureAndFlush();
      if (state.compareMode && props.repoAgent && !isPublished()) {
        const compared = await compareProjectAgentPrompt({
          data: [props.projectID, target.id, message],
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
          agentID: target.id,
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
            if (state.speakReplies && voiceActive() && !realtimeVoiceActive()) {
              speakTurnText(run.outputText);
            }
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
      draft.setError(msg);
    } finally {
      patch({ sending: false });
      scrollChatBottom();
    }
  }

  return {
    state,
    patch,
    setTab: (next: WorkbenchStore["tab"]) => {
      if (next !== "chat") closeLiveVoice();
      patch({ tab: next });
    },
    resetChat: () => patch({ threadId: newChatThreadId(), turns: [] }),
    speakTurnText,
    stopVoicePlayback,
    chatThreads,
    loadThreadTurns,
    voiceActive,
    realtimeVoiceActive,
    liveVoiceSession,
    closeLiveVoice,
    startLiveVoice,
    commitLiveVoiceTurn(turn: { userText: string; assistantText: string }) {
      setState((s) => {
        if (turn.userText)
          s.turns.push({ id: crypto.randomUUID(), role: "user", content: turn.userText });
        if (turn.assistantText) {
          s.turns.push({ id: crypto.randomUUID(), role: "assistant", content: turn.assistantText });
        }
      });
      scrollChatBottom();
    },
    sendChat,
    setChatScrollRef: (el: HTMLDivElement) => {
      chatScrollRef = el;
    },
    createEval: (item: ParsedEvalCase) =>
      runWithErrorCleared(draft.setError, async () => {
        const target = props.agent ?? (await props.onEnsureMaterialized());
        await createProjectAgentEval({ data: [props.projectID, target.id, item] });
        await props.onChanged();
      }),
    runEvals: (evalID?: string) =>
      runGuardedAction(
        () => state.runningEvals,
        (v) => patch({ runningEvals: v }),
        draft.setError,
        async () => {
          const target = await ensureAndFlush();
          await runProjectAgentEvals({
            data: evalID ? [props.projectID, target.id, evalID] : [props.projectID, target.id],
          });
          await props.onChanged();
        },
      ),
    removeEval: (evalID: string) =>
      runWithErrorCleared(draft.setError, async () => {
        await deleteProjectAgentEval({ data: [props.projectID, evalID] });
        await props.onChanged();
      }),
    async importEvalBatch(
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
            await createProjectAgentEval({ data: [props.projectID, target.id, item] });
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
    },
  };
}

export type PersistOverrides = {
  name?: string;
  description?: string;
  instructions?: string;
  modelId?: string | null;
  reasoningEffort?: AgentReasoningEffort | null;
  memoryEnabled?: boolean;
  subAgentIds?: string[];
  skills?: ProjectAgentSkill[];
  capabilities?: ProjectAgentCapabilities;
};

export type AgentDraftStore = {
  name: string;
  description: string;
  instructions: string;
  modelId: string;
  reasoningEffort: "" | AgentReasoningEffort;
  memoryEnabled: boolean;
  saveState: "idle" | "saving" | "saved";
  error: string;
  lastPrUrl: string | null;
  lastBranch: string | null;
  selectedMastraRoot: string;
};

function readEditableDraftValues(props: AgentStudioDetailProps) {
  const rm = props.repoAgent?.model;
  return {
    name: props.agent?.name ?? props.repoAgent?.name ?? "Agent",
    description: props.agent?.description ?? props.repoAgent?.description ?? "",
    instructions:
      props.agent?.instructions ??
      props.repoAgent?.instructions ??
      props.repoAgent?.instructionsPreview ??
      "",
    modelId: props.agent
      ? (props.agent.modelId ?? "")
      : rm
        ? rm.includes("/")
          ? rm.split("/").slice(1).join("/")
          : rm
        : "",
    reasoningEffort: (props.agent?.reasoningEffort ?? props.repoAgent?.reasoningEffort ?? "") as
      | ""
      | AgentReasoningEffort,
    memoryEnabled: props.agent?.memoryEnabled ?? true,
    lastPrUrl: props.agent?.publishedPrUrl ?? null,
    lastBranch: props.agent?.publishedBranch ?? null,
    selectedMastraRoot:
      props.repoAgent?.mastraRoot ?? props.snapshot.mastraRoots[0] ?? "src/mastra",
  };
}

export function useAgentDraftState(props: AgentStudioDetailProps) {
  const [state, setState] = createStore<AgentDraftStore>({
    ...untrack(() => readEditableDraftValues(props)),
    saveState: "idle",
    error: "",
  });
  const subAgentIds = createMemo(() => props.agent?.subAgentIds ?? []);
  const skills = createMemo(() => props.agent?.skills ?? props.repoAgent?.skills ?? []);
  const capabilities = createMemo(() =>
    normalizeProjectAgentCapabilities(
      props.agent?.capabilities ?? props.repoAgent?.capabilities ?? DEFAULT_AGENT_CAPABILITIES,
    ),
  );
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSaves = 0;

  const clearAutosaveTimer = () => {
    if (!autosaveTimer) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = undefined;
  };
  onCleanup(clearAutosaveTimer);

  const patch = (updates: Partial<AgentDraftStore>) =>
    setState((d) => void Object.assign(d, updates));
  const setField = <K extends keyof AgentDraftStore>(key: K, value: AgentDraftStore[K]) =>
    setState((d) => {
      d[key] = value;
    });
  const syncFromProps = () => patch(readEditableDraftValues(props));

  createChangeEffect(
    () => [props.activeOptionKey, props.agent?.updatedAt ?? "repo"] as const,
    ([optionKey], previous) => {
      const switched = previous !== undefined && optionKey !== previous[0];
      if (switched) {
        clearAutosaveTimer();
        patch({ saveState: "idle", error: "" });
      }
      if (switched || (untrack(() => state.saveState) !== "saving" && !autosaveTimer)) {
        syncFromProps();
      }
    },
    { defer: true },
  );

  const buildPersistPayload = (overrides?: PersistOverrides) => ({
    name:
      (overrides?.name ?? state.name).trim() ||
      props.agent?.name ||
      props.repoAgent?.name ||
      "Untitled agent",
    description: (overrides?.description ?? state.description).trim(),
    instructions: overrides?.instructions ?? state.instructions,
    modelId: overrides?.modelId !== undefined ? overrides.modelId : state.modelId.trim() || null,
    reasoningEffort:
      overrides?.reasoningEffort !== undefined
        ? overrides.reasoningEffort
        : state.reasoningEffort || null,
    memoryEnabled: overrides?.memoryEnabled ?? state.memoryEnabled,
    subAgentIds: overrides?.subAgentIds ?? subAgentIds(),
    skills: overrides?.skills ?? skills(),
    capabilities: overrides?.capabilities ?? capabilities(),
  });

  async function persistNow(overrides?: PersistOverrides) {
    clearAutosaveTimer();
    const payload = buildPersistPayload(overrides);
    pendingSaves += 1;
    patch({ saveState: "saving", error: "" });
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      const updated = await updateProjectAgent({ data: [props.projectID, target.id, payload] });
      if (pendingSaves === 1) {
        await commitAgentUpdate(props, updated);
        if (!autosaveTimer) setField("saveState", "saved");
      }
    } catch (cause) {
      if (pendingSaves === 1 && !autosaveTimer) setField("saveState", "idle");
      setField("error", errorText(cause));
    } finally {
      pendingSaves = Math.max(0, pendingSaves - 1);
    }
  }

  return {
    state,
    patch,
    setField,
    setError: (value: string) => setField("error", value),
    skills,
    capabilities,
    syncFromProps,
    persistNow,
    scheduleAutosave() {
      setField("saveState", "saving");
      clearAutosaveTimer();
      autosaveTimer = setTimeout(() => void persistNow(), 800);
    },
    cancelPendingAutosave: () => {
      clearAutosaveTimer();
      setField("saveState", "idle");
    },
    flushPendingAutosave: async () => {
      if (autosaveTimer) await persistNow();
    },
  };
}

export type AgentDraftState = ReturnType<typeof useAgentDraftState>;

export interface AgentDetailContextValue {
  readonly detail: AgentStudioDetailProps;
  readonly draft: AgentDraftState;
  readonly repoActions: ReturnType<typeof useAgentRepoActions>;
  readonly wb: ReturnType<typeof useAgentWorkbenchState>;
  readonly knowledgeDocs: () => readonly ProjectAgentKnowledgeDoc[];
  readonly agentEvals: () => readonly ProjectAgentEvalView[];
  readonly isPublished: () => boolean;
  readonly hasRepoDrift: () => boolean;
  readonly activeModelLabel: () => string;
  readonly modelMismatch: () => string | undefined;
  readonly onOpenIntegrate: () => void;
  readonly onGenerateEvals: () => void;
}

export const AgentDetailContext = createContext<AgentDetailContextValue>();
export const useAgentDetailContext = (): AgentDetailContextValue => useContext(AgentDetailContext);

export function useAgentRepoActions(props: AgentStudioDetailProps, draft: AgentDraftState) {
  const [busy, setBusy] = createStore({
    publishing: false,
    syncingRepo: false,
    uploading: false,
    deleting: false,
  });
  const ensureTarget = () => props.agent ?? props.onEnsureMaterialized();
  const guard = (key: keyof typeof busy, action: () => Promise<void>, resetOnSuccess = true) =>
    runGuardedAction(
      () => busy[key],
      (v) =>
        setBusy((s) => {
          s[key] = v;
        }),
      draft.setError,
      action,
      resetOnSuccess,
    );

  return {
    busy,
    handleFileUpload: (file: File | undefined) =>
      file
        ? guard("uploading", async () => {
            const target = await ensureTarget();
            const updated = await uploadProjectAgentKnowledge({
              data: [
                props.projectID,
                target.id,
                {
                  fileName: file.name,
                  mediaType: file.type || "application/octet-stream",
                  base64: await fileToBase64(file),
                },
              ],
            });
            await commitAgentUpdate(props, updated);
          })
        : Promise.resolve(),
    removeKnowledge: (docID: string) =>
      props.agent
        ? runWithErrorCleared(draft.setError, async () => {
            const updated = await deleteProjectAgentKnowledge({
              data: [props.projectID, props.agent?.id ?? "", docID],
            });
            await commitAgentUpdate(props, updated);
          })
        : Promise.resolve(false),
    publishFastPath: () =>
      guard("publishing", async () => {
        const target = await ensureTarget();
        await draft.flushPendingAutosave();
        const result = await publishProjectAgentToRepo({
          data: [props.projectID, target.id, draft.state.selectedMastraRoot],
        });
        draft.patch({ lastPrUrl: result.prUrl, lastBranch: result.branch });
        await props.onChanged();
      }),
    syncFromRepo: () =>
      props.agent
        ? guard("syncingRepo", async () => {
            draft.cancelPendingAutosave();
            const updated = await syncProjectAgentFromRepo({
              data: [props.projectID, props.agent?.id ?? ""],
            });
            await commitAgentUpdate(props, updated);
            draft.syncFromProps();
          })
        : Promise.resolve(),
    handleDelete: () =>
      props.agent
        ? guard(
            "deleting",
            async () => {
              await deleteProjectAgent({ data: [props.projectID, props.agent?.id ?? ""] });
              await props.onDeleted();
            },
            false,
          )
        : Promise.resolve(),
  };
}
