import { type Accessor, createSignal, untrack } from "solid-js";
import type { z } from "zod";
import type {
  LibraryCover,
  MCPDefinition,
  MCPLibraryView,
  MCPRole,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { libraryCoverURL } from "../library-covers/catalog";

export type MCPScope = "personal" | "project" | "system";
export type MCPEntry = MCPLibraryView["entries"][number];
export type MCPDraft = {
  content: MCPDefinition;
  scope: MCPScope;
  projectId?: string;
  projectName?: string;
  entry?: MCPEntry;
};
export type MCPMonitoringSetup = {
  id: string;
  projectId: string;
  projectName: string;
};

export const cover = (provider: string, selected?: LibraryCover | null) =>
  selected
    ? libraryCoverURL(selected.key, "mcp")
    : `/art/mcp/${provider === "sentry" || provider === "datadog" ? provider : "custom"}.webp`;

export const endpointHost = (endpoint: string | undefined) =>
  endpoint ? new URL(endpoint).host : "";

export function localizedMCPRole(role: MCPRole) {
  return role === "planning" ? t("settingsOps.rolePlanning") : t("settingsOps.roleBuild");
}

export function localizedMCPScope(scope: MCPScope) {
  return scope === "personal"
    ? t("settingsOps.scopePersonal")
    : scope === "project"
      ? t("settingsOps.scopeProject")
      : t("settingsOps.scopeKabiro");
}

export function localizedMCPState(state: string | undefined) {
  switch (state ?? "disconnected") {
    case "authorizing":
      return t("settingsOps.mcpStateAuthorizing");
    case "review":
      return t("settingsOps.mcpStateReview");
    case "ready":
      return t("settingsOps.mcpStateReady");
    case "reconnect":
      return t("settingsOps.mcpStateReconnect");
    case "revoked":
      return t("settingsOps.mcpStateRevoked");
    default:
      return t("settingsOps.mcpStateDisconnected");
  }
}

type Navigation = {
  scope: "personal" | "project" | "system";
  query: string;
  owner: string;
  workType: string;
  filters: boolean;
  selected: string | undefined;
  editor: boolean;
};

const initialNavigation = (scope: Navigation["scope"]): Navigation => ({
  scope,
  query: "",
  owner: "all",
  workType: "all",
  filters: false,
  selected: undefined,
  editor: false,
});

export function createMCPNavigation(setupID: Accessor<string | undefined>) {
  const [normal, setNormal] = createSignal(initialNavigation("personal"));
  const [setup, setSetup] = createSignal(() => ({
    id: setupID(),
    ...initialNavigation("project"),
  }));
  const current = () => (setupID() ? setup() : normal());
  function field<K extends keyof Navigation>(key: K) {
    return [
      () => current()[key],
      (value: Navigation[K] | ((previous: Navigation[K]) => Navigation[K])) => {
        const patch = (previous: Navigation) => ({
          ...previous,
          [key]: typeof value === "function" ? value(previous[key]) : value,
        });
        if (untrack(setupID)) setSetup((previous) => ({ ...previous, ...patch(previous) }));
        else setNormal(patch);
      },
    ] as const;
  }
  const [scope, setScope] = field("scope");
  const [query, setQuery] = field("query");
  const [owner, setOwner] = field("owner");
  const [workType, setWorkType] = field("workType");
  const [filters, setFilters] = field("filters");
  const [selected, setSelected] = field("selected");
  const [editor, setEditor] = field("editor");
  return {
    scope,
    setScope,
    query,
    setQuery,
    owner,
    setOwner,
    workType,
    setWorkType,
    filters,
    setFilters,
    selected,
    setSelected,
    editor,
    setEditor,
  };
}

export type MCPActivityState =
  | { kind: "idle"; message: string; error: string; readError: string }
  | { kind: "loading"; message: string; error: string; readError: string }
  | { kind: "mutating"; refreshing: boolean; message: string; error: string; readError: string };

export type PendingMCPSave = {
  basis: string;
  input: z.input<typeof mcpSaveInput>;
};

export type MCPDraftState =
  | { kind: "empty" }
  | { kind: "draft"; draft: MCPDraft; pendingSave?: PendingMCPSave };

export type MCPDetailInteractionState =
  | {
      kind: "idle";
      token: string;
      allowed: string[];
      confirmed: boolean;
    }
  | {
      kind: "authorizing";
      authorizationUrl: string;
      token: string;
      allowed: string[];
      confirmed: boolean;
    };

export const initialMCPActivity = (): MCPActivityState => ({
  kind: "idle",
  message: "",
  error: "",
  readError: "",
});

export const initialMCPDraftState = (): MCPDraftState => ({ kind: "empty" });

export const initialMCPDetailInteraction = (): MCPDetailInteractionState => ({
  kind: "idle",
  token: "",
  allowed: [],
  confirmed: false,
});

export function isMCPBusy(activity: MCPActivityState) {
  return activity.kind === "mutating";
}

export function isMCPLoading(activity: MCPActivityState) {
  return activity.kind === "loading" || (activity.kind === "mutating" && activity.refreshing);
}

export function mcpStatusText(activity: MCPActivityState) {
  return isMCPLoading(activity) ? "Loading connections…" : activity.message;
}

export function beginMCPLoad(activity: MCPActivityState, quiet: boolean): MCPActivityState {
  if (quiet) return activity;
  if (activity.kind === "mutating") return { ...activity, refreshing: true };
  return {
    kind: "loading",
    message: activity.message,
    error: activity.error,
    readError: activity.readError,
  };
}

export function finishMCPLoad(activity: MCPActivityState, quiet: boolean): MCPActivityState {
  if (quiet) return activity;
  if (activity.kind === "mutating") return { ...activity, refreshing: false };
  return {
    kind: "idle",
    message: activity.message,
    error: activity.error,
    readError: activity.readError,
  };
}

export function finishMCPMutation(activity: MCPActivityState): MCPActivityState {
  if (activity.kind !== "mutating") return activity;
  return {
    kind: "idle",
    message: activity.message,
    error: activity.error,
    readError: activity.readError,
  };
}

export function activeMCPDraft(state: MCPDraftState): MCPDraft | undefined {
  return state.kind === "draft" ? state.draft : undefined;
}

export function openMCPDraft(
  state: MCPDraftState,
  options: {
    content?: MCPDefinition | undefined;
    item?: MCPEntry | undefined;
    defaultScope?: MCPScope | undefined;
    monitoringSetup: boolean;
    projectId?: string | undefined;
    projectName?: string | undefined;
  },
): MCPDraftState {
  if (state.kind === "draft") return state;
  return {
    kind: "draft",
    draft: {
      content: options.content ?? {
        name: "",
        description: "",
        endpoint: "",
        provider: "custom",
        authentication: "oauth",
        roles: ["planning", "build"],
      },
      scope:
        options.item?.scope ??
        (options.monitoringSetup ? "project" : (options.defaultScope ?? "personal")),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.projectName ? { projectName: options.projectName } : {}),
      ...(options.item ? { entry: options.item } : {}),
    },
  };
}

export function patchMCPDraftContent(
  state: MCPDraftState,
  patch: Partial<MCPDefinition>,
): MCPDraftState {
  if (state.kind !== "draft") return state;
  return {
    ...state,
    draft: { ...state.draft, content: { ...state.draft.content, ...patch } },
  };
}

export function patchMCPDraftScope(state: MCPDraftState, scope: MCPScope): MCPDraftState {
  if (state.kind !== "draft") return state;
  return {
    ...state,
    draft: { ...state.draft, scope },
  };
}

export function resolvePendingMCPSave(
  state: Extract<MCPDraftState, { kind: "draft" }>,
  content: MCPDefinition,
): { nextState: Extract<MCPDraftState, { kind: "draft" }>; submitted: PendingMCPSave } {
  const { draft } = state;
  const basis = JSON.stringify({
    libraryId: draft.entry?.id ?? null,
    expectedRevision: draft.entry?.revisions[0]?.revision ?? 0,
    scope: draft.scope,
    projectId: draft.scope === "project" ? draft.projectId : null,
    content,
  });
  if (state.pendingSave && state.pendingSave.basis === basis) {
    return { nextState: state, submitted: state.pendingSave };
  }
  const submitted: PendingMCPSave = {
    basis,
    input: {
      libraryId: draft.entry?.id ?? crypto.randomUUID(),
      revisionId: crypto.randomUUID(),
      expectedRevision: draft.entry?.revisions[0]?.revision ?? 0,
      scope: draft.scope,
      ...(draft.scope === "project" && draft.projectId ? { projectId: draft.projectId } : {}),
      content,
    },
  };
  return { nextState: { ...state, pendingSave: submitted }, submitted };
}

export function mcpAuthorizationUrl(state: MCPDetailInteractionState): string | undefined {
  return state.kind === "authorizing" ? state.authorizationUrl : undefined;
}

export function clearMCPAuthorization(state: MCPDetailInteractionState): MCPDetailInteractionState {
  if (state.kind === "idle") return state;
  return {
    kind: "idle",
    token: state.token,
    allowed: state.allowed,
    confirmed: state.confirmed,
  };
}

export function resetMCPDetailInteraction(
  _state: MCPDetailInteractionState,
  allowed: string[] = [],
): MCPDetailInteractionState {
  return {
    kind: "idle",
    token: "",
    allowed,
    confirmed: false,
  };
}

export function resetMCPDetailOnMonitoringEnter(
  state: MCPDetailInteractionState,
): MCPDetailInteractionState {
  return {
    kind: "idle",
    token: "",
    allowed: state.allowed,
    confirmed: false,
  };
}

export function applyMCPConnectResult(
  state: MCPDetailInteractionState,
  authorizationUrl: string | null | undefined,
): MCPDetailInteractionState {
  if (authorizationUrl) {
    return {
      kind: "authorizing",
      authorizationUrl,
      token: "",
      allowed: [],
      confirmed: false,
    };
  }
  return resetMCPDetailInteraction(state, []);
}

export function syncMCPDetailAfterLoad(
  state: MCPDetailInteractionState,
  previousEntry: MCPEntry | undefined,
  nextEntry: MCPEntry | undefined,
): MCPDetailInteractionState {
  let next = state;
  if (
    previousEntry &&
    (previousEntry.revisions[0]?.id !== nextEntry?.revisions[0]?.id ||
      previousEntry.connection?.version !== nextEntry?.connection?.version ||
      previousEntry.connection?.state !== nextEntry?.connection?.state)
  ) {
    next = {
      ...next,
      confirmed: false,
      allowed: nextEntry?.connection?.allowedTools ?? [],
    };
  }
  if (nextEntry?.connection?.state !== "authorizing") {
    next = clearMCPAuthorization(next);
  }
  return next;
}

export function toggleMCPToolSelection(
  state: MCPDetailInteractionState,
  toolName: string,
  checked: boolean,
): MCPDetailInteractionState {
  return {
    ...state,
    allowed: checked
      ? [...state.allowed, toolName]
      : state.allowed.filter((name) => name !== toolName),
    confirmed: false,
  };
}

export function isMonitoringSetupHere(
  setup: MCPMonitoringSetup | undefined,
  projectId: string | undefined,
) {
  return Boolean(setup && setup.projectId === projectId);
}

export function isMonitoringSetupBlocked(
  setup: MCPMonitoringSetup | undefined,
  projectId: string | undefined,
  view: MCPLibraryView | undefined,
) {
  return Boolean(setup && (!isMonitoringSetupHere(setup, projectId) || !view?.canManageProject));
}

export function isMCPDraftForMonitoring(
  draftState: MCPDraftState,
  setup: MCPMonitoringSetup | undefined,
) {
  const draft = activeMCPDraft(draftState);
  return draft?.scope === "project" && draft.projectId === setup?.projectId;
}

export function filterMCPEntries(
  view: MCPLibraryView | undefined,
  options: {
    query: string;
    owner: string;
    workType: string;
    scope: MCPScope;
    monitoringSetup: boolean;
  },
) {
  const query = options.query.toLowerCase();
  return (view?.entries ?? []).filter((item) => {
    const content = item.revisions[0]?.content;
    return (
      content &&
      `${content.name} ${content.description} ${content.endpoint}`.toLowerCase().includes(query) &&
      (options.owner === "all" || item.scope === options.owner) &&
      (options.workType === "all" || content.roles.includes(options.workType as MCPRole)) &&
      (options.scope === "personal" || item.scope !== "personal") &&
      (!options.monitoringSetup || item.scope !== "personal")
    );
  });
}

export function activeMCPFilterCount(owner: string, workType: string) {
  return [owner, workType].filter((value) => value !== "all").length;
}
