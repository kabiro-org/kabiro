import { type Accessor, createContext, createStore, useContext } from "solid-js";
import type { EpicProposal, InterviewQuestion } from "#domain/conversation";
import type { Change, PersonalTicketDraft, Ticket } from "../../coding/change/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { deriveWorkspaceID } from "../../coding/workspace/client";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import { ticketReference } from "../../planning/projects/contracts";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { type TranslationKey, t } from "../i18n/client";
import type { IconName } from "../ui/icon";
import type { ThemePreference } from "../ui/theme";
import type { StudioWindowChrome } from "../ui/workspace-chrome";
import type { DesktopContext } from "./kabiro";
import type { ComposerRequest, PendingInterviewAnswerState } from "./kabiro-workspace-commands";
import type { DockDragPayload, OpenTicketPill } from "./top-dock";

export type { ComposerRequest };

export type DesktopSpaceKind =
  | "board"
  | "system"
  | "wiki"
  | "live-app"
  | "my-ide"
  | "ticket"
  | "settings"
  | "ticket-draft"
  | "epic-proposal"
  | "trash";
export type ChatTarget =
  | { readonly kind: "orchestrator" }
  | { readonly kind: "ticket"; readonly ticketID: string }
  | { readonly kind: "coding" };
export type SplitPaneSlot = "board" | "document" | "ide" | "preview" | "chat";
export type StagePaneSlot = Exclude<SplitPaneSlot, "chat">;
export type SplitDropSide = "left" | "right";
export type TicketNarrativeStage = "Planning" | "Implementation" | "Review & revisions";
export type RuntimeContextStatusTone = "success" | "warning" | "danger";

export interface DesktopWorkspaceStore {
  selectedProjectID: string | undefined;
  selectedTicketID: string | undefined;
  chatTarget: ChatTarget;
  chatHistory: ChatTarget[];
  crossProjectReturn:
    | { readonly projectID: string; readonly projectName: string; readonly target: ChatTarget }
    | undefined;
  epicProposals: Record<string, EpicProposal>;
  ideNavigation: ActivityNavigationRequest | undefined;
  activeIDEFile: { readonly workspaceID: string; readonly path: string } | undefined;
  pendingInterviewAnswer: PendingInterviewAnswerState | undefined;
  syncError: string;
  projectSearchQuery: string;
  boardHistoryOpen: boolean;
}

export const createDesktopWorkspaceStore = (initial?: {
  projectID?: string | undefined;
  ticketID?: string | undefined;
}) =>
  createStore<DesktopWorkspaceStore>({
    selectedProjectID: initial?.projectID,
    selectedTicketID: initial?.ticketID,
    chatTarget: { kind: "orchestrator" },
    chatHistory: [],
    crossProjectReturn: undefined,
    epicProposals: {},
    ideNavigation: undefined,
    activeIDEFile: undefined,
    pendingInterviewAnswer: undefined,
    syncError: "",
    projectSearchQuery: "",
    boardHistoryOpen: false,
  });

export interface RuntimePickerItem {
  readonly id: string;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly detail?: string | undefined;
  readonly portBadge?: string | undefined;
  readonly statusTone?: RuntimeContextStatusTone | undefined;
  readonly triggerLabel?: string | undefined;
  readonly triggerBadge?: string | undefined;
  readonly triggerSubLabel?: string | undefined;
}
export interface RuntimePickerSection {
  readonly key: string;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly detail?: string | undefined;
  readonly items: readonly RuntimePickerItem[];
}
export interface DesktopLayoutState {
  readonly workspaceVisible: boolean;
  readonly primary: SplitPaneSlot;
  readonly secondary: SplitPaneSlot | null;
  readonly narrowPane: "primary" | "secondary";
  readonly returnSlot?: StagePaneSlot | undefined;
}
export interface SplitLayout {
  readonly split: boolean;
  readonly primary: SplitPaneSlot;
  readonly secondary: SplitPaneSlot | null;
  readonly primaryLabel: string;
  readonly secondaryLabel: string;
  readonly defaultRatio: number;
}
export interface SplitDropPlan {
  readonly companion: SplitPaneSlot | null;
  readonly desiredLeft: SplitPaneSlot;
  readonly desiredRight: SplitPaneSlot | null;
}
export interface InterviewReplyTarget {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
}
export type LayoutOptions = {
  workspaceVisible?: boolean | undefined;
  narrowPane?: "primary" | "secondary" | undefined;
};
export type OpenSlotMode =
  | "solo"
  | "stage"
  | { readonly beside: SplitPaneSlot | null; readonly left?: SplitPaneSlot | undefined };

export type DesktopShellContextValue = DesktopContext["shell"];
export type DesktopAssistantContextValue = DesktopContext["assistant"];

export const DesktopShellContext = createContext<DesktopShellContextValue>();
export const DesktopAssistantContext = createContext<DesktopAssistantContextValue>();
export const StudioWindowChromeContext = createContext<Accessor<StudioWindowChrome> | null>(null);

export const useDesktopShell = (): DesktopShellContextValue => useContext(DesktopShellContext);
export const useDesktopAssistant = (): DesktopAssistantContextValue =>
  useContext(DesktopAssistantContext);
export const useStudioWindowChrome = (): Accessor<StudioWindowChrome | undefined> => {
  const read = useContext(StudioWindowChromeContext);
  return () => read?.();
};

export const MIN_SPLIT_PANE_PX = 320;

const STATIC_SPACE_LABELS = {
  board: "desktop.home",
  system: "common.system",
  wiki: "common.wiki",
  "my-ide": "desktop.ide",
  "live-app": "common.preview",
  "epic-proposal": "desktop.epicProposal",
  settings: "common.settings",
  trash: "common.trash",
} as const;

export const desktopSpaceLabel = (
  space: DesktopSpaceKind,
  options?: { ticketRef?: string | undefined; draftTitle?: string | undefined },
): string =>
  space === "ticket"
    ? options?.ticketRef || t("desktop.ticket")
    : space === "ticket-draft"
      ? options?.draftTitle?.trim() || t("common.newTicket")
      : t(STATIC_SPACE_LABELS[space as keyof typeof STATIC_SPACE_LABELS]);

const paneLabel = (slot: SplitPaneSlot, space: DesktopSpaceKind, ticketLabel?: string): string =>
  slot === "board"
    ? t("desktop.home")
    : slot === "document"
      ? desktopSpaceLabel(space, { ticketRef: ticketLabel })
      : slot === "chat"
        ? t(space === "ticket" ? "desktop.ticketChat" : "common.chatActorAssistant")
        : slot === "ide"
          ? t(space === "ticket" ? "desktop.branchIde" : "desktop.ide")
          : t(space === "ticket" ? "desktop.branchPreview" : "common.preview");

export function resolveSmartFollowTarget(input: {
  readonly splitChatOpen: boolean;
  readonly space: DesktopSpaceKind;
  readonly selectedTicketID: string | undefined;
  readonly ideIsTicketWorkspace: boolean;
  readonly canDevelop: boolean;
  readonly currentTarget: ChatTarget;
  readonly hasUnsentDraft: boolean;
  readonly hasActiveReply: boolean;
  readonly hasActiveStream: boolean;
}): ChatTarget | undefined {
  if (!input.splitChatOpen) return undefined;
  if (input.hasUnsentDraft || input.hasActiveReply || input.hasActiveStream) return undefined;
  let desired: ChatTarget | undefined;
  if (input.space === "board") desired = { kind: "orchestrator" };
  else if (input.space === "ticket" && input.selectedTicketID)
    desired = { kind: "ticket", ticketID: input.selectedTicketID };
  else if (input.space === "my-ide" && input.canDevelop && !input.ideIsTicketWorkspace)
    desired = { kind: "coding" };
  if (!desired) return undefined;
  if (desired.kind === input.currentTarget.kind) {
    if (desired.kind !== "ticket") return undefined;
    if (input.currentTarget.kind === "ticket" && input.currentTarget.ticketID === desired.ticketID)
      return undefined;
  }
  return desired;
}

export const isSplitSwappable = (layout: Pick<SplitLayout, "primary" | "secondary">): boolean =>
  layout.secondary !== null && layout.primary !== "chat" && layout.secondary !== "chat";

const TAB_VIEW_TO_SPACE: Record<WorkspaceTab["view"], DesktopSpaceKind> = {
  system: "system",
  knowledge: "wiki",
  ide: "my-ide",
  preview: "live-app",
  ticket: "ticket",
  settings: "settings",
  "ticket-draft": "ticket-draft",
  "epic-proposal": "epic-proposal",
  trash: "trash",
};

export const resolveDesktopSpace = (
  workspaceVisible: boolean,
  activeTab: WorkspaceTab | undefined,
): DesktopSpaceKind =>
  workspaceVisible && activeTab ? TAB_VIEW_TO_SPACE[activeTab.view] : "board";

export const defaultStageSlot = (space: DesktopSpaceKind): StagePaneSlot =>
  space === "board"
    ? "board"
    : space === "my-ide"
      ? "ide"
      : space === "live-app"
        ? "preview"
        : "document";

export const createInitialDesktopLayout = (): DesktopLayoutState => ({
  workspaceVisible: false,
  primary: "board",
  secondary: null,
  narrowPane: "primary",
});

/** Declarative 2-slot layout transition: open solo, stage-preserving, or beside a companion slot. */
export function openLayout(
  state: DesktopLayoutState,
  slot: SplitPaneSlot,
  mode: OpenSlotMode = "solo",
  options?: LayoutOptions,
): DesktopLayoutState {
  const workspaceVisible = options?.workspaceVisible ?? state.workspaceVisible;
  const narrowPane = options?.narrowPane ?? "primary";
  if (mode === "stage")
    return {
      workspaceVisible,
      primary: state.primary === "chat" ? "chat" : slot,
      secondary: state.primary === "chat" && slot !== "chat" ? slot : null,
      narrowPane,
    };
  if (mode === "solo") {
    if (slot !== "chat") return { workspaceVisible, primary: slot, secondary: null, narrowPane };
    const remembered: StagePaneSlot | undefined =
      state.secondary && state.secondary !== "chat"
        ? state.secondary
        : state.primary !== "chat"
          ? state.primary
          : state.returnSlot;
    return {
      workspaceVisible,
      primary: "chat",
      secondary: null,
      narrowPane,
      ...(remembered ? { returnSlot: remembered } : {}),
    };
  }
  const companion = mode.beside;
  if (!companion || companion === slot) return openLayout(state, slot, "solo", options);
  const [left, right] = mode.left === companion ? [companion, slot] : [slot, companion];
  return right === "chat"
    ? { workspaceVisible, primary: "chat", secondary: left, narrowPane }
    : { workspaceVisible, primary: left, secondary: right, narrowPane };
}

export const openSolo = (state: DesktopLayoutState, slot: SplitPaneSlot, options?: LayoutOptions) =>
  openLayout(state, slot, "solo", options);
export const openBeside = (
  state: DesktopLayoutState,
  left: SplitPaneSlot,
  right: SplitPaneSlot | null,
  options?: LayoutOptions,
) => openLayout(state, left, { beside: right }, options);
export const openStageSpace = (
  state: DesktopLayoutState,
  stageSlot: StagePaneSlot,
  workspaceVisible: boolean,
) => openLayout(state, stageSlot, "stage", { workspaceVisible });
export const swapPanes = (state: DesktopLayoutState): DesktopLayoutState =>
  isSplitSwappable(state) && state.secondary
    ? {
        workspaceVisible: state.workspaceVisible,
        primary: state.secondary,
        secondary: state.primary,
        narrowPane: state.narrowPane,
      }
    : state;

export function dockChat(
  state: DesktopLayoutState,
  stageSlot: StagePaneSlot,
  options?: { narrow?: boolean | undefined; openOnlyIfClosed?: boolean | undefined },
): DesktopLayoutState {
  const narrowPane = options?.narrow ? "primary" : state.narrowPane;
  if (state.primary === "chat") {
    if (state.secondary !== null || options?.openOnlyIfClosed)
      return narrowPane === state.narrowPane ? state : { ...state, narrowPane };
    return {
      workspaceVisible: state.workspaceVisible,
      primary: "chat",
      secondary: state.returnSlot ?? stageSlot,
      narrowPane,
    };
  }
  return {
    workspaceVisible: state.workspaceVisible,
    primary: "chat",
    secondary: state.secondary !== null ? stageSlot : state.primary,
    narrowPane,
  };
}

export function closePane(
  state: DesktopLayoutState,
  slot: SplitPaneSlot,
  stageSlot: StagePaneSlot,
): DesktopLayoutState {
  if (state.primary !== slot && state.secondary !== slot) return state;
  if (slot === "chat") {
    const next = state.secondary ?? state.returnSlot ?? stageSlot;
    return {
      workspaceVisible: state.workspaceVisible,
      primary: next === "chat" ? stageSlot : next,
      secondary: null,
      narrowPane: "primary",
    };
  }
  if (state.secondary === null) return createInitialDesktopLayout();
  const remaining = state.primary === slot ? state.secondary : state.primary;
  if (slot === "document" && remaining === "chat")
    return { workspaceVisible: false, primary: "chat", secondary: "board", narrowPane: "primary" };
  return {
    workspaceVisible: remaining === "board" ? false : state.workspaceVisible,
    primary: remaining,
    secondary: null,
    narrowPane: "primary",
    ...(remaining === "chat" ? { returnSlot: "board" as const } : {}),
  };
}

const chatSplitRatio = (
  secondary: SplitPaneSlot,
  space: DesktopSpaceKind,
  sparseInterview: boolean,
) => (secondary === "board" ? 32 : space === "ticket" ? (sparseInterview ? 58 : 36) : 34);

function defaultSplitRatio(
  primary: SplitPaneSlot,
  secondary: SplitPaneSlot | null,
  space: DesktopSpaceKind,
  sparseInterview = false,
): number {
  if (!secondary) {
    if (primary === "chat") return 50;
    return space === "ticket" ? 58 : space === "my-ide" || space === "live-app" ? 54 : 50;
  }
  if (primary === "chat") return chatSplitRatio(secondary, space, sparseInterview);
  if (secondary === "chat" && primary === "document" && space === "ticket" && sparseInterview)
    return 42;
  const pair = new Set<SplitPaneSlot>([primary, secondary]);
  if (pair.has("ide") && pair.has("preview")) {
    const ideLeft = space === "ticket" ? 52 : 54;
    return primary === "ide" ? ideLeft : 100 - ideLeft;
  }
  const base = pair.has("document") && space === "ticket" ? 58 : 56;
  return primary === defaultStageSlot(space) ? base : 100 - base;
}

export function resolvePaneLayout(
  state: DesktopLayoutState,
  space: DesktopSpaceKind,
  ticketLabel?: string,
  sparseInterview = false,
): SplitLayout {
  const stageSlot = defaultStageSlot(space);
  const canShowDoc = space !== "board" && space !== "my-ide" && space !== "live-app";
  const sanitize = (slot: SplitPaneSlot): SplitPaneSlot =>
    slot === "document" && !canShowDoc ? stageSlot : slot;
  const primary = sanitize(state.primary);
  const rawSecondary = state.secondary ? sanitize(state.secondary) : null;
  const secondary = rawSecondary === primary ? null : rawSecondary;
  return {
    split: secondary !== null,
    primary,
    secondary,
    primaryLabel: paneLabel(primary, space, ticketLabel),
    secondaryLabel: secondary ? paneLabel(secondary, space, ticketLabel) : "",
    defaultRatio: defaultSplitRatio(primary, secondary, space, sparseInterview),
  };
}

const sameChatTarget = (a: ChatTarget, b: ChatTarget) =>
  a.kind === b.kind &&
  (a.kind !== "ticket" || a.ticketID === (b as Extract<ChatTarget, { kind: "ticket" }>).ticketID);

export function pushChatHistory(
  history: readonly ChatTarget[],
  from: ChatTarget,
  to: ChatTarget,
): ChatTarget[] {
  if (sameChatTarget(from, to)) return [...history];
  const filtered = history.filter((e) => !sameChatTarget(e, to));
  const last = filtered.at(-1);
  return last && sameChatTarget(last, from) ? filtered : [...filtered, from].slice(-12);
}

export const popChatHistory = (history: readonly ChatTarget[]) => ({
  target: history.at(-1) ?? ({ kind: "orchestrator" } as const),
  rest: history.slice(0, -1),
});

export function resolvePersonalDraftOpen(input: {
  readonly projectID: string;
  readonly userID: string;
  readonly primaryStorageKey: string;
  readonly retained: PersonalTicketDraft;
  readonly proposed?: PersonalTicketDraft | undefined;
  readonly stage?: "inbox" | "ready" | undefined;
}) {
  const primaryTabID = `ticket-draft:${input.projectID}`;
  const hasDirty = Boolean(input.retained.title.trim() || input.retained.description.trim());
  const keepPrimaryIntact = Boolean(
    input.proposed && hasDirty && input.retained.id !== input.proposed.id,
  );
  const tabID =
    keepPrimaryIntact && input.proposed
      ? `ticket-draft:${input.projectID}:${input.proposed.id}`
      : primaryTabID;
  const base = input.proposed ?? input.retained;
  return {
    primaryTabID,
    tabID,
    storageKey: keepPrimaryIntact
      ? tabID.replace(/^ticket-draft:/, `ticket-draft:${input.userID}:`)
      : input.primaryStorageKey,
    draft: input.stage ? { ...base, stage: input.stage } : base,
    keepPrimaryIntact,
  };
}

const selectKeepSlot = (
  preferred: SplitPaneSlot | null,
  fallback: SplitPaneSlot | null,
  excluded: SplitPaneSlot,
): SplitPaneSlot | null =>
  preferred && preferred !== excluded
    ? preferred
    : fallback && fallback !== excluded
      ? fallback
      : null;

export function planSplitDrop(
  layout: SplitLayout,
  droppedSlot: SplitPaneSlot,
  side: SplitDropSide,
): SplitDropPlan {
  if (droppedSlot === "chat") {
    const keep = selectKeepSlot(layout.primary, layout.secondary, "chat");
    return { companion: keep, desiredLeft: "chat", desiredRight: keep };
  }
  if (!layout.split) {
    const existing = layout.primary;
    if (!existing || existing === droppedSlot)
      return { companion: null, desiredLeft: droppedSlot, desiredRight: null };
    if (existing === "chat")
      return { companion: "chat", desiredLeft: "chat", desiredRight: droppedSlot };
    return side === "left"
      ? { companion: existing, desiredLeft: droppedSlot, desiredRight: existing }
      : { companion: existing, desiredLeft: existing, desiredRight: droppedSlot };
  }
  const { primary: left, secondary: right } = layout;
  if (left === "chat" && droppedSlot === right)
    return { companion: "chat", desiredLeft: "chat", desiredRight: right };
  const keep =
    side === "left"
      ? selectKeepSlot(right, left, droppedSlot)
      : selectKeepSlot(left, right, droppedSlot);
  return side === "left"
    ? { companion: keep, desiredLeft: droppedSlot, desiredRight: keep }
    : {
        companion: keep,
        desiredLeft: keep ?? droppedSlot,
        desiredRight: keep ? droppedSlot : null,
      };
}

export const resolveTimelineItemChapter = (
  item: {
    kind: "conversation" | "change-agent" | "activity-group";
    entry?: { mode: "plan" | "build"; kind: string; payload?: Record<string, unknown> };
  },
  seenImplementation: boolean,
): TicketNarrativeStage =>
  item.kind !== "conversation" || item.entry?.mode === "build"
    ? "Implementation"
    : item.entry && seenImplementation
      ? "Review & revisions"
      : "Planning";

export function resolvePickerSelection(
  sections: readonly RuntimePickerSection[],
  selectedID: string,
  hasFallback: boolean,
) {
  let choiceCount = 0;
  let first: RuntimePickerItem | undefined;
  let exact: RuntimePickerItem | undefined;
  for (const s of sections)
    for (const item of s.items) {
      choiceCount++;
      first ??= item;
      if (!exact && item.id === selectedID) exact = item;
    }
  return { item: exact ?? (hasFallback ? undefined : first), choiceCount };
}

export const TERMINAL_CHANGE_STATES = new Set([
  "cancelled",
  "cancelling",
  "delivering",
  "delivered",
]);

export async function resolveLocalConnectContext(input: {
  projectID: string | undefined;
  userID: string;
  canDevelop: boolean;
  ticket?: Pick<Ticket, "id" | "title"> | undefined;
  change?: Pick<Change, "id" | "state"> | undefined;
  attempts: readonly Pick<RuntimeAttempt, "changeId" | "workspaceId">[];
}) {
  const hasLiveChange = Boolean(
    input.change && input.canDevelop && !TERMINAL_CHANGE_STATES.has(input.change.state),
  );
  const workspaceID =
    hasLiveChange && input.change
      ? (input.attempts.find((a) => a.changeId === input.change?.id)?.workspaceId ??
        (await deriveWorkspaceID("ticket", input.change.id)))
      : input.canDevelop && input.projectID
        ? await deriveWorkspaceID("personal", `${input.projectID}:${input.userID}`)
        : undefined;
  return {
    projectID: input.projectID,
    ticketID: input.ticket?.id,
    ticketTitle: input.ticket?.title,
    changeID: hasLiveChange ? input.change?.id : undefined,
    workspaceID,
  };
}

export const isRunningProjectChange = (change: Change, projectID: string | undefined): boolean =>
  Boolean(
    projectID &&
      change.projectId === projectID &&
      (change.buildTurnState === "running" ||
        change.buildTurnState === "queued" ||
        change.state === "working" ||
        change.state === "verifying" ||
        change.state === "delivering"),
  );

export function selectOpenTicketPills(params: {
  tabs: readonly WorkspaceTab[];
  desktopSpace: DesktopSpaceKind;
  activeTab: WorkspaceTab | undefined;
  selectedTicketID: string | undefined;
}): OpenTicketPill[] {
  const activeTicketID =
    params.desktopSpace === "ticket"
      ? (params.activeTab?.ticketID ?? params.selectedTicketID)
      : undefined;
  const activeDraftID = params.desktopSpace === "ticket-draft" ? params.activeTab?.id : undefined;
  const allowed = new Set([
    ...params.tabs.filter((tab) => tab.view === "ticket-draft").map((tab) => tab.id),
    ...params.tabs
      .filter((tab) => tab.view === "ticket" && Boolean(tab.ticketID))
      .slice(-3)
      .map((tab) => tab.id),
  ]);
  return params.tabs
    .filter((tab) => allowed.has(tab.id))
    .map(
      (tab): OpenTicketPill =>
        tab.view === "ticket-draft"
          ? {
              id: tab.id,
              kind: "draft",
              ticketID: tab.id,
              ref: t("common.draft"),
              title: tab.label || t("common.newTicket"),
              active: tab.id === activeDraftID,
            }
          : {
              id: tab.id,
              kind: "ticket",
              ticketID: tab.ticketID ?? "",
              ref: ticketReference(tab.ticketID ?? ""),
              title: tab.label,
              active: (tab.ticketID ?? "") === activeTicketID,
            },
    );
}

export type DesktopSpaceDescriptor = {
  readonly id: "home" | "system" | "wiki" | "ide" | "preview";
  readonly paletteId: string;
  readonly label: TranslationKey;
  readonly tooltip: TranslationKey;
  readonly shortcutLabel: TranslationKey;
  readonly keywords: TranslationKey;
  readonly chordKey: string;
  readonly kbd: string;
  readonly icon: IconName;
  readonly drag?: DockDragPayload;
  readonly isActive: (shell: DesktopShellContextValue) => boolean;
  readonly isAvailable: (shell: DesktopShellContextValue) => boolean;
  readonly isVisible?: ((shell: DesktopShellContextValue) => boolean) | undefined;
  readonly open: (shell: DesktopShellContextValue, beside: boolean) => void;
};

const hasProject = (shell: DesktopShellContextValue) => Boolean(shell.board.selectedProject());

export const DESKTOP_SPACES: readonly DesktopSpaceDescriptor[] = [
  {
    id: "home",
    paletteId: "space:board",
    label: "desktop.home",
    tooltip: "desktop.homeBoard",
    shortcutLabel: "desktop.shortcutGoHome",
    keywords: "desktop.paletteKeywordsHome",
    chordKey: "h",
    kbd: "G,H",
    icon: "home",
    isActive: (s) => s.windowState.desktopSpace() === "board",
    isAvailable: () => true,
    open: (s) => s.commands.spaceActions.openHome(),
  },
  {
    id: "system",
    paletteId: "space:system",
    label: "common.system",
    tooltip: "desktop.dockSystemTooltip",
    shortcutLabel: "desktop.shortcutGoSystem",
    keywords: "desktop.paletteKeywordsSystem",
    chordKey: "s",
    kbd: "G,S",
    icon: "system",
    drag: { kind: "system" },
    isActive: (s) => s.windowState.desktopSpace() === "system",
    isVisible: (s) => s.permissions.canDevelopProject() || s.permissions.canManageProject(),
    isAvailable: (s) =>
      hasProject(s) && (s.permissions.canDevelopProject() || s.permissions.canManageProject()),
    open: (s, b) => s.derived.openSystemSpace(b),
  },
  {
    id: "wiki",
    paletteId: "space:wiki",
    label: "common.wiki",
    tooltip: "desktop.dockWikiTooltip",
    shortcutLabel: "desktop.shortcutGoWiki",
    keywords: "desktop.paletteKeywordsWiki",
    chordKey: "w",
    kbd: "G,W",
    icon: "knowledge",
    drag: { kind: "wiki" },
    isActive: (s) => s.windowState.desktopSpace() === "wiki",
    isAvailable: hasProject,
    open: (s, b) => void s.commands.openWikiSpace(b),
  },
  {
    id: "ide",
    paletteId: "space:my-ide",
    label: "desktop.ide",
    tooltip: "desktop.dockIdeTooltip",
    shortcutLabel: "desktop.shortcutGoIde",
    keywords: "desktop.paletteKeywordsIde",
    chordKey: "i",
    kbd: "G,I",
    icon: "ide",
    drag: { kind: "ide" },
    isActive: (s) => s.windowState.hasPane("ide"),
    isVisible: (s) => s.permissions.canDevelopProject(),
    isAvailable: (s) => hasProject(s) && s.permissions.canDevelopProject(),
    open: (s, b) => void s.commands.spaceActions.openPersonalIDE(b),
  },
  {
    id: "preview",
    paletteId: "space:live-app",
    label: "common.preview",
    tooltip: "desktop.dockPreviewTooltip",
    shortcutLabel: "desktop.shortcutGoPreview",
    keywords: "desktop.paletteKeywordsPreview",
    chordKey: "p",
    kbd: "G,P",
    icon: "preview",
    drag: { kind: "preview" },
    isActive: (s) => s.windowState.hasPane("preview"),
    isAvailable: (s) => hasProject(s) && Boolean(s.commands.spaceActions.mainPreviewTarget()),
    open: (s, b) => void s.commands.spaceActions.openLiveApp(b),
  },
];

export const DESKTOP_THEME_OPTIONS: ReadonlyArray<{
  readonly id: ThemePreference;
  readonly icon: IconName;
  readonly label: TranslationKey;
  readonly paletteLabel: TranslationKey;
  readonly keywords: TranslationKey;
}> = [
  {
    id: "system",
    icon: "monitor",
    label: "common.system",
    paletteLabel: "desktop.paletteAppearanceSystem",
    keywords: "desktop.paletteKeywordsThemeSystem",
  },
  {
    id: "light",
    icon: "sun",
    label: "common.light",
    paletteLabel: "desktop.paletteAppearanceLight",
    keywords: "desktop.paletteKeywordsThemeLight",
  },
  {
    id: "dark",
    icon: "moon",
    label: "common.dark",
    paletteLabel: "desktop.paletteAppearanceDark",
    keywords: "desktop.paletteKeywordsThemeDark",
  },
];
