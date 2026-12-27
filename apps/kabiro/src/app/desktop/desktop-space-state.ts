import { type Accessor, createContext, createStore, useContext } from "solid-js";
import type { EpicProposal, InterviewQuestion } from "#domain/conversation";
import type { TicketDeliverySummary } from "../../coding/delivery/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { deriveWorkspaceID } from "../../coding/workspace/client";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import { type ProjectSummary, ticketReference } from "../../planning/projects/contracts";
import type { PersonalTicketDraft, Ticket, TicketDetail } from "../../planning/tickets/contracts";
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
export type DesktopSpaceKind = "board" | WorkspaceView;
export type SplitPaneSlot = "board" | "document" | "ide" | "preview" | "chat";
export type StagePaneSlot = Exclude<SplitPaneSlot, "chat">;
export type DesktopProject = ProjectSummary;
export type { TicketDetail };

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
type DraftPillEntry = { readonly id: string; readonly label: string };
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
export type ProjectPaneState = {
  readonly ide?: IDEPaneState | undefined;
  readonly preview?: PreviewPaneState | undefined;
  readonly personalWorkspaceID?: string | undefined;
  readonly drafts?: readonly DraftPillEntry[] | undefined;
  readonly active?:
    | { readonly view: "ide" }
    | { readonly view: "preview" }
    | EphemeralDocumentView
    | undefined;
};
export type KabiroDesktopProps = Pick<
  Bootstrap,
  "identity" | "modelRelayConfigured" | "forgeOrigins" | "initialProjects" | "initialBoard"
> & { session: Session };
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
export type ChatTarget =
  | { readonly kind: "orchestrator" }
  | { readonly kind: "ticket"; readonly ticketID: string }
  | { readonly kind: "coding"; readonly workspaceID?: string | undefined };
export type SessionSelection =
  { readonly kind: "latest" } | { readonly kind: "session" | "draft"; readonly id: string };
export type DesktopLayoutState = {
  readonly workspaceVisible: boolean;
  readonly primary: SplitPaneSlot;
  readonly secondary: SplitPaneSlot | null;
  readonly narrowPane: "primary" | "secondary";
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
export type RecentTicketPill = {
  readonly projectID: string;
  readonly ticketID: string;
  readonly title: string;
};
type SplitLayout = {
  readonly split: boolean;
  readonly primary: SplitPaneSlot;
  readonly secondary: SplitPaneSlot | null;
  readonly primaryLabel: string;
  readonly secondaryLabel: string;
  readonly defaultRatio: number;
};

export const selectedSessionId = (sel: SessionSelection) =>
  sel.kind === "session" ? sel.id : undefined;
export const sessionSelectionKey = (sel: SessionSelection) =>
  sel.kind === "latest" ? undefined : sel.id;
export const activeOrchestratorConversationId = (
  sel: SessionSelection,
  current: { readonly id: string; readonly ticketId?: string | null | undefined } | undefined,
) => selectedSessionId(sel) ?? (current && !current.ticketId ? current.id : undefined);

export const createDesktopWorkspaceStore = () =>
  createStore<{
    chatTarget: ChatTarget;
    session: SessionSelection;
    islandMode: "idle" | "peek";
    islandNotification:
      | {
          readonly id: string;
          readonly title: string;
          readonly subtitle?: string | undefined;
          readonly tone: "info" | "success" | "danger";
          readonly badge?: string | undefined;
          readonly onOpen?: (() => void) | undefined;
        }
      | undefined;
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
  }>({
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

export type DesktopShellContextValue = DesktopContext;
export const DesktopShellContext = createContext<DesktopShellContextValue>();
export const StudioWindowChromeContext = createContext<Accessor<StudioWindowChrome> | null>(null);
export const useDesktopShell = (): DesktopShellContextValue => useContext(DesktopShellContext);
export const useStudioWindowChrome = (): Accessor<StudioWindowChrome | undefined> => {
  const read = useContext(StudioWindowChromeContext);
  return () => read?.();
};

export const MIN_SPLIT_PANE_PX = 320;
export const TERMINAL_CHANGE_STATES = new Set(["cancelled", "delivering", "delivered"]);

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
    input.space === "ide"
      ? { kind: "coding" }
      : input.space === "ticket" && input.selectedTicketID
        ? { kind: "ticket", ticketID: input.selectedTicketID }
        : ["board", "system", "knowledge", "ticket-draft"].includes(input.space)
          ? { kind: "orchestrator" }
          : undefined;
  const cur = input.currentTarget;
  const same =
    desired?.kind === cur.kind &&
    (desired.kind !== "ticket" || desired.ticketID === (cur as { ticketID: string }).ticketID) &&
    (desired.kind !== "coding" ||
      desired.workspaceID === (cur as { workspaceID?: string }).workspaceID);
  return desired && !same ? desired : undefined;
}

export const isSplitSwappable = (l: Pick<SplitLayout, "primary" | "secondary">) =>
  l.secondary !== null && l.primary !== "chat" && l.secondary !== "chat";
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
  const [workspaceVisible, narrowPane] = [
    options?.workspaceVisible ?? state.workspaceVisible,
    options?.narrowPane ?? "primary",
  ];
  if (mode === "stage")
    return {
      workspaceVisible,
      primary: state.primary === "chat" ? "chat" : slot,
      secondary: state.primary === "chat" && slot !== "chat" ? slot : null,
      narrowPane,
    };
  if (mode === "solo" || !mode.beside || mode.beside === slot)
    return { workspaceVisible, primary: slot, secondary: null, narrowPane };
  return mode.beside === "chat"
    ? { workspaceVisible, primary: "chat", secondary: slot, narrowPane }
    : { workspaceVisible, primary: slot, secondary: mode.beside, narrowPane };
}

export const swapPanes = (s: DesktopLayoutState): DesktopLayoutState =>
  isSplitSwappable(s) && s.secondary ? { ...s, primary: s.secondary, secondary: s.primary } : s;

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
      : { ...state, primary: "chat", secondary: stageSlot, narrowPane };
  return {
    ...state,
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
    const next = state.secondary ?? stageSlot;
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
  const sanitize = (s: SplitPaneSlot): SplitPaneSlot =>
    s === "document" && !canShowDoc ? stageSlot : s;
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
    keepPrimaryIntact && input.proposed ? `${primaryTabID}:${input.proposed.id}` : primaryTabID;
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

export const isRunningProjectChange = (c: TicketDeliverySummary, projectID: string | undefined) =>
  Boolean(
    projectID &&
      c.projectId === projectID &&
      (c.buildTurnState === "running" ||
        c.deliveryState === "verifying" ||
        c.state === "delivering"),
  );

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
      (d): OpenTicketPill => ({
        id: d.id,
        kind: "draft",
        ticketID: d.id,
        ref: t("common.draft"),
        title: d.label || t("common.newTicket"),
        active: d.id === activeDraftID,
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
const spaceDef = (
  id: "home" | "system" | "wiki" | "ide" | "preview",
  paletteId: string,
  chordKey: string,
  icon: IconName,
  keys: readonly [TranslationKey, TranslationKey, TranslationKey, TranslationKey],
  opts: {
    drag?: DockDragPayload;
    showInDock?: boolean;
    isActive: (s: DesktopShellContextValue) => boolean;
    isAvailable: (s: DesktopShellContextValue) => boolean;
    isVisible?: (s: DesktopShellContextValue) => boolean;
    open: (s: DesktopShellContextValue, beside: boolean) => void;
  },
) => ({
  id,
  paletteId,
  chordKey,
  kbd: `G,${chordKey.toUpperCase()}`,
  icon,
  label: keys[0],
  tooltip: keys[1],
  shortcutLabel: keys[2],
  keywords: keys[3],
  ...opts,
});

export const DESKTOP_SPACES = [
  spaceDef(
    "home",
    "space:board",
    "h",
    "kanban",
    ["desktop.home", "desktop.homeBoard", "desktop.shortcutGoHome", "desktop.paletteKeywordsHome"],
    {
      isActive: (s) => s.windowState.desktopSpace() === "board",
      isAvailable: () => true,
      open: (s) => s.nav.openBoard(),
    },
  ),
  spaceDef(
    "system",
    "space:system",
    "s",
    "system",
    [
      "common.system",
      "desktop.dockSystemTooltip",
      "desktop.shortcutGoSystem",
      "desktop.paletteKeywordsSystem",
    ],
    {
      drag: { kind: "system" },
      isActive: (s) => s.windowState.desktopSpace() === "system",
      isVisible: (s) => s.permissions.canDevelopProject() || s.permissions.canManageProject(),
      isAvailable: (s) =>
        hasProject(s) && (s.permissions.canDevelopProject() || s.permissions.canManageProject()),
      open: (s, b) => s.nav.openSystemSpace(b),
    },
  ),
  spaceDef(
    "wiki",
    "space:wiki",
    "w",
    "knowledge",
    [
      "common.wiki",
      "desktop.dockWikiTooltip",
      "desktop.shortcutGoWiki",
      "desktop.paletteKeywordsWiki",
    ],
    {
      drag: { kind: "wiki" },
      isActive: (s) => s.windowState.desktopSpace() === "knowledge",
      isAvailable: hasProject,
      open: (s, b) => s.nav.openWikiSpace(b),
    },
  ),
  spaceDef(
    "ide",
    "space:ide",
    "i",
    "ide",
    [
      "desktop.ide",
      "desktop.dockIdeTooltip",
      "desktop.shortcutGoIde",
      "desktop.paletteKeywordsIde",
    ],
    {
      drag: { kind: "ide" },
      isActive: (s) => s.windowState.hasPane("ide"),
      isVisible: (s) => s.permissions.canDevelopProject(),
      isAvailable: (s) => hasProject(s) && s.permissions.canDevelopProject(),
      open: (s, b) => void s.commands.space.openPersonalIDE(b),
    },
  ),
  spaceDef(
    "preview",
    "space:preview",
    "p",
    "preview",
    [
      "common.preview",
      "desktop.dockPreviewTooltip",
      "desktop.shortcutGoPreview",
      "desktop.paletteKeywordsPreview",
    ],
    {
      showInDock: false,
      drag: { kind: "preview" },
      isActive: (s) => s.windowState.hasPane("preview"),
      isAvailable: (s) => hasProject(s) && Boolean(s.commands.space.mainPreviewTarget()),
      open: (s, b) => void s.commands.space.openLiveApp(b),
    },
  ),
] as const;

export const DESKTOP_THEME_OPTIONS = (
  [
    [
      "system",
      "monitor",
      "common.system",
      "desktop.paletteAppearanceSystem",
      "desktop.paletteKeywordsThemeSystem",
    ],
    [
      "light",
      "sun",
      "common.light",
      "desktop.paletteAppearanceLight",
      "desktop.paletteKeywordsThemeLight",
    ],
    [
      "dark",
      "moon",
      "common.dark",
      "desktop.paletteAppearanceDark",
      "desktop.paletteKeywordsThemeDark",
    ],
  ] as readonly [ThemePreference, IconName, TranslationKey, TranslationKey, TranslationKey][]
).map(([id, icon, label, paletteLabel, keywords]) => ({ id, icon, label, paletteLabel, keywords }));
