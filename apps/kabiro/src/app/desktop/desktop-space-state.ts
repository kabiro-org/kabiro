import { type Accessor, createContext, createStore, useContext } from "solid-js";
import type { EpicProposal, InterviewQuestion } from "#domain/conversation";
import type { TicketDeliverySummary } from "../../coding/delivery/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { deriveWorkspaceID } from "../../coding/workspace/client";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import { type ProjectSummary, ticketReference } from "../../planning/projects/contracts";
import type {
  PersonalTicketDraft,
  RequirementProposal,
  TechnicalDesignRevision,
  Ticket,
  TicketDocumentRevision,
} from "../../planning/tickets/contracts";
import type { Session } from "../../platform/access/contracts";
import type { Bootstrap } from "../bootstrap/contracts";
import { type TranslationKey, t } from "../i18n/client";
import type { SettingsRouteCategory, SettingsRouteScope } from "../navigation/params";
import type { IconName } from "../ui/icon";
import type { ThemePreference } from "../ui/theme";
import type { StudioWindowChrome } from "../ui/workspace-chrome";
import type { DesktopContext } from "./kabiro";
import type { DockDragPayload, OpenTicketPill } from "./top-dock";

export type WorkspaceView =
  | "ticket-draft"
  | "ticket"
  | "epic-proposal"
  | "system"
  | "knowledge"
  | "ide"
  | "preview"
  | "settings"
  | "trash";

export type IDEPaneState = {
  readonly id: string;
  readonly label: string;
  readonly workspaceID?: string | undefined;
  readonly attemptID?: string | undefined;
  readonly changeID?: string | undefined;
  readonly ticketID?: string | undefined;
  readonly preparationFailure?: string | undefined;
};

export type PreviewPaneState = {
  readonly id: string;
  readonly label: string;
  readonly attemptID?: string | undefined;
  readonly appChannel?: string | undefined;
  readonly changeID?: string | undefined;
  readonly preparationFailure?: string | undefined;
};

export type DraftPillEntry = { readonly id: string; readonly label: string };

export type EphemeralDocumentView =
  | { readonly view: "ticket-draft"; readonly id: string; readonly label: string }
  | {
      readonly view: "epic-proposal";
      readonly id: string;
      readonly label: string;
      readonly proposalID: string;
      readonly ticketID?: string | undefined;
    }
  | { readonly view: "trash"; readonly id: "trash"; readonly label: string };

type ActiveEphemeralView =
  { readonly view: "ide" } | { readonly view: "preview" } | EphemeralDocumentView;

export type ProjectPaneState = {
  readonly ide?: IDEPaneState | undefined;
  readonly preview?: PreviewPaneState | undefined;
  readonly personalWorkspaceID?: string | undefined;
  readonly drafts?: readonly DraftPillEntry[] | undefined;
  readonly active?: ActiveEphemeralView | undefined;
};

export type KabiroDesktopProps = Pick<
  Bootstrap,
  "identity" | "modelRelayConfigured" | "forgeOrigins" | "initialProjects" | "initialBoard"
> & { session: Session };
export type DesktopProject = ProjectSummary;
export type TicketDetail = {
  ticket: Ticket;
  documentRevisions: TicketDocumentRevision[];
  proposal?: RequirementProposal | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
  technicalDesigns?: TechnicalDesignRevision[] | undefined;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningPending?: boolean | undefined;
};
export type DesktopRouteTarget =
  | { view: "home" }
  | { view: "project"; projectID: string }
  | { view: "ticket"; projectID: string; ticketID: string }
  | { view: "system"; projectID: string; tab?: "topology" | "releases" | "signals" | undefined }
  | { view: "knowledge"; projectID: string; pageID?: string | undefined }
  | {
      view: "settings";
      projectID?: string | undefined;
      scope?: SettingsRouteScope | undefined;
      category?: SettingsRouteCategory | undefined;
    };

export type ComposerRequest = {
  readonly text?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly focus: boolean;
  readonly seq: number;
};
export type DesktopSpaceKind = "board" | WorkspaceView;
export type ChatTarget =
  { readonly kind: "orchestrator" } | { readonly kind: "ticket"; readonly ticketID: string };
export type SplitPaneSlot = "board" | "document" | "ide" | "preview" | "chat";
export type StagePaneSlot = Exclude<SplitPaneSlot, "chat">;

export type IslandNotification = {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly tone: "info" | "success" | "danger";
  readonly badge?: string | undefined;
  readonly onOpen?: (() => void) | undefined;
};

export type SessionSelection =
  | { readonly kind: "latest" }
  | { readonly kind: "session"; readonly id: string }
  | { readonly kind: "draft"; readonly id?: string | undefined };

export const selectedSessionId = (sel: SessionSelection): string | undefined =>
  sel.kind === "session" ? sel.id : undefined;

export const sessionSelectionKey = (sel: SessionSelection): string | undefined =>
  sel.kind === "latest" ? undefined : sel.id;

export type DesktopWorkspaceStore = {
  chatTarget: ChatTarget;
  session: SessionSelection;
  islandMode: "idle" | "peek" | "leitstand";
  islandNotification: IslandNotification | undefined;
  crossProjectReturn:
    | { readonly projectID: string; readonly projectName: string; readonly target: ChatTarget }
    | undefined;
  epicProposals: Record<string, EpicProposal>;
  ideNavigation: ActivityNavigationRequest | undefined;
  pendingInterviewAnswer:
    | {
        key: string;
        questionID: string;
        text: string;
        selectedOptionIds?: readonly string[] | undefined;
      }
    | undefined;
  syncError: string;
  boardHistoryOpen: boolean;
};

export const createDesktopWorkspaceStore = () =>
  createStore<DesktopWorkspaceStore>({
    chatTarget: { kind: "orchestrator" },
    session: { kind: "latest" },
    islandMode: "idle",
    islandNotification: undefined,
    crossProjectReturn: undefined,
    epicProposals: {},
    ideNavigation: undefined,
    pendingInterviewAnswer: undefined,
    syncError: "",
    boardHistoryOpen: false,
  });

export type DesktopLayoutState = {
  readonly workspaceVisible: boolean;
  readonly primary: SplitPaneSlot;
  readonly secondary: SplitPaneSlot | null;
  readonly narrowPane: "primary" | "secondary";
  readonly returnSlot?: StagePaneSlot | undefined;
};
export type SplitLayout = {
  readonly split: boolean;
  readonly primary: SplitPaneSlot;
  readonly secondary: SplitPaneSlot | null;
  readonly primaryLabel: string;
  readonly secondaryLabel: string;
  readonly defaultRatio: number;
};
export type InterviewReplyTarget = {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
};
export type LayoutOptions = {
  workspaceVisible?: boolean | undefined;
  narrowPane?: "primary" | "secondary" | undefined;
};
export type OpenSlotMode = "solo" | "stage" | { readonly beside: SplitPaneSlot | null };

export type DesktopShellContextValue = DesktopContext;
export const DesktopShellContext = createContext<DesktopShellContextValue>();
export const StudioWindowChromeContext = createContext<Accessor<StudioWindowChrome> | null>(null);
export const useDesktopShell = (): DesktopShellContextValue => useContext(DesktopShellContext);
export const useStudioWindowChrome = (): Accessor<StudioWindowChrome | undefined> => {
  const read = useContext(StudioWindowChromeContext);
  return () => read?.();
};

export const MIN_SPLIT_PANE_PX = 320;
export const TERMINAL_CHANGE_STATES = new Set([
  "cancelled",
  "cancelling",
  "delivering",
  "delivered",
]);

const STATIC_SPACE_LABELS = {
  board: "desktop.home",
  system: "common.system",
  knowledge: "common.wiki",
  ide: "desktop.ide",
  preview: "common.preview",
  "epic-proposal": "desktop.epicProposal",
  settings: "common.settings",
  trash: "common.trash",
} as const;

export const desktopSpaceLabel = (
  space: DesktopSpaceKind,
  opts?: { ticketRef?: string | undefined; draftTitle?: string | undefined },
): string =>
  space === "ticket"
    ? opts?.ticketRef || t("desktop.ticket")
    : space === "ticket-draft"
      ? opts?.draftTitle?.trim() || t("common.newTicket")
      : t(STATIC_SPACE_LABELS[space as keyof typeof STATIC_SPACE_LABELS]);

const paneLabel = (slot: SplitPaneSlot, space: DesktopSpaceKind, ticketLabel?: string): string =>
  slot === "board"
    ? t("desktop.home")
    : slot === "document"
      ? desktopSpaceLabel(space, { ticketRef: ticketLabel })
      : t(
          slot === "chat"
            ? space === "ticket"
              ? "desktop.ticketChat"
              : "common.chatActorAssistant"
            : slot === "ide"
              ? space === "ticket"
                ? "desktop.branchIde"
                : "desktop.ide"
              : space === "ticket"
                ? "desktop.branchPreview"
                : "common.preview",
        );

const sameChatTarget = (a: ChatTarget, b: ChatTarget) =>
  a.kind === b.kind && (a.kind !== "ticket" || a.ticketID === (b as { ticketID: string }).ticketID);

export function resolveSmartFollowTarget(input: {
  readonly splitChatOpen: boolean;
  readonly space: DesktopSpaceKind;
  readonly selectedTicketID: string | undefined;
  readonly currentTarget: ChatTarget;
  readonly hasUnsentDraft: boolean;
  readonly hasActiveReply: boolean;
  readonly hasActiveStream: boolean;
}): ChatTarget | undefined {
  if (!input.splitChatOpen || input.hasUnsentDraft || input.hasActiveReply || input.hasActiveStream)
    return undefined;
  const desired: ChatTarget | undefined =
    input.space === "board"
      ? { kind: "orchestrator" }
      : input.space === "ticket" && input.selectedTicketID
        ? { kind: "ticket", ticketID: input.selectedTicketID }
        : undefined;
  return desired && !sameChatTarget(desired, input.currentTarget) ? desired : undefined;
}

export const isSplitSwappable = (layout: Pick<SplitLayout, "primary" | "secondary">): boolean =>
  layout.secondary !== null && layout.primary !== "chat" && layout.secondary !== "chat";

export const defaultStageSlot = (space: DesktopSpaceKind): StagePaneSlot =>
  space === "board" || space === "ide" || space === "preview" ? space : "document";

export const createInitialDesktopLayout = (): DesktopLayoutState => ({
  workspaceVisible: false,
  primary: "board",
  secondary: null,
  narrowPane: "primary",
});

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
    const returnSlot: StagePaneSlot | undefined =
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
      ...(returnSlot ? { returnSlot } : {}),
    };
  }
  if (!mode.beside || mode.beside === slot) return openLayout(state, slot, "solo", options);
  return mode.beside === "chat"
    ? { workspaceVisible, primary: "chat", secondary: slot, narrowPane }
    : { workspaceVisible, primary: slot, secondary: mode.beside, narrowPane };
}

export const swapPanes = (state: DesktopLayoutState): DesktopLayoutState =>
  isSplitSwappable(state) && state.secondary
    ? { ...state, primary: state.secondary, secondary: state.primary }
    : state;

export function dockChat(
  state: DesktopLayoutState,
  stageSlot: StagePaneSlot,
  options?: { narrow?: boolean | undefined; openOnlyIfClosed?: boolean | undefined },
): DesktopLayoutState {
  const narrowPane = options?.narrow ? "primary" : state.narrowPane;
  if (state.primary === "chat")
    return state.secondary !== null || options?.openOnlyIfClosed
      ? narrowPane === state.narrowPane
        ? state
        : { ...state, narrowPane }
      : {
          workspaceVisible: state.workspaceVisible,
          primary: "chat",
          secondary: state.returnSlot ?? stageSlot,
          narrowPane,
        };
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

const soloRatio = (primary: SplitPaneSlot, space: DesktopSpaceKind) =>
  primary === "chat"
    ? 50
    : space === "ticket"
      ? 58
      : space === "ide" || space === "preview"
        ? 54
        : 50;

function defaultSplitRatio(
  primary: SplitPaneSlot,
  secondary: SplitPaneSlot | null,
  space: DesktopSpaceKind,
  sparse = false,
): number {
  if (!secondary) return soloRatio(primary, space);
  if (primary === "chat")
    return secondary === "board" ? 32 : space === "ticket" ? (sparse ? 58 : 36) : 34;
  if (secondary === "chat" && primary === "document" && space === "ticket" && sparse) return 42;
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
  const canShowDoc = space !== "board" && space !== "ide" && space !== "preview";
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

export function resolvePersonalDraftOpen(input: {
  readonly projectID: string;
  readonly userID: string;
  readonly primaryStorageKey: string;
  readonly retained: PersonalTicketDraft;
  readonly proposed?: PersonalTicketDraft | undefined;
  readonly stage?: "inbox" | "ready" | undefined;
}) {
  const primaryTabID = `ticket-draft:${input.projectID}`;
  const keepPrimaryIntact = Boolean(
    input.proposed &&
      (input.retained.title.trim() || input.retained.description.trim()) &&
      input.retained.id !== input.proposed.id,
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

const keepOther = (a: SplitPaneSlot | null, b: SplitPaneSlot | null, ex: SplitPaneSlot) =>
  a && a !== ex ? a : b && b !== ex ? b : null;
const placeSplit = (slot: SplitPaneSlot, keep: SplitPaneSlot | null, side: "left" | "right") =>
  side === "left"
    ? { companion: keep, desiredLeft: slot, desiredRight: keep }
    : { companion: keep, desiredLeft: keep ?? slot, desiredRight: keep ? slot : null };

export function planSplitDrop(layout: SplitLayout, slot: SplitPaneSlot, side: "left" | "right") {
  if (slot === "chat") {
    const keep = keepOther(layout.primary, layout.secondary, "chat");
    return { companion: keep, desiredLeft: "chat" as const, desiredRight: keep };
  }
  if (!layout.split) {
    const cur = layout.primary;
    if (!cur || cur === slot) return { companion: null, desiredLeft: slot, desiredRight: null };
    return cur === "chat"
      ? { companion: "chat" as const, desiredLeft: "chat" as const, desiredRight: slot }
      : placeSplit(slot, cur, side);
  }
  if (layout.primary === "chat" && slot === layout.secondary)
    return {
      companion: "chat" as const,
      desiredLeft: "chat" as const,
      desiredRight: layout.secondary,
    };
  const keep =
    side === "left"
      ? keepOther(layout.secondary, layout.primary, slot)
      : keepOther(layout.primary, layout.secondary, slot);
  return placeSplit(slot, keep, side);
}

export async function resolveLocalConnectContext(input: {
  projectID: string | undefined;
  userID: string;
  canDevelop: boolean;
  ticket?: Pick<Ticket, "id" | "title"> | undefined;
  change?: Pick<TicketDeliverySummary, "id" | "state"> | undefined;
  attempts: readonly Pick<RuntimeAttempt, "changeId" | "workspaceId">[];
}) {
  const live =
    input.change && input.canDevelop && !TERMINAL_CHANGE_STATES.has(input.change.state)
      ? input.change
      : undefined;
  const workspaceID = live
    ? (input.attempts.find((a) => a.changeId === live.id)?.workspaceId ??
      (await deriveWorkspaceID("ticket", live.id)))
    : input.canDevelop && input.projectID
      ? await deriveWorkspaceID("personal", `${input.projectID}:${input.userID}`)
      : undefined;
  return {
    projectID: input.projectID,
    ticketID: input.ticket?.id,
    ticketTitle: input.ticket?.title,
    changeID: live?.id,
    workspaceID,
  };
}

export const isRunningProjectChange = (
  c: TicketDeliverySummary,
  projectID: string | undefined,
): boolean =>
  Boolean(
    projectID &&
      c.projectId === projectID &&
      (c.buildTurnState === "running" ||
        c.deliveryState === "verifying" ||
        c.state === "delivering"),
  );

export type RecentTicketPill = {
  readonly projectID: string;
  readonly ticketID: string;
  readonly title: string;
};

export function selectOpenTicketPills(p: {
  drafts: readonly DraftPillEntry[];
  recentTickets: readonly RecentTicketPill[];
  desktopSpace: DesktopSpaceKind;
  activeDraftID: string | undefined;
  selectedTicketID: string | undefined;
}): OpenTicketPill[] {
  const activeTicketID = p.desktopSpace === "ticket" ? p.selectedTicketID : undefined;
  const activeDraftID = p.desktopSpace === "ticket-draft" ? p.activeDraftID : undefined;
  return [
    ...p.drafts.map(
      (draft): OpenTicketPill => ({
        id: draft.id,
        kind: "draft",
        ticketID: draft.id,
        ref: t("common.draft"),
        title: draft.label || t("common.newTicket"),
        active: draft.id === activeDraftID,
      }),
    ),
    ...p.recentTickets.slice(-3).map(
      (item): OpenTicketPill => ({
        id: `ticket:${item.ticketID}`,
        kind: "ticket",
        ticketID: item.ticketID,
        ref: ticketReference(item.ticketID),
        title: item.title,
        active: item.ticketID === activeTicketID,
      }),
    ),
  ];
}

const hasProject = (s: DesktopShellContextValue) => Boolean(s.board.selectedProject());

type SpaceDesc = {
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
  readonly isActive: (s: DesktopShellContextValue) => boolean;
  readonly isAvailable: (s: DesktopShellContextValue) => boolean;
  readonly isVisible?: ((s: DesktopShellContextValue) => boolean) | undefined;
  readonly showInDock?: boolean | undefined;
  readonly open: (s: DesktopShellContextValue, beside: boolean) => void;
};

export const DESKTOP_SPACES: readonly SpaceDesc[] = [
  {
    id: "home",
    paletteId: "space:board",
    label: "desktop.home",
    tooltip: "desktop.homeBoard",
    shortcutLabel: "desktop.shortcutGoHome",
    keywords: "desktop.paletteKeywordsHome",
    chordKey: "h",
    kbd: "G,H",
    icon: "columns",
    isActive: (s) => s.windowState.desktopSpace() === "board",
    isAvailable: () => true,
    open: (s) => s.nav.openBoard(),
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
    open: (s, b) => s.nav.openSystemSpace(b),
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
    isActive: (s) => s.windowState.desktopSpace() === "knowledge",
    isAvailable: hasProject,
    open: (s, b) => s.nav.openWikiSpace(b),
  },
  {
    id: "ide",
    paletteId: "space:ide",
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
    open: (s, b) => void s.commands.space.openPersonalIDE(b),
  },
  {
    id: "preview",
    paletteId: "space:preview",
    showInDock: false,
    label: "common.preview",
    tooltip: "desktop.dockPreviewTooltip",
    shortcutLabel: "desktop.shortcutGoPreview",
    keywords: "desktop.paletteKeywordsPreview",
    chordKey: "p",
    kbd: "G,P",
    icon: "preview",
    drag: { kind: "preview" },
    isActive: (s) => s.windowState.hasPane("preview"),
    isAvailable: (s) => hasProject(s) && Boolean(s.commands.space.mainPreviewTarget()),
    open: (s, b) => void s.commands.space.openLiveApp(b),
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
