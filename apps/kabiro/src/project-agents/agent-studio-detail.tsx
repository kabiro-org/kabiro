import { diffWords } from "diff";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import {
  DEFAULT_AGENT_CAPABILITIES,
  isAgentSyncedWithRepo,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentChatMessage,
  type ProjectAgentEvalView,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentSkill,
  type ProjectAgentView,
  type ProjectMcpOption,
  type RepoAgentSummary,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import { plainErrorMessage } from "../command-error";
import { formatTime, t } from "../i18n/client";
import { Icon } from "../icon";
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
} from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { ChoiceSelect } from "../ui/select";
import { SettingsScopeTabs } from "../ui/settings-controls";
import { AgentExtensionsStrip } from "./agent-extensions-strip";
import { AgentOrb } from "./agent-orb";
import { AgentStudioChatPane, type AgentStudioChatTurn } from "./agent-studio-chat-pane";
import { AgentStudioEvalsPane } from "./agent-studio-evals-pane";
import { formatBytes, type ParsedEvalCase } from "./format";

export interface UnifiedAgentOption {
  key: string;
  name: string;
  slug: string;
  published: boolean;
}

export interface AgentStudioDetailProps {
  projectID: string;
  /** Materialized DB agent if present, or undefined when viewing a read-only repo agent prior to first edit/chat. */
  agent: ProjectAgentView | undefined;
  /** Matching repository agent on default branch, if present. */
  repoAgent: RepoAgentSummary | undefined;
  allAgents: readonly ProjectAgentView[];
  switcherOptions: readonly UnifiedAgentOption[];
  activeOptionKey: string;
  onSelectOption: (key: string) => void;
  onEnsureMaterialized: () => Promise<ProjectAgentView>;
  evals: readonly ProjectAgentEvalView[];
  runs: readonly ProjectAgentRunView[];
  mcps: readonly ProjectMcpOption[];
  mastraRoots: readonly string[];
  repoTargetFolders: readonly string[];
  repoTools: readonly RepoToolSummary[];
  repoWorkflows: readonly RepoWorkflowSummary[];
  repoProcessors: readonly RepoProcessorSummary[];
  repoScorers: readonly RepoScorerSummary[];
  installedMastraPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  workspaceAwake: boolean;
  defaultModelId: string | null;
  availableModels: readonly string[];
  canPublishToRepo: boolean;
  replayPrompt?: { id: string; text: string } | undefined;
  onBack: () => void;
  onToggleSidebar: () => void;
  onChanged: () => Promise<void>;
  onDeleted: () => Promise<void>;
  onIntegrateWithAI: (input: { title: string; prompt: string }) => void;
  onBuildCodeTool: () => void;
  onOpenSection: (section: "tools" | "workflows") => void;
  onOpenSystem?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
}

type WorkbenchTab = "chat" | "evals";

function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file."));
    reader.readAsDataURL(file);
  });
}

function wordDiffParts(before: string, after: string) {
  return diffWords(before, after);
}

export function AgentStudioDetail(props: AgentStudioDetailProps) {
  const [workbenchTab, setWorkbenchTab] = createSignal<WorkbenchTab>("chat");

  const initialName = () => props.agent?.name ?? props.repoAgent?.name ?? "Agent";
  const initialDesc = () => props.agent?.description ?? props.repoAgent?.description ?? "";
  const initialInstructions = () =>
    props.agent?.instructions ??
    props.repoAgent?.instructions ??
    props.repoAgent?.instructionsPreview ??
    "";
  const initialModel = () => {
    if (props.agent) return props.agent.modelId ?? "";
    const rm = props.repoAgent?.model;
    if (!rm) return "";
    return rm.includes("/") ? rm.split("/").slice(1).join("/") : rm;
  };
  const initialSkills = () => props.agent?.skills ?? props.repoAgent?.skills ?? [];
  const knowledgeDocs = () => props.agent?.knowledgeDocs ?? props.repoAgent?.knowledgeDocs ?? [];
  const initialCapabilities = (): ProjectAgentCapabilities =>
    normalizeProjectAgentCapabilities(
      props.agent?.capabilities ?? props.repoAgent?.capabilities ?? DEFAULT_AGENT_CAPABILITIES,
    );

  // Editable draft fields
  const [name, setName] = createSignal(initialName());
  const [description, setDescription] = createSignal(initialDesc());
  const [instructions, setInstructions] = createSignal(initialInstructions());
  const [modelId, setModelId] = createSignal<string>(initialModel());
  const [temperature, setTemperature] = createSignal<string>(
    props.agent?.temperature !== null && props.agent?.temperature !== undefined
      ? String(props.agent.temperature)
      : props.repoAgent?.temperature !== null && props.repoAgent?.temperature !== undefined
        ? String(props.repoAgent.temperature)
        : "",
  );
  const [memoryEnabled, setMemoryEnabled] = createSignal(props.agent?.memoryEnabled ?? true);
  const [mcpIds, setMcpIds] = createSignal<string[]>(props.agent?.mcpConnectionIds ?? []);
  const [subAgentIds, setSubAgentIds] = createSignal<string[]>(props.agent?.subAgentIds ?? []);
  const [skills, setSkills] = createSignal<ProjectAgentSkill[]>(initialSkills());
  const [capabilities, setCapabilities] = createSignal<ProjectAgentCapabilities>(
    initialCapabilities(),
  );
  const [speakReplies, setSpeakReplies] = createSignal(false);

  // Autosave & action state
  const [saveState, setSaveState] = createSignal<"idle" | "saving" | "saved">("idle");
  const [error, setError] = createSignal("");
  const [publishing, setPublishing] = createSignal(false);
  const [syncingRepo, setSyncingRepo] = createSignal(false);
  const [uploading, setUploading] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const [lastPrUrl, setLastPrUrl] = createSignal<string | null>(
    props.agent?.publishedPrUrl ?? null,
  );
  const [lastBranch, setLastBranch] = createSignal<string | null>(
    props.agent?.publishedBranch ?? null,
  );
  const [selectedMastraRoot, setSelectedMastraRoot] = createSignal<string>(
    props.repoAgent?.mastraRoot ?? props.mastraRoots[0] ?? "src/mastra",
  );

  // Simple 2-option Integrate dialog (only when repo has no Mastra folder yet)
  const [integrateOpen, setIntegrateOpen] = createSignal(false);
  const [integrateMode, setIntegrateMode] = createSignal<"auto" | "folder">("auto");
  const [integrateFolder, setIntegrateFolder] = createSignal<string>(
    props.repoTargetFolders[0] ?? "",
  );

  // Prompt history modal/panel
  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [diffVersion, setDiffVersion] = createSignal<number | null>(null);

  // Chat state
  const [threadId, setThreadId] = createSignal<string>("");
  const [turns, setTurns] = createSignal<AgentStudioChatTurn[]>([]);
  const [chatInput, setChatInput] = createSignal("");
  const [replayHintVisible, setReplayHintVisible] = createSignal(false);
  const [compareMode, setCompareMode] = createSignal(false);
  const [sending, setSending] = createSignal(false);

  // Inline Skill & Eval forms (collapsed by default when items exist)
  const [skillFormOpen, setSkillFormOpen] = createSignal(false);
  const [newSkillName, setNewSkillName] = createSignal("");
  const [newSkillContent, setNewSkillContent] = createSignal("");
  const [evalFormOpen, setEvalFormOpen] = createSignal(false);
  const [evalName, setEvalName] = createSignal("");
  const [evalPrompt, setEvalPrompt] = createSignal("");
  const [evalExpected, setEvalExpected] = createSignal("");
  const [runningEvals, setRunningEvals] = createSignal(false);
  const [generatingEvals, setGeneratingEvals] = createSignal(false);

  let fileInputRef: HTMLInputElement | undefined;
  let chatScrollRef: HTMLDivElement | undefined;
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSyncedKey = "";

  onCleanup(() => {
    if (autosaveTimer) clearTimeout(autosaveTimer);
  });

  // Sync draft signals when switching between agents (not mid-keystroke)
  createEffect(
    () => `${props.activeOptionKey}:${props.agent?.updatedAt ?? "repo"}`,
    () => {
      const key = props.activeOptionKey;
      const switchedAgent = key !== lastSyncedKey;
      lastSyncedKey = key;
      if (switchedAgent) {
        if (autosaveTimer) clearTimeout(autosaveTimer);
        setSaveState("idle");
        setError("");
        setHistoryOpen(false);
        setDiffVersion(null);
      }
      if (switchedAgent || (saveState() !== "saving" && !autosaveTimer)) {
        setName(initialName());
        setDescription(initialDesc());
        setInstructions(initialInstructions());
        setModelId(initialModel());
        setTemperature(
          props.agent?.temperature !== null && props.agent?.temperature !== undefined
            ? String(props.agent.temperature)
            : "",
        );
        setMemoryEnabled(props.agent?.memoryEnabled ?? true);
        setMcpIds(props.agent?.mcpConnectionIds ?? []);
        setSubAgentIds(props.agent?.subAgentIds ?? []);
        setSkills(initialSkills());
        setCapabilities(initialCapabilities());
        setLastPrUrl(props.agent?.publishedPrUrl ?? null);
        setLastBranch(props.agent?.publishedBranch ?? null);
        setSelectedMastraRoot(props.repoAgent?.mastraRoot ?? props.mastraRoots[0] ?? "src/mastra");
      }
    },
  );

  // Lean 2-state status: Published vs Draft + quiet drift notice
  const isPublished = createMemo(() => {
    const repo = props.repoAgent;
    if (!repo) return false;
    return isAgentSyncedWithRepo(
      {
        description: description(),
        instructions: instructions(),
        skills: skills(),
        knowledgeDocs: knowledgeDocs(),
        capabilities: capabilities(),
      },
      repo,
    );
  });

  // Show quiet "Updated in repository" hint only when an already-published DB draft differs from main
  const hasRepoDrift = createMemo(() => {
    if (!props.agent || !props.repoAgent) return false;
    if (isPublished()) return false;
    return Boolean(props.agent.publishedAt);
  });

  // Hydrate persistent Studio chat threads (strictly exclude production OTel traces!)
  const agentChatRuns = createMemo(() => {
    const agentId = props.agent?.id;
    if (!agentId) return [];
    return props.runs
      .filter((r) => r.agentId === agentId && r.kind === "chat" && r.source !== "production")
      .slice()
      .reverse();
  });

  const chatThreads = createMemo(() => {
    const byId = new Map<string, { id: string; label: string; count: number; lastAt: string }>();
    for (const run of agentChatRuns()) {
      const tid = run.threadId ?? "default";
      const existing = byId.get(tid);
      if (!existing) {
        byId.set(tid, {
          id: tid,
          label: run.inputText.slice(0, 42) || t("desktop.agentsChatThreadLabel"),
          count: 1,
          lastAt: run.createdAt,
        });
      } else {
        existing.count += 1;
        existing.lastAt = run.createdAt;
      }
    }
    return [...byId.values()].reverse();
  });

  function loadThreadTurns(tid: string) {
    const filtered = agentChatRuns().filter((r) => (r.threadId ?? "default") === tid);
    const hydrated: AgentStudioChatTurn[] = [];
    for (const run of filtered) {
      hydrated.push({ id: `${run.id}-u`, role: "user", content: run.inputText });
      hydrated.push({
        id: `${run.id}-a`,
        role: "assistant",
        content: run.outputText,
        durationMs: run.durationMs,
        tokens:
          run.inputTokens !== null || run.outputTokens !== null
            ? (run.inputTokens ?? 0) + (run.outputTokens ?? 0)
            : undefined,
        steps: run.steps,
        error: run.errorMessage ?? undefined,
      });
    }
    setThreadId(tid);
    setTurns(hydrated);
  }

  createEffect(
    () => props.activeOptionKey,
    () => {
      const threads = chatThreads();
      if (threads[0]) {
        loadThreadTurns(threads[0].id);
      } else {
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

  const agentEvals = createMemo(() => {
    const id = props.agent?.id;
    if (id) return props.evals.filter((e) => e.agentId === id);
    // Preview repo evals before materialization
    return (props.repoAgent?.evals ?? []).map((e, idx) => ({
      id: `repo-eval-${idx}`,
      projectId: props.projectID,
      agentId: "",
      name: e.name,
      prompt: e.prompt,
      expected: e.expected,
      lastStatus: "pending" as const,
      lastScore: null,
      lastOutput: null,
      lastReason: null,
      lastDurationMs: null,
      lastRunAt: null,
      createdAt: "",
      updatedAt: "",
    }));
  });

  const otherAgents = createMemo(() => props.allAgents.filter((a) => a.id !== props.agent?.id));

  const parsedTemp = () => {
    const raw = temperature().trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(2, Math.max(0, n)) : null;
  };

  let pendingSaves = 0;

  async function persistNow(
    recordRevision = false,
    overrides?: {
      instructions?: string;
      modelId?: string | null;
      memoryEnabled?: boolean;
      mcpConnectionIds?: string[];
      subAgentIds?: string[];
      skills?: ProjectAgentSkill[];
      capabilities?: ProjectAgentCapabilities;
    },
  ) {
    if (autosaveTimer) {
      clearTimeout(autosaveTimer);
      autosaveTimer = undefined;
    }
    pendingSaves += 1;
    setSaveState("saving");
    setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      await serverCall(
        updateProjectAgent({
          data: [
            props.projectID,
            target.id,
            {
              name: name().trim() || target.name,
              description: description().trim(),
              instructions: overrides?.instructions ?? instructions(),
              modelId:
                overrides?.modelId !== undefined ? overrides.modelId : modelId().trim() || null,
              temperature: parsedTemp(),
              memoryEnabled: overrides?.memoryEnabled ?? memoryEnabled(),
              mcpConnectionIds: overrides?.mcpConnectionIds ?? mcpIds(),
              subAgentIds: overrides?.subAgentIds ?? subAgentIds(),
              skills: overrides?.skills ?? skills(),
              capabilities: overrides?.capabilities ?? capabilities(),
              recordRevision,
            },
          ],
        }),
      );
      if (pendingSaves === 1) {
        await props.onChanged();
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
    autosaveTimer = setTimeout(() => {
      void persistNow(false);
    }, 800);
  }

  async function handleFileUpload(file: File | undefined) {
    if (!file || uploading()) return;
    setUploading(true);
    setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      const base64 = await fileToBase64(file);
      await serverCall(
        uploadProjectAgentKnowledge({
          data: [
            props.projectID,
            target.id,
            {
              fileName: file.name,
              mediaType: file.type || "application/octet-stream",
              base64,
            },
          ],
        }),
      );
      await props.onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setUploading(false);
      if (fileInputRef) fileInputRef.value = "";
    }
  }

  async function removeKnowledge(docID: string) {
    if (!props.agent) return;
    setError("");
    try {
      await serverCall(
        deleteProjectAgentKnowledge({ data: [props.projectID, props.agent.id, docID] }),
      );
      await props.onChanged();
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  function addSkill() {
    const title = newSkillName().trim();
    const content = newSkillContent().trim();
    if (!title || !content) return;
    const nextSkills = [...skills(), { id: crypto.randomUUID(), name: title, content }];
    setSkills(nextSkills);
    setNewSkillName("");
    setNewSkillContent("");
    setSkillFormOpen(false);
    void persistNow(false, { skills: nextSkills });
  }

  function removeSkill(id: string) {
    const nextSkills = skills().filter((s) => s.id !== id);
    setSkills(nextSkills);
    void persistNow(false, { skills: nextSkills });
  }

  async function sendChat(event?: Event) {
    event?.preventDefault();
    const message = chatInput().trim();
    if (!message || sending()) return;
    setSending(true);
    setError("");
    const activeTid = threadId() || `thread-${crypto.randomUUID().slice(0, 8)}`;
    setThreadId(activeTid);
    const history: ProjectAgentChatMessage[] = turns().map((item) => ({
      role: item.role,
      content: item.content,
    }));
    const userTurnId = crypto.randomUUID();
    const assistantTurnId = crypto.randomUUID();
    setTurns((prev) => [
      ...prev,
      { id: userTurnId, role: "user", content: message },
      { id: assistantTurnId, role: "assistant", content: "", steps: [] },
    ]);
    setChatInput("");
    setReplayHintVisible(false);
    queueMicrotask(() => {
      if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
    });

    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      if (autosaveTimer) await persistNow(false);

      if (compareMode() && props.repoAgent && !isPublished()) {
        const compared = await serverCall(
          compareProjectAgentPrompt({ data: [props.projectID, target.id, message] }),
        );
        setTurns((prev) =>
          prev.map((item) =>
            item.id === assistantTurnId
              ? {
                  ...item,
                  content: compared.draft.outputText,
                  durationMs: compared.draft.durationMs,
                  tokens: compared.draft.tokens ?? undefined,
                  comparison: {
                    published: {
                      outputText: compared.published.outputText,
                      durationMs: compared.published.durationMs,
                      tokens: compared.published.tokens,
                    },
                    draft: {
                      outputText: compared.draft.outputText,
                      durationMs: compared.draft.durationMs,
                      tokens: compared.draft.tokens,
                    },
                  },
                }
              : item,
          ),
        );
        return;
      }

      const response = await fetch(
        `/api/project-agents/${encodeURIComponent(props.projectID)}/agents/${encodeURIComponent(target.id)}/chat/stream`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify({ threadId: activeTid, message, history }),
        },
      );
      if (!response.ok || !response.body) {
        const failure = await response.json().catch(() => null);
        const msg =
          failure &&
          typeof failure === "object" &&
          "error" in failure &&
          typeof failure.error === "string"
            ? failure.error
            : `Chat failed (${response.status}).`;
        throw new Error(msg);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamError: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary).trim();
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          if (!frame) continue;
          const dataLines = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim());
          if (dataLines.length === 0) continue;
          try {
            const payload = JSON.parse(dataLines.join("\n")) as
              | { type: "delta"; text: string }
              | { type: "step"; step: ProjectAgentRunStep }
              | { type: "done"; run: ProjectAgentRunView }
              | { type: "error"; message: string };
            if (payload.type === "delta") {
              setTurns((prev) =>
                prev.map((item) =>
                  item.id === assistantTurnId
                    ? { ...item, content: `${item.content}${payload.text}` }
                    : item,
                ),
              );
              queueMicrotask(() => {
                if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
              });
            } else if (payload.type === "step") {
              setTurns((prev) =>
                prev.map((item) =>
                  item.id === assistantTurnId
                    ? { ...item, steps: [...(item.steps ?? []), payload.step] }
                    : item,
                ),
              );
            } else if (payload.type === "done") {
              const run = payload.run;
              speakPreviewText(run.outputText);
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
            } else if (payload.type === "error") {
              streamError = payload.message;
            }
          } catch {
            /* Ignore malformed SSE heartbeat frames. */
          }
        }
      }

      if (streamError) throw new Error(streamError);
      await props.onChanged();
    } catch (cause) {
      const msg = errorText(cause);
      setTurns((prev) =>
        prev.map((item) =>
          item.id === assistantTurnId ? { ...item, content: item.content, error: msg } : item,
        ),
      );
      setError(msg);
    } finally {
      setSending(false);
      queueMicrotask(() => {
        if (chatScrollRef) chatScrollRef.scrollTop = chatScrollRef.scrollHeight;
      });
    }
  }

  async function addEval(event: Event) {
    event.preventDefault();
    if (!evalName().trim() || !evalPrompt().trim() || !evalExpected().trim()) return;
    setError("");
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
      setError(errorText(cause));
    }
  }

  async function importEvalBatch(
    cases: readonly ParsedEvalCase[],
    onProgress: (done: number, total: number) => void,
  ): Promise<{ created: number; failed: number; error?: string }> {
    setError("");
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
                {
                  name: item.name,
                  prompt: item.prompt,
                  expected: item.expected,
                },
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
    if (firstError) setError(firstError);
    return { created, failed, ...(firstError ? { error: firstError } : {}) };
  }

  async function runEvals(evalID?: string) {
    if (runningEvals()) return;
    setRunningEvals(true);
    setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      if (autosaveTimer) await persistNow(false);
      await serverCall(
        runProjectAgentEvals({
          data: evalID ? [props.projectID, target.id, evalID] : [props.projectID, target.id],
        }),
      );
      await props.onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setRunningEvals(false);
    }
  }

  async function generateEvals() {
    if (generatingEvals()) return;
    setGeneratingEvals(true);
    setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      if (autosaveTimer) await persistNow(false);
      await serverCall(generateProjectAgentEvals({ data: [props.projectID, target.id] }));
      await props.onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setGeneratingEvals(false);
    }
  }

  async function removeEval(evalID: string) {
    setError("");
    try {
      await serverCall(deleteProjectAgentEval({ data: [props.projectID, evalID] }));
      await props.onChanged();
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  async function publishFastPath() {
    if (publishing()) return;
    setPublishing(true);
    setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      if (autosaveTimer) await persistNow(false);
      const result = await serverCall(
        publishProjectAgentToRepo({
          data: [props.projectID, target.id, selectedMastraRoot()],
        }),
      );
      setLastPrUrl(result.prUrl);
      setLastBranch(result.branch);
      await props.onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPublishing(false);
    }
  }

  function submitIntegrateWithAI() {
    const slug = slugifyAgentName(name());
    const targetHint =
      integrateMode() === "folder" && integrateFolder()
        ? `Place the Mastra setup inside \`${integrateFolder()}/src/mastra/\` (using \`${integrateFolder()}/src/mastra/agents/${slug}/\`).`
        : `Inspect the repository structure and place \`src/mastra/agents/${slug}/\` where it fits the architecture best (e.g. inside the relevant backend app/package in a monorepo, or \`src/mastra/\` in a single-package repo).`;

    const skillLines =
      skills().length > 0
        ? `\n\nSkills:\n${skills()
            .map((s) => `- **${s.name}**: ${s.content.slice(0, 600)}`)
            .join("\n")}`
        : "";
    const docLines =
      knowledgeDocs().length > 0
        ? `\n\nKnowledge files (${knowledgeDocs().length}):\n${knowledgeDocs()
            .map((d) => `- **${d.name}**:\n${d.content.slice(0, 1200)}`)
            .join("\n")}`
        : "";
    const evalLines =
      agentEvals().length > 0
        ? `\n\nEval cases (${agentEvals().length}) for \`evals.json\`:\n${JSON.stringify(
            agentEvals().map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
            null,
            2,
          )}`
        : "";

    setIntegrateOpen(false);
    props.onIntegrateWithAI({
      title: `Integrate agent: ${name()}`,
      prompt: [
        `Integrate the project agent **${name()}** (\`${slug}\`) into this repository using \`@mastra/core\`.`,
        targetHint,
        "",
        `Description: ${description() || "N/A"}`,
        `Model: ${modelId() || props.defaultModelId || "project default"}`,
        "",
        "System instructions (`instructions.md`):",
        "```markdown",
        instructions(),
        "```",
        skillLines,
        docLines,
        evalLines,
        "",
        "Create standard file-based Mastra files (`config.ts`, `instructions.md`, sibling `skills/`, `knowledge/`, `evals.json`) plus `<mastraRoot>/index.ts` and `<mastraRoot>/telemetry.ts` (if missing) pre-wired to Kabiro's OTLP/HTTP JSON `/v1/traces` intake via `KABIRO_OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` (tagging `gen_ai.agent.name` and `gen_ai.prompt.version` — never hardcoding secret hook URLs in Git). Install `@mastra/core` if missing, wire the agent cleanly into the project's existing server/API/workflow structure, add an automated test running the `evals.json` checks, and verify build & tests pass.",
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }

  async function syncFromRepo() {
    if (!props.agent || syncingRepo()) return;
    setSyncingRepo(true);
    setError("");
    try {
      await serverCall(syncProjectAgentFromRepo({ data: [props.projectID, props.agent.id] }));
      await props.onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSyncingRepo(false);
    }
  }

  async function handleDelete() {
    if (!props.agent || deleting()) return;
    setDeleting(true);
    setError("");
    try {
      await serverCall(deleteProjectAgent({ data: [props.projectID, props.agent.id] }));
      await props.onDeleted();
    } catch (cause) {
      setError(errorText(cause));
      setDeleting(false);
    }
  }

  function toggleMcp(id: string) {
    const prev = mcpIds();
    const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
    setMcpIds(next);
    void persistNow(false, { mcpConnectionIds: next });
  }

  function toggleSubAgent(id: string) {
    const prev = subAgentIds();
    const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
    setSubAgentIds(next);
    void persistNow(false, { subAgentIds: next });
  }

  function toggleRepoTool(toolId: string) {
    const current = capabilities();
    const nextTools = current.tools.includes(toolId)
      ? current.tools.filter((id) => id !== toolId)
      : [...current.tools, toolId];
    const nextCaps = normalizeProjectAgentCapabilities({ ...current, tools: nextTools });
    setCapabilities(nextCaps);
    void persistNow(false, { capabilities: nextCaps });
  }

  function updateCapabilities(next: ProjectAgentCapabilities) {
    const normalized = normalizeProjectAgentCapabilities(next);
    setCapabilities(normalized);
    void persistNow(false, { capabilities: normalized });
  }

  const voiceActive = () => Boolean(capabilities().voice && capabilities().voice?.mode !== "off");

  function speakPreviewText(raw: string) {
    if (!speakReplies() || !voiceActive() || typeof window === "undefined") return;
    const synth = window.speechSynthesis;
    if (!synth || !raw.trim()) return;
    const clean = raw
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_`#>]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 600);
    if (!clean) return;
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(clean);
    const lang = capabilities().voice?.language;
    if (lang && lang !== "auto") utterance.lang = lang;
    synth.speak(utterance);
  }

  const hasMastraInRepo = () => props.mastraRoots.length > 0;
  const revisions = () => props.agent?.revisions ?? [];

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent">
      {/* Clean Focus Top Bar */}
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-transparent px-5 py-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            class="inline-grid size-7 cursor-pointer place-items-center rounded-sm border border-line-subtle bg-window text-ink-muted hover:border-line-accent hover:text-ink"
            title={t("desktop.agentsToggleSidebar")}
            aria-label={t("desktop.agentsToggleSidebar")}
            onClick={props.onToggleSidebar}
          >
            <Icon name="agent-panel" />
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-1 text-xs font-medium text-ink-muted hover:bg-window hover:text-ink"
            onClick={props.onBack}
          >
            ← {t("desktop.agentsStudioHome")}
          </button>
          <span class="text-xs text-ink-faint">/</span>

          <AgentOrb seed={slugifyAgentName(name())} size={18} />
          <Show
            when={props.switcherOptions.length > 1}
            fallback={
              <h1 class="m-0 truncate font-sans text-sm font-semibold text-ink">{name()}</h1>
            }
          >
            <h1 class="sr-only">{name()}</h1>
            <ChoiceSelect
              aria-label={t("desktop.agentsNavAgents")}
              class="min-h-7 max-w-[220px] py-0.5 text-xs font-semibold"
              value={props.activeOptionKey}
              options={props.switcherOptions.map((opt) => ({ value: opt.key, label: opt.name }))}
              onChange={(next) => props.onSelectOption(next)}
            />
          </Show>

          {/* Calm 2-state pill: Published vs Draft */}
          <span
            class={`rounded-pill px-2 py-0.5 text-[11px] font-medium ${
              isPublished()
                ? "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-ink"
                : "bg-card-subtle text-ink-muted"
            }`}
          >
            {isPublished() ? t("desktop.agentsStatusPublished") : t("desktop.agentsStatusDraft")}
          </span>

          <Show when={saveState() !== "idle"}>
            <span class="text-[11px] text-ink-faint">
              {saveState() === "saving" ? t("desktop.agentsSaving") : t("desktop.agentsSaved")}
            </span>
          </Show>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Show when={props.onOpenSystem}>
            <button
              type="button"
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm border border-line-subtle bg-window px-2.5 text-xs font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink [&_svg]:size-3.5"
              onClick={() => props.onOpenSystem?.()}
            >
              <Icon name="system" />
              <span>{t("desktop.agentsOpenInSystem")}</span>
            </button>
          </Show>
          <Show when={lastPrUrl()}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noreferrer"
                class="inline-flex h-7.5 items-center gap-1 rounded-sm border border-line-subtle bg-window px-2.5 text-xs font-medium text-river-deep no-underline hover:border-line-accent"
              >
                <span>{t("desktop.agentsOpenPr")}</span>
                <Icon name="external" />
              </a>
            )}
          </Show>

          <Show when={hasMastraInRepo() && props.mastraRoots.length > 1}>
            <ChoiceSelect
              aria-label={t("desktop.agentsPublishTargetRoot")}
              class="min-h-7.5 py-0.5 font-mono text-[11px]"
              value={selectedMastraRoot()}
              options={props.mastraRoots.map((root) => ({ value: root, label: root }))}
              onChange={(next) => setSelectedMastraRoot(next)}
            />
          </Show>

          <Show
            when={hasMastraInRepo()}
            fallback={
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                onClick={() => setIntegrateOpen(true)}
              >
                <Icon name="agent" />
                <span>{t("desktop.agentsIntegrateButton")}</span>
              </Button>
            }
          >
            <Show when={props.canPublishToRepo}>
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                disabled={publishing()}
                onClick={() => void publishFastPath()}
              >
                <Icon name="external" />
                <span>
                  {publishing() ? t("desktop.agentsPublishing") : t("desktop.agentsPublishToRepo")}
                </span>
              </Button>
            </Show>
          </Show>
        </div>
      </header>

      {/* Quiet status/error banners */}
      <Show when={error()}>
        {(msg) => (
          <div
            class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
            role="alert"
          >
            {msg()}
          </div>
        )}
      </Show>

      <Show when={hasRepoDrift()}>
        <div class="flex items-center justify-between gap-3 border-b border-line-subtle bg-accent/50 px-5 py-2 text-xs text-ink">
          <span>
            {t("desktop.agentsRepoDriftNotice")} ({props.repoAgent?.path})
          </span>
          <Button
            type="button"
            class="quiet-button h-6.5 px-2.5 text-[11px]"
            disabled={syncingRepo()}
            onClick={() => void syncFromRepo()}
          >
            {t("desktop.agentsRepoDriftSync")}
          </Button>
        </div>
      </Show>

      <Show when={lastBranch() && !error()}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] px-5 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsPublishedSuccess", { branch: lastBranch() ?? "" })}</span>
          <Show when={lastPrUrl()}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noreferrer"
                class="font-medium text-river-deep underline"
              >
                {t("desktop.agentsOpenPr")} →
              </a>
            )}
          </Show>
        </div>
      </Show>

      {/* 2-Column Split: Left = Calm Scrollable Agent Document ("Who is this agent?"), Right = Live Workbench ("Does it work?") */}
      <div class="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
        {/* LEFT COLUMN: Single calm scrollable document — zero nested tabs, zero clunky accordions */}
        <div class="min-h-0 overflow-y-auto border-b border-line-subtle bg-transparent px-7 py-6 lg:border-r lg:border-b-0">
          <div class="mx-auto grid max-w-2xl gap-6">
            {/* 1. Identity with Signature Character Orb */}
            <div class="flex items-start gap-3.5">
              <AgentOrb
                seed={slugifyAgentName(name())}
                size={40}
                status={isPublished() ? "published" : "draft"}
                class="mt-1"
              />
              <div class="grid min-w-0 flex-1 gap-0.5">
                <input
                  type="text"
                  class="w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! font-sans text-2xl font-semibold tracking-tight text-ink shadow-none! focus:bg-card! focus:px-2! focus:outline-none focus:ring-1 focus:ring-line-accent"
                  aria-label={t("desktop.agentsFieldName")}
                  value={name()}
                  onInput={(e) => {
                    setName(e.currentTarget.value);
                    scheduleAutosave();
                  }}
                />
                <input
                  type="text"
                  class="w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! text-sm text-ink-muted shadow-none! focus:bg-card! focus:px-2! focus:text-ink focus:outline-none focus:ring-1 focus:ring-line-accent"
                  aria-label={t("desktop.agentsFieldDescription")}
                  placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
                  value={description()}
                  onInput={(e) => {
                    setDescription(e.currentTarget.value);
                    scheduleAutosave();
                  }}
                />
              </div>
            </div>

            {/* 2. System Prompt (Hero!) */}
            <section class="grid gap-2">
              <div class="flex items-center justify-between gap-2">
                <label
                  for="agent-instructions-input"
                  class="text-xs font-semibold tracking-wide text-ink-soft uppercase"
                >
                  {t("desktop.agentsFieldInstructions")}
                </label>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    class="cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-card hover:text-ink"
                    onClick={() => void persistNow(true)}
                  >
                    {t("desktop.agentsSaveMilestone")}
                  </button>
                  <Show when={revisions().length > 0}>
                    <button
                      type="button"
                      class="cursor-pointer rounded-sm border border-line-subtle bg-card px-2 py-0.5 font-mono text-[11px] text-ink-soft hover:border-line-accent hover:text-ink"
                      onClick={() => setHistoryOpen((v) => !v)}
                    >
                      v{revisions().at(-1)?.version ?? 1} · {t("desktop.agentsRevisionsHeading")}
                    </button>
                  </Show>
                </div>
              </div>

              <textarea
                id="agent-instructions-input"
                rows={11}
                class="min-h-[240px] w-full resize-y rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink focus:border-line-accent focus:outline-none"
                placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
                value={instructions()}
                onInput={(e) => {
                  setInstructions(e.currentTarget.value);
                  scheduleAutosave();
                }}
              />

              {/* Prompt history & inline word diff panel when opened */}
              <Show when={historyOpen() && revisions().length > 0}>
                <div class="grid gap-1 border-y border-line-subtle py-2.5">
                  <div class="flex items-center justify-between pb-1">
                    <span class="text-xs font-semibold text-ink">
                      {t("desktop.agentsRevisionsHeading")}
                    </span>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                      aria-label="Close prompt history"
                      onClick={() => setHistoryOpen(false)}
                    >
                      ×
                    </button>
                  </div>
                  <div class="divide-y divide-line-subtle">
                    <For each={revisions().slice().reverse().slice(0, 6)}>
                      {(rev) => {
                        const prevRev = () => {
                          const list = revisions();
                          const idx = list.findIndex((r) => r.version === rev.version);
                          return idx > 0 ? list[idx - 1] : undefined;
                        };
                        const diffMeta = createMemo(() => {
                          const draft = instructions();
                          if (rev.instructions !== draft) {
                            return {
                              label: t("desktop.agentsRevisionsDiffVsDraft", {
                                version: rev.version,
                              }),
                              parts: wordDiffParts(rev.instructions, draft),
                            };
                          }
                          const prior = prevRev();
                          if (prior && prior.instructions !== rev.instructions) {
                            return {
                              label: t("desktop.agentsRevisionsDiffVsPrev", {
                                from: prior.version,
                                to: rev.version,
                              }),
                              parts: wordDiffParts(prior.instructions, rev.instructions),
                            };
                          }
                          return null;
                        });
                        const isShowingDiff = () => diffVersion() === rev.version;
                        return (
                          <div class="grid gap-1.5 py-2 text-xs">
                            <div class="flex items-center justify-between gap-2">
                              <span class="font-mono text-[11px] font-semibold text-ink">
                                v{rev.version} · {formatTime(rev.savedAt)}
                                <Show when={rev.evalTotal && rev.evalTotal > 0}>
                                  <span class="ml-1.5 font-normal text-ink-muted">
                                    ({rev.evalPassed ?? 0}/{rev.evalTotal})
                                  </span>
                                </Show>
                              </span>
                              <div class="flex items-center gap-2">
                                <Show when={Boolean(diffMeta())}>
                                  <button
                                    type="button"
                                    class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-ink-muted hover:text-ink"
                                    onClick={() =>
                                      setDiffVersion(isShowingDiff() ? null : rev.version)
                                    }
                                  >
                                    {isShowingDiff()
                                      ? t("desktop.agentsRevisionsDiffHide")
                                      : t("desktop.agentsRevisionsDiffShow")}
                                  </button>
                                </Show>
                                <button
                                  type="button"
                                  class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-river-deep hover:underline"
                                  onClick={() => {
                                    setInstructions(rev.instructions);
                                    if (rev.modelId !== undefined) setModelId(rev.modelId ?? "");
                                    void persistNow(false, {
                                      instructions: rev.instructions,
                                      ...(rev.modelId !== undefined
                                        ? { modelId: rev.modelId ?? null }
                                        : {}),
                                    });
                                  }}
                                >
                                  {t("desktop.agentsRevisionsRestore")}
                                </button>
                              </div>
                            </div>
                            <Show when={isShowingDiff() && diffMeta()}>
                              {(meta) => (
                                <div class="grid gap-1 pt-0.5">
                                  <span class="font-mono text-[10.5px] text-ink-faint">
                                    {meta().label}
                                  </span>
                                  <div class="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-2.5 py-2 font-sans text-xs leading-relaxed text-ink-soft">
                                    <For each={meta().parts}>
                                      {(part) => (
                                        <Show
                                          when={part.added || part.removed}
                                          fallback={<span>{part.value}</span>}
                                        >
                                          <span
                                            data-diff-kind={part.added ? "add" : "del"}
                                            class="rounded-[2px] px-0.5 data-[diff-kind=add]:bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] data-[diff-kind=add]:text-ink data-[diff-kind=del]:bg-[color-mix(in_srgb,var(--color-danger)_16%,transparent)] data-[diff-kind=del]:text-ink-muted data-[diff-kind=del]:line-through"
                                          >
                                            {part.value}
                                          </span>
                                        </Show>
                                      )}
                                    </For>
                                  </div>
                                </div>
                              )}
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </div>
              </Show>
            </section>

            {/* 3. Reference docs */}
            <section class="grid gap-2.5 border-t border-line-subtle pt-5">
              <div class="flex items-center justify-between gap-2">
                <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
                  {t("desktop.agentsConfigKnowledge")} ({knowledgeDocs().length})
                </h2>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".md,.markdown,.txt,.pdf,.docx,.csv,.json"
                  class="sr-only"
                  onChange={(e) => void handleFileUpload(e.currentTarget.files?.[0])}
                />
                <button
                  type="button"
                  class="inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink disabled:opacity-50 [&_svg]:size-3.5"
                  title={t("desktop.agentsKnowledgeHint")}
                  disabled={uploading()}
                  onClick={() => fileInputRef?.click()}
                >
                  <Icon name="attachment" />
                  <span>
                    {uploading()
                      ? t("desktop.agentsKnowledgeUploading")
                      : t("desktop.agentsKnowledgeUpload")}
                  </span>
                </button>
              </div>
              <p class="m-0 text-xs leading-relaxed text-ink-muted">
                {t("desktop.agentsKnowledgeHint")}
              </p>

              <Show
                when={knowledgeDocs().length > 0}
                fallback={
                  <p class="m-0 text-xs text-ink-faint">{t("desktop.agentsKnowledgeEmpty")}</p>
                }
              >
                <div class="grid gap-1.5">
                  <For each={knowledgeDocs()}>
                    {(doc) => (
                      <div class="flex items-center justify-between gap-3 rounded-md border border-line-subtle bg-card px-3 py-2">
                        <div class="flex min-w-0 items-center gap-2">
                          <Icon name="file" />
                          <span class="truncate text-xs font-medium text-ink">{doc.name}</span>
                          <span class="font-mono text-[11px] text-ink-faint">
                            {formatBytes(doc.bytes)}
                          </span>
                        </div>
                        <Show when={props.agent}>
                          <button
                            type="button"
                            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                            aria-label={`Remove ${doc.name}`}
                            onClick={() => void removeKnowledge(doc.id)}
                          >
                            ×
                          </button>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </section>

            {/* 4. Tools, MCPs, Sub-Agents & Skills */}
            <section class="grid gap-4 border-t border-line-subtle pt-5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
                  {t("desktop.agentsConfigTools")} · {t("desktop.agentsConfigSkills")}
                </h2>
                <div class="flex items-center gap-1">
                  <button
                    type="button"
                    class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                    onClick={() => setSkillFormOpen((v) => !v)}
                  >
                    <Icon name="plus" />
                    <span>{t("desktop.agentsSkillsNewToggle")}</span>
                  </button>
                  <button
                    type="button"
                    class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                    onClick={props.onBuildCodeTool}
                  >
                    <Icon name="ide" />
                    <span>{t("desktop.agentsBuildCodeTool")}</span>
                  </button>
                </div>
              </div>

              {/* Project MCPs & Callable Sub-Agents as clean interactive pills */}
              <Show when={props.mcps.length > 0 || otherAgents().length > 0}>
                <div class="flex flex-wrap gap-1.5">
                  <For each={props.mcps}>
                    {(mcp) => {
                      const active = () => mcpIds().includes(mcp.id);
                      return (
                        <button
                          type="button"
                          class={`inline-flex cursor-pointer items-center gap-1.5 rounded-pill border px-2.5 py-1 text-xs font-medium transition-colors ${
                            active()
                              ? "border-line-accent bg-accent text-river-deep"
                              : "border-line-subtle bg-card text-ink-muted hover:text-ink"
                          }`}
                          onClick={() => toggleMcp(mcp.id)}
                        >
                          <Icon name="link" />
                          <span>{mcp.name}</span>
                        </button>
                      );
                    }}
                  </For>
                  <For each={otherAgents()}>
                    {(sub) => {
                      const active = () => subAgentIds().includes(sub.id);
                      return (
                        <button
                          type="button"
                          class={`inline-flex cursor-pointer items-center gap-1.5 rounded-pill border py-1 pr-2.5 pl-1.5 text-xs font-medium transition-colors ${
                            active()
                              ? "border-line-accent bg-accent text-river-deep"
                              : "border-line-subtle bg-card text-ink-muted hover:text-ink"
                          }`}
                          onClick={() => toggleSubAgent(sub.id)}
                        >
                          <AgentOrb seed={sub.slug} size={16} />
                          <span>{sub.name}</span>
                        </button>
                      );
                    }}
                  </For>
                </div>
              </Show>

              {/* Discovered Repository Tools (toggleable per agent) & Workflows */}
              <Show when={props.repoTools.length > 0 || props.repoWorkflows.length > 0}>
                <div class="flex flex-wrap items-center gap-2">
                  <For each={props.repoTools}>
                    {(tool) => {
                      const active = () => capabilities().tools.includes(tool.id);
                      return (
                        <div
                          data-active={active() ? "true" : "false"}
                          class="inline-flex items-center overflow-hidden rounded-xl border border-line-subtle bg-card shadow-control transition-all hover:border-line-accent data-[active=true]:border-line-accent data-[active=true]:bg-accent"
                        >
                          <button
                            type="button"
                            title={tool.description || tool.path}
                            class="inline-flex cursor-pointer items-center gap-2 border-0 bg-transparent py-1.5 pr-2 pl-1.5 font-mono text-xs text-ink"
                            onClick={() => toggleRepoTool(tool.id)}
                          >
                            <span
                              class={`inline-grid size-6 place-items-center rounded-lg [&_svg]:size-3.5 ${
                                active() ? "bg-window text-river-deep" : "bg-code text-ink-soft"
                              }`}
                            >
                              <Icon name={active() ? "check" : "ide"} />
                            </span>
                            <span class={active() ? "font-semibold text-river-deep" : "text-ink"}>
                              {tool.name}
                            </span>
                          </button>
                          <button
                            type="button"
                            class="cursor-pointer border-0 border-l border-line-subtle bg-transparent px-2 py-1.5 text-[11px] text-ink-faint hover:text-ink"
                            title={tool.path}
                            aria-label={`Inspect ${tool.name}`}
                            onClick={() => props.onOpenSection("tools")}
                          >
                            ↗
                          </button>
                        </div>
                      );
                    }}
                  </For>
                  <For each={props.repoWorkflows}>
                    {(wf) => (
                      <button
                        type="button"
                        class="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-line-subtle bg-card py-1.5 pr-3 pl-1.5 text-xs font-medium text-ink shadow-control transition-all hover:border-line-accent hover:text-river-deep"
                        onClick={() => props.onOpenSection("workflows")}
                      >
                        <span class="inline-grid size-6 place-items-center rounded-lg bg-accent text-river-deep [&_svg]:size-3.5">
                          <Icon name="epic" />
                        </span>
                        <span>{wf.name}</span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              {/* Skills (always flat & visible) */}
              <div class="grid gap-2">
                <For each={skills()}>
                  {(skill) => (
                    <div class="grid gap-1 rounded-md border border-line-subtle bg-card px-3 py-2.5">
                      <div class="flex items-center justify-between gap-2">
                        <strong class="text-xs font-semibold text-ink">{skill.name}</strong>
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                          aria-label={`Remove ${skill.name}`}
                          onClick={() => removeSkill(skill.id)}
                        >
                          ×
                        </button>
                      </div>
                      <p class="m-0 whitespace-pre-wrap text-xs text-ink-muted">{skill.content}</p>
                    </div>
                  )}
                </For>

                <Show when={skillFormOpen()}>
                  <div class="grid gap-2 rounded-md border border-line-subtle bg-card p-3 shadow-card">
                    <div class="flex gap-2">
                      <Input
                        class="h-8 flex-1 text-xs"
                        placeholder={t("desktop.agentsSkillsNamePlaceholder")}
                        value={newSkillName()}
                        onValueChange={(value) => setNewSkillName(value)}
                      />
                      <Button
                        type="button"
                        class="primary-button h-8 flex-none px-3 text-xs"
                        disabled={!newSkillName().trim() || !newSkillContent().trim()}
                        onClick={addSkill}
                      >
                        {t("desktop.agentsSkillsAdd")}
                      </Button>
                    </div>
                    <textarea
                      rows={3}
                      class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2 text-xs text-ink focus:border-line-accent focus:outline-none"
                      placeholder={t("desktop.agentsSkillsContentPlaceholder")}
                      value={newSkillContent()}
                      onInput={(e) => setNewSkillContent(e.currentTarget.value)}
                    />
                  </div>
                </Show>
              </div>
            </section>

            {/* 5. Model & Settings (single compact calm row) */}
            <section class="grid gap-3 border-t border-line-subtle pt-5 pb-4">
              <div class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
                <label class="grid gap-1">
                  <span class="text-xs font-medium text-ink-muted">
                    {t("desktop.agentsFieldModel")}
                  </span>
                  <ChoiceSelect
                    aria-label={t("desktop.agentsFieldModel")}
                    class="w-full text-xs"
                    value={modelId()}
                    options={[
                      {
                        value: "",
                        label: props.defaultModelId
                          ? t("desktop.agentsFieldModelDefault", { model: props.defaultModelId })
                          : t("desktop.agentsFieldModelFallback"),
                      },
                      ...props.availableModels.map((m) => ({ value: m, label: m })),
                    ]}
                    onChange={(next) => {
                      setModelId(next);
                      void persistNow(false, { modelId: next.trim() || null });
                    }}
                  />
                </label>

                <label class="grid gap-1">
                  <span class="text-xs font-medium text-ink-muted">
                    {t("desktop.agentsFieldTemperature")}
                  </span>
                  <Input
                    type="number"
                    step="0.1"
                    min="0"
                    max="2"
                    class="h-8.5 text-xs"
                    placeholder="0.3"
                    value={temperature()}
                    onValueChange={(value) => {
                      setTemperature(value);
                      scheduleAutosave();
                    }}
                  />
                </label>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-2">
                <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
                  <Checkbox
                    checked={memoryEnabled()}
                    onCheckedChange={(checked) => {
                      const next = Boolean(checked);
                      setMemoryEnabled(next);
                      void persistNow(false, { memoryEnabled: next });
                    }}
                  />
                  <span>{t("desktop.agentsFieldMemory")}</span>
                </label>

                <Show when={props.agent}>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent px-2 py-1 text-xs text-ink-faint hover:text-[var(--color-danger)]"
                    disabled={deleting()}
                    onClick={() => void handleDelete()}
                  >
                    {t("desktop.agentsDeleteAgent")}
                  </button>
                </Show>
              </div>
            </section>

            {/* VOICE, CHANNELS & SAFETY (Low/no-code Mastra integrations) */}
            <AgentExtensionsStrip
              agentName={name()}
              agentSlug={props.agent?.slug ?? slugifyAgentName(name())}
              mastraRoot={props.repoAgent?.mastraRoot || props.mastraRoots[0] || "src/mastra"}
              capabilities={capabilities()}
              installedPackages={props.installedMastraPackages}
              configuredEnvKeys={props.configuredEnvKeys}
              repoProcessors={props.repoProcessors}
              repoScorers={props.repoScorers}
              onChangeCapabilities={updateCapabilities}
              onWireExtension={props.onIntegrateWithAI}
              onOpenSettings={props.onOpenSettings}
            />
          </div>
        </div>

        {/* RIGHT COLUMN: Live Workbench ("Does it work?") — native UI SDK segmented switcher */}
        <div class="flex min-h-0 flex-col bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-2">
            <div class="flex items-center gap-2.5">
              <SettingsScopeTabs
                label={t("desktop.agentsTabChat")}
                value={workbenchTab()}
                options={[
                  { id: "chat", label: t("desktop.agentsTabChat") },
                  { id: "evals", label: `${t("desktop.agentsTabEvals")} (${agentEvals().length})` },
                ]}
                onChange={(next) => setWorkbenchTab(next)}
              />
              <Show when={props.repoAgent}>
                <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-window px-2 py-0.5 text-[10.5px] font-medium text-ink-muted">
                  <span
                    class={`size-1.5 rounded-full ${
                      props.workspaceAwake ? "bg-[var(--color-success)]" : "bg-ink-faint"
                    }`}
                  />
                  <span>
                    {props.workspaceAwake
                      ? t("desktop.agentsRuntimeWorkspace")
                      : t("desktop.agentsRuntimePreview")}
                  </span>
                </span>
              </Show>
            </div>

            <Show when={workbenchTab() === "chat"}>
              <div class="flex items-center gap-1.5">
                <Show when={voiceActive()}>
                  <button
                    type="button"
                    data-active={speakReplies() ? "true" : "false"}
                    class="inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                    onClick={() => {
                      const next = !speakReplies();
                      setSpeakReplies(next);
                      if (!next && typeof window !== "undefined") {
                        window.speechSynthesis?.cancel();
                      }
                    }}
                  >
                    <Icon name="mic" />
                    <span>
                      {speakReplies()
                        ? t("desktop.agentsVoiceSpeakStop")
                        : t("desktop.agentsVoiceSpeakReplies")}
                    </span>
                  </button>
                </Show>
                <Show when={props.repoAgent && !isPublished()}>
                  <button
                    type="button"
                    data-active={compareMode() ? "true" : "false"}
                    class="cursor-pointer rounded-pill border border-line-subtle bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                    onClick={() => setCompareMode((v) => !v)}
                  >
                    {t("desktop.agentsChatCompareMain")}
                  </button>
                </Show>
                <Show when={chatThreads().length > 1}>
                  <ChoiceSelect
                    aria-label={t("desktop.agentsChatThreadLabel")}
                    class="min-h-7 max-w-[180px] py-0.5 text-xs"
                    value={threadId()}
                    options={chatThreads().map((item) => ({
                      value: item.id,
                      label: `${item.label} (${item.count})`,
                    }))}
                    onChange={(next) => loadThreadTurns(next)}
                  />
                </Show>
                <Show when={turns().length > 0}>
                  <button
                    type="button"
                    class="cursor-pointer rounded-sm border border-line-subtle bg-window px-2 py-1 text-xs text-ink-muted hover:text-ink"
                    onClick={() => {
                      setThreadId(`thread-${crypto.randomUUID().slice(0, 8)}`);
                      setTurns([]);
                    }}
                  >
                    {t("desktop.agentsChatReset")}
                  </button>
                </Show>
              </div>
            </Show>
          </div>

          <Show
            when={workbenchTab() === "chat"}
            fallback={
              <AgentStudioEvalsPane
                evals={agentEvals()}
                canManage={Boolean(props.agent)}
                running={runningEvals()}
                generating={generatingEvals()}
                formOpen={evalFormOpen()}
                onFormOpenChange={setEvalFormOpen}
                evalName={evalName()}
                onEvalNameChange={setEvalName}
                evalPrompt={evalPrompt()}
                onEvalPromptChange={setEvalPrompt}
                evalExpected={evalExpected()}
                onEvalExpectedChange={setEvalExpected}
                onGenerate={() => void generateEvals()}
                onRun={(evalID) => void runEvals(evalID)}
                onDelete={(evalID) => void removeEval(evalID)}
                onSubmitAdd={(event) => void addEval(event)}
                onImportBatch={(cases, onProgress) => importEvalBatch(cases, onProgress)}
              />
            }
          >
            <AgentStudioChatPane
              agentName={name()}
              hasModel={Boolean(props.defaultModelId || modelId())}
              replayHintVisible={replayHintVisible()}
              onDismissReplayHint={() => setReplayHintVisible(false)}
              turns={turns()}
              starterEvals={agentEvals()}
              chatInput={chatInput()}
              onChatInputChange={setChatInput}
              sending={sending()}
              onSend={(event) => void sendChat(event)}
              onTryStarter={(prompt) => {
                setChatInput(prompt);
                void sendChat();
              }}
              onOpenSettings={props.onOpenSettings}
              scrollRef={(el) => {
                chatScrollRef = el;
              }}
            />
          </Show>
        </div>
      </div>

      {/* Super simple 2-option Integrate dialog (only shown when repo has no Mastra folder yet) */}
      <Dialog open={integrateOpen()} onOpenChange={setIntegrateOpen}>
        <DialogBackdrop />
        <DialogContent class="max-w-md">
          <div class="flex items-center justify-between gap-3">
            <DialogTitle>{t("desktop.agentsIntegrateTitle")}</DialogTitle>
            <DialogClose class="quiet-button size-7 p-0">
              <Icon name="close" />
            </DialogClose>
          </div>

          <p class="m-0 mt-2 text-xs leading-relaxed text-ink-muted">
            {t("desktop.agentsIntegrateBody")}
          </p>

          <div class="mt-4 grid gap-2.5">
            <button
              type="button"
              class={`grid cursor-pointer gap-0.5 rounded-lg border p-3 text-left transition-colors ${
                integrateMode() === "auto"
                  ? "border-line-accent bg-accent/50"
                  : "border-line-subtle bg-card hover:border-line-accent"
              }`}
              onClick={() => setIntegrateMode("auto")}
            >
              <span class="text-xs font-semibold text-ink">
                {t("desktop.agentsIntegrateAutoLabel")}
              </span>
              <span class="text-xs text-ink-muted">{t("desktop.agentsIntegrateAutoDesc")}</span>
            </button>

            <div
              class={`grid gap-2 rounded-lg border p-3 transition-colors ${
                integrateMode() === "folder"
                  ? "border-line-accent bg-accent/50"
                  : "border-line-subtle bg-card"
              }`}
            >
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 text-left text-xs font-semibold text-ink"
                onClick={() => setIntegrateMode("folder")}
              >
                {t("desktop.agentsIntegrateFolderLabel")}
              </button>
              <Show when={integrateMode() === "folder"}>
                <ChoiceSelect
                  aria-label={t("desktop.agentsIntegrateFolderLabel")}
                  class="w-full font-mono text-xs"
                  value={integrateFolder()}
                  options={[
                    { value: "", label: t("desktop.agentsIntegrateFolderRoot") },
                    ...props.repoTargetFolders.map((folder) => ({ value: folder, label: folder })),
                  ]}
                  onChange={(next) => setIntegrateFolder(next)}
                />
              </Show>
            </div>
          </div>

          <div class="mt-5 flex justify-end gap-2">
            <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
            <Button
              type="button"
              class="primary-button h-8 px-3.5 text-xs"
              onClick={submitIntegrateWithAI}
            >
              <Icon name="agent" />
              <span>{t("desktop.agentsIntegrateSubmit")}</span>
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
