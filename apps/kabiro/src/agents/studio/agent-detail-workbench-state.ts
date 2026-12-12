import { createEffect, createMemo, createSignal, onCleanup, type Setter } from "solid-js";
import {
  type AgentReasoningEffort,
  DEFAULT_AGENT_CAPABILITIES,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentChatMessage,
  type ProjectAgentSkill,
} from "#domain/project-agents";
import { createChangeEffect } from "../../app/realtime/reads";
import { createDuplexAudioEngine, type DuplexAudioEngine } from "../../integrations/voice/client";
import {
  compareProjectAgentPrompt,
  createProjectAgentEval,
  deleteProjectAgent,
  deleteProjectAgentEval,
  deleteProjectAgentKnowledge,
  generateProjectAgentEvals,
  publishProjectAgentToRepo,
  runProjectAgentEvals,
  syncProjectAgentFromRepo,
  updateProjectAgent,
  uploadProjectAgentKnowledge,
} from "../../platform/server-functions/project-agents";
import { serverCall } from "../../platform/server-functions/result";
import {
  buildChatThreads,
  errorText,
  fileToBase64,
  hydrateThreadTurns,
  newChatThreadId,
  type ParsedEvalCase,
  playBase64Audio,
  runGuardedAction,
  speakPreviewText,
  streamAgentChatTurn,
  synthesizeAgentVoice,
  totalRunTokens,
} from "./agent-detail-helpers";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import type { AgentStudioChatTurn } from "./agent-studio-evals-pane";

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
  const [workbenchTab, setWorkbenchTab] = createSignal<"configure" | "chat" | "evals">("configure");
  const [threadId, setThreadId] = createSignal("");
  const [turns, setTurns] = createSignal<AgentStudioChatTurn[]>([]);
  const [chatInput, setChatInput] = createSignal("");
  const [replayHintVisible, setReplayHintVisible] = createSignal(false);
  const [compareMode, setCompareMode] = createSignal(false);
  const [speakReplies, setSpeakReplies] = createSignal(false);
  const [voiceAutoSend, setVoiceAutoSend] = createSignal(false);
  const [voicePlaybackSource, setVoicePlaybackSource] = createSignal<
    "idle" | "synthesizing" | "mastra" | "browser"
  >("idle");
  const [sending, setSending] = createSignal(false);
  let activeAudioStop: (() => void) | undefined;
  let activeVoiceAbort: AbortController | undefined;

  function stopVoicePlayback() {
    activeVoiceAbort?.abort();
    activeVoiceAbort = undefined;
    activeAudioStop?.();
    activeAudioStop = undefined;
    if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    setVoicePlaybackSource("idle");
  }

  onCleanup(stopVoicePlayback);

  async function speakTurnText(rawText: string, agentID?: string) {
    if (!rawText.trim()) return;
    stopVoicePlayback();
    const voice = draft.capabilities().voice;
    const resolvedAgentID = agentID ?? props.agent?.id;
    if (resolvedAgentID && props.workspaceAwake) {
      const controller = new AbortController();
      activeVoiceAbort = controller;
      setVoicePlaybackSource("synthesizing");
      const synth = await synthesizeAgentVoice({
        projectID: props.projectID,
        agentID: resolvedAgentID,
        text: rawText,
        speaker: voice?.speaker,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (synth.source === "mastra") {
        setVoicePlaybackSource("mastra");
        activeAudioStop = playBase64Audio(synth.audioBase64, synth.mediaType, () => {
          activeAudioStop = undefined;
          setVoicePlaybackSource("idle");
        });
        return;
      }
    }
    setVoicePlaybackSource("browser");
    speakPreviewText(rawText, voice?.language, () => setVoicePlaybackSource("idle"));
  }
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

  const activeOptionKey = createMemo(() => props.activeOptionKey);
  createEffect(activeOptionKey, () => {
    closeLiveVoice();
    stopVoicePlayback();
    const first = chatThreads()[0];
    if (first) loadThreadTurns(first.id);
    else {
      setThreadId(newChatThreadId());
      setTurns([]);
    }
  });

  createChangeEffect(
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
  const realtimeVoiceActive = () => draft.capabilities().voice?.mode === "realtime";
  const [startingLiveVoice, setStartingLiveVoice] = createSignal(false);
  const [liveVoiceSession, setLiveVoiceSession] = createSignal<{
    wsUrl: string;
    audio: DuplexAudioEngine;
    onAudioEvent: {
      onMicPcmBase64?: ((base64: string, rms: number) => void) | undefined;
      onPlaybackIdle?: (() => void) | undefined;
      onAudioBlocked?: ((blocked: boolean) => void) | undefined;
      onTrackEnded?: (() => void) | undefined;
    };
  } | null>(null);
  let liveVoiceGeneration = 0;
  let pendingLiveAudio: DuplexAudioEngine | undefined;

  function closeLiveVoice() {
    liveVoiceGeneration += 1;
    setStartingLiveVoice(false);
    if (pendingLiveAudio) {
      pendingLiveAudio.destroy();
      pendingLiveAudio = undefined;
    }
    const current = liveVoiceSession();
    if (!current) return;
    setLiveVoiceSession(null);
    current.audio.destroy();
  }

  onCleanup(closeLiveVoice);

  function setWorkbenchTabSafe(next: "configure" | "chat" | "evals") {
    if (next !== "chat") closeLiveVoice();
    setWorkbenchTab(next);
  }

  async function startLiveVoice() {
    if (!realtimeVoiceActive() || startingLiveVoice() || liveVoiceSession()) return;
    stopVoicePlayback();
    closeLiveVoice();
    const gen = liveVoiceGeneration;
    setStartingLiveVoice(true);
    draft.setError("");
    // Synchronously construct & unlock Web Audio INSIDE the click gesture before any await!
    const audioEventBridge: {
      onMicPcmBase64?: ((base64: string, rms: number) => void) | undefined;
      onPlaybackIdle?: (() => void) | undefined;
      onAudioBlocked?: ((blocked: boolean) => void) | undefined;
      onTrackEnded?: (() => void) | undefined;
    } = {};
    const audio = createDuplexAudioEngine({
      onMicPcmBase64: (b64, rms) => audioEventBridge.onMicPcmBase64?.(b64, rms),
      onPlaybackIdle: () => audioEventBridge.onPlaybackIdle?.(),
      onAudioBlocked: (blocked) => audioEventBridge.onAudioBlocked?.(blocked),
      onTrackEnded: () => audioEventBridge.onTrackEnded?.(),
    });
    pendingLiveAudio = audio;
    try {
      const target = await ensureAndFlush();
      if (gen !== liveVoiceGeneration || workbenchTab() !== "chat" || !realtimeVoiceActive()) {
        if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
        audio.destroy();
        return;
      }
      pendingLiveAudio = undefined;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      setLiveVoiceSession({
        wsUrl: `${proto}//${window.location.host}/api/project-agents/${encodeURIComponent(props.projectID)}/agents/${encodeURIComponent(target.id)}/voice/live`,
        audio,
        onAudioEvent: audioEventBridge,
      });
    } catch (cause) {
      if (pendingLiveAudio === audio) pendingLiveAudio = undefined;
      audio.destroy();
      if (gen === liveVoiceGeneration) draft.setError(errorText(cause));
    } finally {
      if (gen === liveVoiceGeneration) setStartingLiveVoice(false);
    }
  }

  function commitLiveVoiceTurn(turn: { userText: string; assistantText: string }) {
    setTurns((prev) => [
      ...prev,
      ...(turn.userText
        ? [{ id: crypto.randomUUID(), role: "user" as const, content: turn.userText }]
        : []),
      ...(turn.assistantText
        ? [{ id: crypto.randomUUID(), role: "assistant" as const, content: turn.assistantText }]
        : []),
    ]);
    scrollChatBottom();
  }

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
            if (speakReplies() && voiceActive() && !realtimeVoiceActive()) {
              void speakTurnText(run.outputText, target.id);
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
    setWorkbenchTab: setWorkbenchTabSafe,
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
    voiceAutoSend,
    setVoiceAutoSend,
    voicePlaybackSource,
    speakTurnText,
    stopVoicePlayback,
    sending,
    chatThreads,
    loadThreadTurns,
    voiceActive,
    realtimeVoiceActive,
    startingLiveVoice,
    liveVoiceSession,
    closeLiveVoice,
    startLiveVoice,
    commitLiveVoiceTurn,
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

export type PersistOverrides = {
  instructions?: string;
  modelId?: string | null;
  reasoningEffort?: AgentReasoningEffort | null;
  memoryEnabled?: boolean;
  mcpConnectionIds?: string[];
  subAgentIds?: string[];
  skills?: ProjectAgentSkill[];
  capabilities?: ProjectAgentCapabilities;
};

function readInitialDraftValues(props: AgentStudioDetailProps) {
  const reasoning = props.agent?.reasoningEffort ?? props.repoAgent?.reasoningEffort ?? null;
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
    reasoningEffort: (reasoning ?? "") as "" | AgentReasoningEffort,
    memoryEnabled: props.agent?.memoryEnabled ?? true,
    mcpIds: props.agent?.mcpConnectionIds ?? [],
    subAgentIds: props.agent?.subAgentIds ?? [],
    skills: props.agent?.skills ?? props.repoAgent?.skills ?? [],
    capabilities: normalizeProjectAgentCapabilities(
      props.agent?.capabilities ?? props.repoAgent?.capabilities ?? DEFAULT_AGENT_CAPABILITIES,
    ),
    lastPrUrl: props.agent?.publishedPrUrl ?? null,
    lastBranch: props.agent?.publishedBranch ?? null,
    mastraRoot: props.repoAgent?.mastraRoot ?? props.mastraRoots[0] ?? "src/mastra",
  };
}

export function useAgentDraftState(props: AgentStudioDetailProps) {
  const init = readInitialDraftValues(props);
  const [name, setName] = createSignal(init.name);
  const [description, setDescription] = createSignal(init.description);
  const [instructions, setInstructions] = createSignal(init.instructions);
  const [modelId, setModelId] = createSignal(init.modelId);
  const [reasoningEffort, setReasoningEffort] = createSignal<"" | AgentReasoningEffort>(
    init.reasoningEffort,
  );
  const [memoryEnabled, setMemoryEnabled] = createSignal(init.memoryEnabled);
  const [mcpIds, setMcpIds] = createSignal<string[]>(init.mcpIds);
  const [subAgentIds, setSubAgentIds] = createSignal<string[]>(init.subAgentIds);
  const [skills, setSkills] = createSignal<ProjectAgentSkill[]>(init.skills);
  const [capabilities, setCapabilities] = createSignal<ProjectAgentCapabilities>(init.capabilities);
  const [saveState, setSaveState] = createSignal<"idle" | "saving" | "saved">("idle");
  const [error, setError] = createSignal("");
  const [lastPrUrl, setLastPrUrl] = createSignal<string | null>(init.lastPrUrl);
  const [lastBranch, setLastBranch] = createSignal<string | null>(init.lastBranch);
  const [selectedMastraRoot, setSelectedMastraRoot] = createSignal(init.mastraRoot);
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [diffVersion, setDiffVersion] = createSignal<number | null>(null);

  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSyncedKey = "";
  let pendingSaves = 0;

  onCleanup(() => {
    if (autosaveTimer) clearTimeout(autosaveTimer);
  });

  function syncFromProps() {
    const next = readInitialDraftValues(props);
    setName(next.name);
    setDescription(next.description);
    setInstructions(next.instructions);
    setModelId(next.modelId);
    setReasoningEffort(next.reasoningEffort);
    setMemoryEnabled(next.memoryEnabled);
    setMcpIds(next.mcpIds);
    setSubAgentIds(next.subAgentIds);
    setSkills(next.skills);
    setCapabilities(next.capabilities);
    setLastPrUrl(next.lastPrUrl);
    setLastBranch(next.lastBranch);
    setSelectedMastraRoot(next.mastraRoot);
  }

  createEffect(
    () => `${props.activeOptionKey}:${props.agent?.updatedAt ?? "repo"}`,
    () => {
      const switchedAgent = props.activeOptionKey !== lastSyncedKey;
      lastSyncedKey = props.activeOptionKey;
      if (switchedAgent) {
        if (autosaveTimer) {
          clearTimeout(autosaveTimer);
          autosaveTimer = undefined;
        }
        setSaveState("idle");
        setError("");
        setHistoryOpen(false);
        setDiffVersion(null);
      }
      if (switchedAgent || (saveState() !== "saving" && !autosaveTimer)) syncFromProps();
    },
  );

  function buildPersistPayload(
    fallbackName: string,
    recordRevision: boolean,
    overrides?: PersistOverrides,
  ) {
    return {
      name: name().trim() || fallbackName,
      description: description().trim(),
      instructions: overrides?.instructions ?? instructions(),
      modelId: overrides?.modelId !== undefined ? overrides.modelId : modelId().trim() || null,
      reasoningEffort:
        overrides?.reasoningEffort !== undefined
          ? overrides.reasoningEffort
          : reasoningEffort() || null,
      memoryEnabled: overrides?.memoryEnabled ?? memoryEnabled(),
      mcpConnectionIds: overrides?.mcpConnectionIds ?? mcpIds(),
      subAgentIds: overrides?.subAgentIds ?? subAgentIds(),
      skills: overrides?.skills ?? skills(),
      capabilities: overrides?.capabilities ?? capabilities(),
      recordRevision,
    };
  }

  async function persistNow(recordRevision = false, overrides?: PersistOverrides) {
    if (autosaveTimer) {
      clearTimeout(autosaveTimer);
      autosaveTimer = undefined;
    }
    const payload = buildPersistPayload(
      props.agent?.name ?? props.repoAgent?.name ?? "Untitled agent",
      recordRevision,
      overrides,
    );
    pendingSaves += 1;
    setSaveState("saving");
    setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      const updated = await serverCall(
        updateProjectAgent({
          data: [props.projectID, target.id, payload],
        }),
      );
      if (pendingSaves === 1) {
        if (props.onAgentUpdated) props.onAgentUpdated(updated);
        else await props.onChanged();
        if (!autosaveTimer) setSaveState("saved");
      }
    } catch (cause) {
      if (pendingSaves === 1 && !autosaveTimer) setSaveState("idle");
      setError(errorText(cause));
    } finally {
      pendingSaves = Math.max(0, pendingSaves - 1);
    }
  }

  function scheduleAutosave() {
    setSaveState("saving");
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => void persistNow(false), 800);
  }

  return {
    name,
    setName,
    description,
    setDescription,
    instructions,
    setInstructions,
    modelId,
    setModelId,
    reasoningEffort,
    setReasoningEffort,
    memoryEnabled,
    setMemoryEnabled,
    mcpIds,
    setMcpIds,
    subAgentIds,
    setSubAgentIds,
    skills,
    setSkills,
    capabilities,
    setCapabilities,
    saveState,
    setSaveState,
    error,
    setError,
    lastPrUrl,
    setLastPrUrl,
    lastBranch,
    setLastBranch,
    selectedMastraRoot,
    setSelectedMastraRoot,
    historyOpen,
    setHistoryOpen,
    diffVersion,
    setDiffVersion,
    syncFromProps,
    persistNow,
    scheduleAutosave,
    cancelPendingAutosave: () => {
      if (autosaveTimer) {
        clearTimeout(autosaveTimer);
        autosaveTimer = undefined;
      }
      setSaveState("idle");
    },
    flushPendingAutosave: async () => {
      if (autosaveTimer) await persistNow(false);
    },
  };
}

export type AgentDraftState = ReturnType<typeof useAgentDraftState>;

export function useAgentRepoActions(props: AgentStudioDetailProps, draft: AgentDraftState) {
  const [publishing, setPublishing] = createSignal(false);
  const [syncingRepo, setSyncingRepo] = createSignal(false);
  const [uploading, setUploading] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const ensureTarget = () => props.agent ?? props.onEnsureMaterialized();

  return {
    publishing,
    syncingRepo,
    uploading,
    deleting,
    handleFileUpload: (file: File | undefined) =>
      file
        ? runGuardedAction(uploading, setUploading, draft.setError, async () => {
            const target = await ensureTarget();
            const updated = await serverCall(
              uploadProjectAgentKnowledge({
                data: [
                  props.projectID,
                  target.id,
                  {
                    fileName: file.name,
                    mediaType: file.type || "application/octet-stream",
                    base64: await fileToBase64(file),
                  },
                ],
              }),
            );
            if (props.onAgentUpdated) props.onAgentUpdated(updated);
            else await props.onChanged();
          })
        : Promise.resolve(),
    async removeKnowledge(docID: string) {
      if (!props.agent) return;
      draft.setError("");
      try {
        const updated = await serverCall(
          deleteProjectAgentKnowledge({ data: [props.projectID, props.agent.id, docID] }),
        );
        if (props.onAgentUpdated) props.onAgentUpdated(updated);
        else await props.onChanged();
      } catch (cause) {
        draft.setError(errorText(cause));
      }
    },
    publishFastPath: () =>
      runGuardedAction(publishing, setPublishing, draft.setError, async () => {
        const target = await ensureTarget();
        await draft.flushPendingAutosave();
        const result = await serverCall(
          publishProjectAgentToRepo({
            data: [props.projectID, target.id, draft.selectedMastraRoot()],
          }),
        );
        draft.setLastPrUrl(result.prUrl);
        draft.setLastBranch(result.branch);
        await props.onChanged();
      }),
    syncFromRepo: () =>
      props.agent
        ? runGuardedAction(syncingRepo, setSyncingRepo, draft.setError, async () => {
            draft.cancelPendingAutosave();
            const updated = await serverCall(
              syncProjectAgentFromRepo({ data: [props.projectID, props.agent?.id ?? ""] }),
            );
            if (props.onAgentUpdated) props.onAgentUpdated(updated);
            else await props.onChanged();
            draft.syncFromProps();
          })
        : Promise.resolve(),
    handleDelete: () =>
      props.agent
        ? runGuardedAction(
            deleting,
            setDeleting,
            draft.setError,
            async () => {
              await serverCall(
                deleteProjectAgent({ data: [props.projectID, props.agent?.id ?? ""] }),
              );
              await props.onDeleted();
            },
            false,
          )
        : Promise.resolve(),
  };
}
