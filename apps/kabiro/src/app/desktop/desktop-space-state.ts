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
import type { OpenTicketPill } from "./top-dock";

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
export type StageRegion = "board" | "document" | "ide" | "preview";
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
export type InterviewReplyTarget = {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
};
export type RecentTicketPill = {
  readonly projectID: string;
  readonly ticketID: string;
  readonly title: string;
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
export const useDesktopShell = (): DesktopShellContextValue => useContext(DesktopShellContext);
export const useStudioWindowChrome = (): Accessor<StudioWindowChrome> => {
  const s = useDesktopShell();
  return () => ({ onClose: s.nav.closeDocument, closeLabel: t("desktop.closeWindow") });
};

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

export const defaultStageSlot = (space: DesktopSpaceKind): StageRegion =>
  space === "board" || space === "ide" || space === "preview" ? space : "document";

export const sidebarDefaultRatio = (space: DesktopSpaceKind, sparseInterview = false): number =>
  space === "board" ? 32 : space === "ticket" ? (sparseInterview ? 58 : 36) : 34;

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
    showInDock?: boolean;
    isActive: (s: DesktopShellContextValue) => boolean;
    isAvailable: (s: DesktopShellContextValue) => boolean;
    isVisible?: (s: DesktopShellContextValue) => boolean;
    open: (s: DesktopShellContextValue) => void;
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
      isActive: (s) => s.windowState.desktopSpace() === "system",
      isVisible: (s) => s.permissions.canDevelopProject() || s.permissions.canManageProject(),
      isAvailable: (s) =>
        hasProject(s) && (s.permissions.canDevelopProject() || s.permissions.canManageProject()),
      open: (s) => s.nav.openSystemSpace(),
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
      isActive: (s) => s.windowState.desktopSpace() === "knowledge",
      isAvailable: hasProject,
      open: (s) => s.nav.openWikiSpace(),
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
      isActive: (s) => s.windowState.desktopSpace() === "ide",
      isVisible: (s) => s.permissions.canDevelopProject(),
      isAvailable: (s) => hasProject(s) && s.permissions.canDevelopProject(),
      open: (s) => void s.commands.space.openPersonalIDE(),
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
      isActive: (s) => s.windowState.desktopSpace() === "preview",
      isAvailable: (s) => hasProject(s) && Boolean(s.commands.space.mainPreviewTarget()),
      open: (s) => void s.commands.space.openLiveApp(),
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
