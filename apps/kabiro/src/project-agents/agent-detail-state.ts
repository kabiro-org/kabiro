import { createEffect, createSignal, onCleanup } from "solid-js";
import {
  DEFAULT_AGENT_CAPABILITIES,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentSkill,
  type ProjectAgentView,
  type RepoAgentSummary,
} from "#domain/project/agents";
import {
  deleteProjectAgent,
  deleteProjectAgentKnowledge,
  publishProjectAgentToRepo,
  syncProjectAgentFromRepo,
  updateProjectAgent,
  uploadProjectAgentKnowledge,
} from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { errorText, fileToBase64 } from "./agent-detail-helpers";
import type { AgentStudioDetailProps } from "./agent-studio-detail";

export type PersistOverrides = {
  instructions?: string;
  modelId?: string | null;
  memoryEnabled?: boolean;
  mcpConnectionIds?: string[];
  subAgentIds?: string[];
  skills?: ProjectAgentSkill[];
  capabilities?: ProjectAgentCapabilities;
};

function resolveInitialModel(
  agent: ProjectAgentView | undefined,
  repoAgent: RepoAgentSummary | undefined,
): string {
  if (agent) return agent.modelId ?? "";
  const rm = repoAgent?.model;
  if (!rm) return "";
  return rm.includes("/") ? rm.split("/").slice(1).join("/") : rm;
}

function resolveInitialTemp(
  agent: ProjectAgentView | undefined,
  repoAgent: RepoAgentSummary | undefined,
): string {
  if (agent?.temperature !== null && agent?.temperature !== undefined) {
    return String(agent.temperature);
  }
  if (repoAgent?.temperature !== null && repoAgent?.temperature !== undefined) {
    return String(repoAgent.temperature);
  }
  return "";
}

function parseTemperature(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? Math.min(2, Math.max(0, n)) : null;
}

function readInitialDraftValues(props: AgentStudioDetailProps) {
  return {
    name: props.agent?.name ?? props.repoAgent?.name ?? "Agent",
    description: props.agent?.description ?? props.repoAgent?.description ?? "",
    instructions:
      props.agent?.instructions ??
      props.repoAgent?.instructions ??
      props.repoAgent?.instructionsPreview ??
      "",
    modelId: resolveInitialModel(props.agent, props.repoAgent),
    temperature: resolveInitialTemp(props.agent, props.repoAgent),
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

function createDraftSignals(props: AgentStudioDetailProps) {
  const init = readInitialDraftValues(props);
  const [name, setName] = createSignal(init.name);
  const [description, setDescription] = createSignal(init.description);
  const [instructions, setInstructions] = createSignal(init.instructions);
  const [modelId, setModelId] = createSignal(init.modelId);
  const [temperature, setTemperature] = createSignal(init.temperature);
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

  function syncFromProps() {
    const next = readInitialDraftValues(props);
    setName(next.name);
    setDescription(next.description);
    setInstructions(next.instructions);
    setModelId(next.modelId);
    setTemperature(
      props.agent?.temperature !== null && props.agent?.temperature !== undefined
        ? String(props.agent.temperature)
        : "",
    );
    setMemoryEnabled(next.memoryEnabled);
    setMcpIds(next.mcpIds);
    setSubAgentIds(next.subAgentIds);
    setSkills(next.skills);
    setCapabilities(next.capabilities);
    setLastPrUrl(next.lastPrUrl);
    setLastBranch(next.lastBranch);
    setSelectedMastraRoot(next.mastraRoot);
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
    temperature,
    setTemperature,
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
  };
}

export function useAgentDraftState(props: AgentStudioDetailProps) {
  const s = createDraftSignals(props);
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSyncedKey = "";
  let pendingSaves = 0;

  onCleanup(() => {
    if (autosaveTimer) clearTimeout(autosaveTimer);
  });

  createEffect(
    () => `${props.activeOptionKey}:${props.agent?.updatedAt ?? "repo"}`,
    () => {
      const switchedAgent = props.activeOptionKey !== lastSyncedKey;
      lastSyncedKey = props.activeOptionKey;
      if (switchedAgent) {
        if (autosaveTimer) clearTimeout(autosaveTimer);
        s.setSaveState("idle");
        s.setError("");
        s.setHistoryOpen(false);
        s.setDiffVersion(null);
      }
      if (switchedAgent || (s.saveState() !== "saving" && !autosaveTimer)) s.syncFromProps();
    },
  );

  async function persistNow(recordRevision = false, overrides?: PersistOverrides) {
    if (autosaveTimer) {
      clearTimeout(autosaveTimer);
      autosaveTimer = undefined;
    }
    pendingSaves += 1;
    s.setSaveState("saving");
    s.setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      await serverCall(
        updateProjectAgent({
          data: [
            props.projectID,
            target.id,
            {
              name: s.name().trim() || target.name,
              description: s.description().trim(),
              instructions: overrides?.instructions ?? s.instructions(),
              modelId:
                overrides?.modelId !== undefined ? overrides.modelId : s.modelId().trim() || null,
              temperature: parseTemperature(s.temperature()),
              memoryEnabled: overrides?.memoryEnabled ?? s.memoryEnabled(),
              mcpConnectionIds: overrides?.mcpConnectionIds ?? s.mcpIds(),
              subAgentIds: overrides?.subAgentIds ?? s.subAgentIds(),
              skills: overrides?.skills ?? s.skills(),
              capabilities: overrides?.capabilities ?? s.capabilities(),
              recordRevision,
            },
          ],
        }),
      );
      if (pendingSaves === 1) {
        await props.onChanged();
        if (!autosaveTimer) s.setSaveState("saved");
      }
    } catch (cause) {
      if (pendingSaves === 1 && !autosaveTimer) s.setSaveState("idle");
      s.setError(errorText(cause));
    } finally {
      pendingSaves = Math.max(0, pendingSaves - 1);
    }
  }

  function scheduleAutosave() {
    s.setSaveState("saving");
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => void persistNow(false), 800);
  }

  return {
    ...s,
    persistNow,
    scheduleAutosave,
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

  async function handleFileUpload(file: File | undefined) {
    if (!file || uploading()) return;
    setUploading(true);
    draft.setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      const base64 = await fileToBase64(file);
      await serverCall(
        uploadProjectAgentKnowledge({
          data: [
            props.projectID,
            target.id,
            { fileName: file.name, mediaType: file.type || "application/octet-stream", base64 },
          ],
        }),
      );
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    } finally {
      setUploading(false);
    }
  }

  async function removeKnowledge(docID: string) {
    if (!props.agent) return;
    draft.setError("");
    try {
      await serverCall(
        deleteProjectAgentKnowledge({ data: [props.projectID, props.agent.id, docID] }),
      );
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    }
  }

  async function publishFastPath() {
    if (publishing()) return;
    setPublishing(true);
    draft.setError("");
    try {
      const target = props.agent ?? (await props.onEnsureMaterialized());
      await draft.flushPendingAutosave();
      const result = await serverCall(
        publishProjectAgentToRepo({
          data: [props.projectID, target.id, draft.selectedMastraRoot()],
        }),
      );
      draft.setLastPrUrl(result.prUrl);
      draft.setLastBranch(result.branch);
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    } finally {
      setPublishing(false);
    }
  }

  async function syncFromRepo() {
    if (!props.agent || syncingRepo()) return;
    setSyncingRepo(true);
    draft.setError("");
    try {
      await serverCall(syncProjectAgentFromRepo({ data: [props.projectID, props.agent.id] }));
      await props.onChanged();
    } catch (cause) {
      draft.setError(errorText(cause));
    } finally {
      setSyncingRepo(false);
    }
  }

  async function handleDelete() {
    if (!props.agent || deleting()) return;
    setDeleting(true);
    draft.setError("");
    try {
      await serverCall(deleteProjectAgent({ data: [props.projectID, props.agent.id] }));
      await props.onDeleted();
    } catch (cause) {
      draft.setError(errorText(cause));
      setDeleting(false);
    }
  }

  return {
    publishing,
    syncingRepo,
    uploading,
    deleting,
    handleFileUpload,
    removeKnowledge,
    publishFastPath,
    syncFromRepo,
    handleDelete,
  };
}
