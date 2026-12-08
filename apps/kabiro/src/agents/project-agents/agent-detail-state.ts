import { createEffect, createSignal, onCleanup } from "solid-js";
import {
  DEFAULT_AGENT_CAPABILITIES,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentSkill,
} from "#domain/project/agents";
import {
  deleteProjectAgent,
  deleteProjectAgentKnowledge,
  publishProjectAgentToRepo,
  syncProjectAgentFromRepo,
  updateProjectAgent,
  uploadProjectAgentKnowledge,
} from "../../platform/server-functions/project-agents";
import { serverCall } from "../../platform/server-functions/result";
import { errorText, fileToBase64, runGuardedAction } from "./agent-detail-helpers";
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

function readInitialDraftValues(props: AgentStudioDetailProps) {
  const temp = props.agent?.temperature ?? props.repoAgent?.temperature;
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
    temperature: temp !== null && temp !== undefined ? String(temp) : "",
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
    setTemperature(next.temperature);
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
        if (autosaveTimer) clearTimeout(autosaveTimer);
        setSaveState("idle");
        setError("");
        setHistoryOpen(false);
        setDiffVersion(null);
      }
      if (switchedAgent || (saveState() !== "saving" && !autosaveTimer)) syncFromProps();
    },
  );

  async function persistNow(recordRevision = false, overrides?: PersistOverrides) {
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
              temperature: (() => {
                const n = Number(temperature().trim());
                return temperature().trim() && Number.isFinite(n)
                  ? Math.min(2, Math.max(0, n))
                  : null;
              })(),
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
            await serverCall(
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
            await props.onChanged();
          })
        : Promise.resolve(),
    async removeKnowledge(docID: string) {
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
            await serverCall(
              syncProjectAgentFromRepo({ data: [props.projectID, props.agent?.id ?? ""] }),
            );
            await props.onChanged();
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
