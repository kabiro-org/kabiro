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
export type MCPMonitoringSetup = { id: string; projectId: string; projectName: string };

export const cover = (provider: string, selected?: LibraryCover | null) =>
  selected
    ? libraryCoverURL(selected.key, "mcp")
    : `/art/mcp/${provider === "sentry" || provider === "datadog" ? provider : "custom"}.webp`;

export const endpointHost = (endpoint: string | undefined) =>
  endpoint ? new URL(endpoint).host : "";

export const localizedMCPRole = (role: MCPRole) =>
  role === "planning" ? t("common.planning") : t("common.build");

const SCOPE_LABEL_KEYS = {
  personal: "common.personal",
  project: "common.project",
  system: "common.brandName",
} as const;
export const localizedMCPScope = (scope: MCPScope) => t(SCOPE_LABEL_KEYS[scope]);

const STATE_LABEL_KEYS = {
  authorizing: "settingsOps.mcpStateAuthorizing",
  ready: "settingsOps.mcpStateReady",
  reconnect: "settingsOps.mcpStateReconnect",
  revoked: "settingsOps.mcpStateRevoked",
} as const;
export function localizedMCPState(state: string | undefined) {
  return t(
    state && state in STATE_LABEL_KEYS
      ? STATE_LABEL_KEYS[state as keyof typeof STATE_LABEL_KEYS]
      : "settingsOps.mcpStateDisconnected",
  );
}

type Navigation = {
  scope: MCPScope;
  query: string;
  owner: string;
  workType: string;
  filters: boolean;
  selected: string | undefined;
  editor: boolean;
};

const initialNavigation = (scope: MCPScope): Navigation => ({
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
  const field = <K extends keyof Navigation>(key: K) =>
    [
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

export type MCPNavigation = ReturnType<typeof createMCPNavigation>;
export type PendingMCPSave = { basis: string; input: z.input<typeof mcpSaveInput> };
export type MCPDraftState = { draft: MCPDraft; pendingSave?: PendingMCPSave } | null;
export type MCPDetailState = {
  token: string;
  allowed: string[];
  authorizationUrl?: string | undefined;
};

export const initialMCPDetailState = (allowed: string[] = []): MCPDetailState => ({
  token: "",
  allowed,
});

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
): NonNullable<MCPDraftState> {
  if (state) return state;
  return {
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

export function resolvePendingMCPSave(
  state: NonNullable<MCPDraftState>,
  content: MCPDefinition,
): { nextState: NonNullable<MCPDraftState>; submitted: PendingMCPSave } {
  const { draft } = state;
  const expectedRevision = draft.entry?.revisions[0]?.revision ?? 0;
  const basis = JSON.stringify({
    libraryId: draft.entry?.id ?? null,
    expectedRevision,
    scope: draft.scope,
    projectId: draft.scope === "project" ? draft.projectId : null,
    content,
  });
  if (state.pendingSave?.basis === basis) {
    return { nextState: state, submitted: state.pendingSave };
  }
  const submitted: PendingMCPSave = {
    basis,
    input: {
      libraryId: draft.entry?.id ?? crypto.randomUUID(),
      revisionId: crypto.randomUUID(),
      expectedRevision,
      scope: draft.scope,
      ...(draft.scope === "project" && draft.projectId ? { projectId: draft.projectId } : {}),
      content,
    },
  };
  return { nextState: { ...state, pendingSave: submitted }, submitted };
}

export function syncMCPDetailAfterLoad(
  state: MCPDetailState,
  previousEntry: MCPEntry | undefined,
  nextEntry: MCPEntry | undefined,
): MCPDetailState {
  const changed =
    previousEntry &&
    (previousEntry.revisions[0]?.id !== nextEntry?.revisions[0]?.id ||
      previousEntry.connection?.version !== nextEntry?.connection?.version ||
      previousEntry.connection?.state !== nextEntry?.connection?.state);
  const allowed = changed ? (nextEntry?.connection?.allowedTools ?? []) : state.allowed;
  const authorizationUrl =
    nextEntry?.connection?.state === "authorizing" ? state.authorizationUrl : undefined;
  return { token: state.token, allowed, ...(authorizationUrl ? { authorizationUrl } : {}) };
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
