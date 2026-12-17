import { createContext, createMemo, createStore, onCleanup, untrack, useContext } from "solid-js";
import type {
  AgentEvalView,
  ContentWriteOutcome,
  ProjectAgentChatMessage,
  StudioEvalUpsert,
} from "#domain/project-agents";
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
type QualitySubTab = "evals" | "traces";

type BusyKey = "saving" | "uploading" | "runningEvals" | "runningRepoSuite";

export function useAgentWorkbench(props: AgentStudioDetailProps) {
  const initialInstr = () => ({
    instructions: props.agent.instructions,
    error: "",
    lastOutcome: null as ContentWriteOutcome | null,
  });
  const [instr, setInstr] = createStore(() => {
    void props.agent.slug;
    return initialInstr();
  }, untrack(initialInstr));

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
  const initialReplay = untrack(() => props.replayPrompt);
  const hasReplay = Boolean(initialReplay?.id && initialReplay.text);

  const [state, setState] = createStore({
    workbenchTab: (hasReplay ? "chat" : "configure") as DetailTab,
    qualitySubTab: "evals" as QualitySubTab,
    threadId: hasReplay ? newChatThreadId() : (initialThread?.id ?? newChatThreadId()),
    chatInput: hasReplay ? (initialReplay?.text ?? "") : "",
    replayHintVisible: hasReplay,
    compareMode: false,
    sending: false,
    saving: false,
    uploading: false,
    runningEvals: false,
    runningRepoSuite: false,
    liveVoiceSession: null as LiveVoiceSession | null,
  });
  const [turns, setTurns] = createStore<AgentStudioChatTurn[]>(
    !hasReplay && initialThread ? hydrateThreadTurns(initialRuns, initialThread.id) : [],
  );

  const patch = (partial: Partial<typeof state>) =>
    setState((s) => {
      Object.assign(s, partial);
    });
  const patchInstr = (partial: Partial<typeof instr>) =>
    setInstr((s) => {
      Object.assign(s, partial);
    });

  const closeLiveVoice = () => {
    const current = state.liveVoiceSession;
    if (!current) return;
    patch({ liveVoiceSession: null });
    current.audio.destroy();
  };
  onCleanup(closeLiveVoice);

  const dirty = () => instr.instructions.trim() !== props.agent.instructions.trim();
  const chatThreads = createMemo(() => buildChatThreads(agentChatRuns()));
  const hasVoiceAdapter = () =>
    props.agent.runtime?.kind === "http" && Boolean(props.agent.runtime.voiceWsPath);
  const voiceReady = () => hasVoiceAdapter() && props.workspaceAwake;
  const compareMode = () => (props.agent.hasWorkspaceChanges ? state.compareMode : false);

  const patchTurn = (turnId: string, update: (item: AgentStudioChatTurn) => void) =>
    setTurns((list) => {
      const target = list.find((item) => item.id === turnId);
      if (target) update(target);
    });

  async function runAction(
    action: () => Promise<ContentWriteOutcome | undefined>,
    busyKey?: BusyKey,
  ): Promise<boolean> {
    if (busyKey && state[busyKey]) return false;
    if (busyKey) patch({ [busyKey]: true });
    patchInstr({ error: "" });
    try {
      const outcome = await action();
      if (outcome) patchInstr({ lastOutcome: outcome });
      await props.onChanged();
      return true;
    } catch (cause) {
      patchInstr({ error: errorText(cause) });
      return false;
    } finally {
      if (busyKey) patch({ [busyKey]: false });
    }
  }

  function startLiveVoice() {
    if (!voiceReady() || state.liveVoiceSession) return;
    patchInstr({ error: "" });
    const onAudioEvent: LiveVoiceAudioEvents = {};
    const audio = createDuplexAudioEngine({
      onMicPcmBase64: (b64, rms) => onAudioEvent.onMicPcmBase64?.(b64, rms),
      onPlaybackIdle: () => onAudioEvent.onPlaybackIdle?.(),
      onAudioBlocked: (blocked) => onAudioEvent.onAudioBlocked?.(blocked),
      onTrackEnded: () => onAudioEvent.onTrackEnded?.(),
    });
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    patch({
      liveVoiceSession: {
        wsUrl: `${proto}//${window.location.host}/api/project-agents/${encodeURIComponent(props.projectID)}/agents/${encodeURIComponent(props.agent.slug)}/voice/live`,
        audio,
        onAudioEvent,
      },
    });
  }

  async function sendChat(event?: Event) {
    event?.preventDefault();
    const message = state.chatInput.trim();
    if (!message || state.sending) return;
    const activeTid = state.threadId || newChatThreadId();
    const history: ProjectAgentChatMessage[] = turns.map(({ role, content }) => ({
      role,
      content,
    }));
    const assistantTurnId = crypto.randomUUID();
    patchInstr({ error: "" });
    patch({ sending: true, threadId: activeTid, chatInput: "", replayHintVisible: false });
    setTurns((list) => {
      list.push(
        { id: crypto.randomUUID(), role: "user", content: message },
        { id: assistantTurnId, role: "assistant", content: "", steps: [] },
      );
    });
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
          onDelta: (text) =>
            patchTurn(activeAssistantTurnId, (item) => {
              item.content += text;
            }),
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
      patchInstr({ error: msg });
    } finally {
      patch({ sending: false });
    }
  }

  return {
    state,
    patch,
    instr,
    patchInstr,
    dirty,
    turns,
    chatThreads,
    compareMode,
    hasVoiceAdapter,
    voiceReady,
    closeLiveVoice,
    startLiveVoice,
    sendChat,
    setWorkbenchTab: (next: DetailTab) => {
      if (next !== "chat") closeLiveVoice();
      patch({ workbenchTab: next });
    },
    resetInstructions: () => patchInstr({ instructions: props.agent.instructions, error: "" }),
    saveInstructions: () => {
      if (!dirty() || !props.agent.instructionsPath) return Promise.resolve(false);
      return runAction(
        () =>
          saveProjectAgentInstructions({
            data: [props.projectID, props.agent.slug, { instructions: instr.instructions }],
          }),
        "saving",
      );
    },
    handleFileUpload: (file: File | undefined) =>
      file
        ? runAction(
            async () =>
              uploadProjectAgentKnowledge({
                data: [
                  props.projectID,
                  props.agent.slug,
                  {
                    fileName: file.name,
                    mediaType: file.type || "application/octet-stream",
                    base64: await fileToBase64(file),
                  },
                ],
              }),
            "uploading",
          )
        : Promise.resolve(false),
    removeKnowledge: (docPath: string) =>
      runAction(() =>
        deleteProjectAgentKnowledge({ data: [props.projectID, props.agent.slug, docPath] }),
      ),
    loadThreadTurns: (tid: string) => {
      patch({ threadId: tid });
      setTurns(() => hydrateThreadTurns(agentChatRuns(), tid));
    },
    resetChat: () => {
      patch({ threadId: newChatThreadId() });
      setTurns(() => []);
    },
    commitLiveVoiceTurn: (turn: { userText: string; assistantText: string }) =>
      setTurns((list) => {
        if (turn.userText)
          list.push({ id: crypto.randomUUID(), role: "user", content: turn.userText });
        if (turn.assistantText)
          list.push({ id: crypto.randomUUID(), role: "assistant", content: turn.assistantText });
      }),
    upsertEval: (item: StudioEvalUpsert) =>
      runAction(() => upsertProjectAgentEval({ data: [props.projectID, props.agent.slug, item] })),
    removeEval: (evalKey: string) =>
      runAction(() =>
        deleteProjectAgentEval({ data: [props.projectID, props.agent.slug, evalKey] }),
      ),
    runEvals: (evalKey?: string) =>
      runAction(async () => {
        await runProjectAgentEvals({
          data: evalKey
            ? [props.projectID, props.agent.slug, evalKey]
            : [props.projectID, props.agent.slug],
        });
        return undefined;
      }, "runningEvals"),
    runRepoEvalSuite: () =>
      runAction(async () => {
        await runProjectAgentRepoEvalSuite({ data: [props.projectID, props.agent.slug] });
        return undefined;
      }, "runningRepoSuite"),
    async importEvalBatch(
      cases: readonly StudioEvalUpsert[],
      onProgress: (done: number, total: number) => void,
    ): Promise<{ created: number; failed: number; error?: string }> {
      patchInstr({ error: "" });
      if (cases.length === 0) return { created: 0, failed: 0 };
      onProgress(0, cases.length);
      try {
        const outcome = await upsertProjectAgentEvalBatch({
          data: [props.projectID, props.agent.slug, [...cases]],
        });
        patchInstr({ lastOutcome: outcome });
        onProgress(cases.length, cases.length);
        await props.onChanged();
        return { created: outcome.count, failed: 0 };
      } catch (cause) {
        const message = errorText(cause);
        patchInstr({ error: message });
        return { created: 0, failed: cases.length, error: message };
      }
    },
  };
}

export interface AgentDetailContextValue {
  readonly detail: AgentStudioDetailProps;
  readonly wb: ReturnType<typeof useAgentWorkbench>;
  readonly agentEvals: () => readonly AgentEvalView[];
  readonly activeModelLabel: () => string;
  readonly modelMismatch: () => string | undefined;
  readonly onGenerateEvals: () => void;
}

export const AgentDetailContext = createContext<AgentDetailContextValue>();
export const useAgentDetailContext = (): AgentDetailContextValue => useContext(AgentDetailContext);
