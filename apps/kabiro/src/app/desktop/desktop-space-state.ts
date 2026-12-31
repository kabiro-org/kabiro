import { type Accessor, createContext, createStore, useContext } from "solid-js";
import type { InterviewQuestion } from "#domain/conversation";
import type { TicketDeliverySummary } from "../../coding/delivery/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { deriveWorkspaceID } from "../../coding/workspace/client";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import { type ProjectSummary, ticketReference } from "../../planning/projects/contracts";
import type { Ticket, TicketDetail } from "../../planning/tickets/contracts";
import type { Session } from "../../platform/access/contracts";
import type { Bootstrap } from "../bootstrap/contracts";
import { type TranslationKey, t } from "../i18n/client";
import type { BesidePane, BesideSide } from "../navigation/params";
import type { IconName } from "../ui/icon";
import type { ThemePreference } from "../ui/theme";
import type { StudioWindowChrome } from "../ui/workspace-chrome";
import type { DesktopContext } from "./kabiro";
import type { OpenTicketPill } from "./top-dock";

export type WorkspaceView =
  "ticket-draft" | "ticket" | "system" | "knowledge" | "ide" | "preview" | "settings" | "trash";
export type DesktopSpaceKind = "board" | WorkspaceView;
export type StageRegion = "board" | "document" | "ide" | "preview";
export type StageDropZone = BesideSide | "full";
export type DockSplitPayload =
  | { readonly kind: "beside"; readonly pane: BesidePane }
  | { readonly kind: "space"; readonly space: "system" | "wiki" }
  | { readonly kind: "ticket"; readonly ticketID: string }
  | { readonly kind: "window"; readonly region: StageRegion };
export type StageDropAction =
  | { readonly kind: "none" }
  | { readonly kind: "close-beside" }
  | { readonly kind: "open-board" }
  | { readonly kind: "open-pane"; readonly pane: "ide" | "preview" }
  | {
      readonly kind: "set-beside";
      readonly beside: BesidePane;
      readonly besideSide: BesideSide | undefined;
    }
  | { readonly kind: "set-beside-side"; readonly besideSide: BesideSide | undefined }
  | {
      readonly kind: "navigate-space";
      readonly space: "system" | "wiki";
      readonly projectID: string;
      readonly beside?: BesidePane | undefined;
      readonly besideSide?: BesideSide | undefined;
    }
  | {
      readonly kind: "navigate-ticket";
      readonly ticketID: string;
      readonly projectID: string;
      readonly beside?: BesidePane | undefined;
      readonly besideSide?: BesideSide | undefined;
    };

const DOCK_SPLIT_MIME = "application/x-kabiro-dock-split";
const VALID_SPLIT_PANES = new Set<BesidePane>(["board", "ide", "preview"]);
const VALID_STAGE_REGIONS = new Set<StageRegion>(["board", "document", "ide", "preview"]);

export const hasDockSplitType = (e: DragEvent) =>
  Boolean(
    e.dataTransfer?.types &&
      [...e.dataTransfer.types].some((v) => v.toLowerCase() === DOCK_SPLIT_MIME),
  );

export const writeDockSplitPayload = (e: DragEvent, payload: DockSplitPayload) => {
  if (!e.dataTransfer) return;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData(DOCK_SPLIT_MIME, JSON.stringify(payload));
  e.dataTransfer.setData("text/plain", payload.kind);
};

export const readDockSplitPayload = (e: DragEvent): DockSplitPayload | undefined => {
  const raw = e.dataTransfer?.getData(DOCK_SPLIT_MIME)?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed["kind"] === "beside" &&
      typeof parsed["pane"] === "string" &&
      VALID_SPLIT_PANES.has(parsed["pane"] as BesidePane)
    )
      return { kind: "beside", pane: parsed["pane"] as BesidePane };
    if (
      parsed["kind"] === "window" &&
      typeof parsed["region"] === "string" &&
      VALID_STAGE_REGIONS.has(parsed["region"] as StageRegion)
    )
      return { kind: "window", region: parsed["region"] as StageRegion };
    if (parsed["kind"] === "space" && (parsed["space"] === "system" || parsed["space"] === "wiki"))
      return { kind: "space", space: parsed["space"] };
    if (parsed["kind"] === "ticket" && typeof parsed["ticketID"] === "string" && parsed["ticketID"])
      return { kind: "ticket", ticketID: parsed["ticketID"] };
  } catch {}
  return undefined;
};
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
export type ProjectPaneState = {
  readonly ide?: IDEPaneState | undefined;
  readonly preview?: PreviewPaneState | undefined;
  readonly personalWorkspaceID?: string | undefined;
  readonly drafts?: readonly DraftPillEntry[] | undefined;
};
export type KabiroDesktopProps = Pick<
  Bootstrap,
  | "identity"
  | "modelRelayConfigured"
  | "personalSandboxEnabled"
  | "forgeOrigins"
  | "initialProjects"
  | "initialBoard"
> & { session: Session };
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
    crossProjectReturn:
      | { readonly projectID: string; readonly projectName: string; readonly target: ChatTarget }
      | undefined;
    ideNavigation: ActivityNavigationRequest | undefined;
    pendingInterviewAnswer:
      | {
          key: string;
          questionID: string;
          text: string;
          selectedOptionIds?: readonly string[] | undefined;
        }
      | undefined;
    boardArchiveTab: "closed" | "completed" | "trash";
  }>({
    chatTarget: { kind: "orchestrator" },
    session: { kind: "latest" },
    islandMode: "idle",
    crossProjectReturn: undefined,
    ideNavigation: undefined,
    pendingInterviewAnswer: undefined,
    boardArchiveTab: "closed",
  });

export type DesktopShellContextValue = DesktopContext;
export const DesktopShellContext = createContext<DesktopShellContextValue>();
export const useDesktopShell = (): DesktopShellContextValue => useContext(DesktopShellContext);
export const useStudioWindowChrome = (): Accessor<StudioWindowChrome> => {
  const s = useDesktopShell();
  return () => ({ onClose: s.nav.closeDocument, closeLabel: t("desktop.closeWindow") });
};

export const TERMINAL_CHANGE_STATES = new Set(["cancelled", "queued", "delivering", "delivered"]);

const STATIC_SPACE_LABELS = {
  board: "desktop.home",
  system: "common.system",
  knowledge: "common.wiki",
  ide: "desktop.ide",
  preview: "common.preview",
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

export function resolveEffectiveBeside(input: {
  readonly raw: BesidePane | undefined;
  readonly narrow: boolean;
  readonly chatExpanded: boolean;
  readonly space: DesktopSpaceKind;
  readonly canDevelop: boolean;
}): BesidePane | undefined {
  if (input.narrow || input.chatExpanded) return undefined;
  if (!input.raw || input.raw === defaultStageSlot(input.space)) return undefined;
  if (input.raw === "ide" && !input.canDevelop) return undefined;
  return input.raw;
}

export const isIslandSuppressed = (
  space: DesktopSpaceKind,
  beside: BesidePane | undefined,
): boolean => space === "ide" || space === "settings" || space === "trash" || beside === "ide";

const openRegionFullWidth = (region: BesidePane, canDevelop: boolean): StageDropAction =>
  region === "board"
    ? { kind: "open-board" }
    : region === "ide"
      ? canDevelop
        ? { kind: "open-pane", pane: "ide" }
        : { kind: "none" }
      : { kind: "open-pane", pane: "preview" };

const resolveRegionDrop = (
  region: StageRegion,
  zone: StageDropZone,
  primary: StageRegion,
  beside: BesidePane | undefined,
  canDevelop: boolean,
): StageDropAction => {
  if (zone === "full") {
    if (region === primary) return beside ? { kind: "close-beside" } : { kind: "none" };
    return region === "document" ? { kind: "none" } : openRegionFullWidth(region, canDevelop);
  }
  if (region === primary) {
    const besideSide: BesideSide | undefined = zone === "left" ? undefined : "left";
    if (beside) return { kind: "set-beside-side", besideSide };
    return primary === "board"
      ? { kind: "none" }
      : { kind: "set-beside", beside: "board", besideSide };
  }
  const besideSide: BesideSide | undefined = zone === "left" ? "left" : undefined;
  return region === beside
    ? { kind: "set-beside-side", besideSide }
    : region === "document"
      ? { kind: "none" }
      : { kind: "set-beside", beside: region, besideSide };
};

export function resolveStageDropAction(input: {
  readonly payload: DockSplitPayload;
  readonly zone: StageDropZone;
  readonly space: DesktopSpaceKind;
  readonly beside: BesidePane | undefined;
  readonly canDevelop: boolean;
  readonly projectID: string | undefined;
}): StageDropAction {
  const { payload, zone, beside, canDevelop, projectID } = input;
  const primary = defaultStageSlot(input.space);
  if (payload.kind === "window") {
    if (payload.region !== primary && payload.region !== beside) return { kind: "none" };
    return resolveRegionDrop(payload.region, zone, primary, beside, canDevelop);
  }
  if (payload.kind === "beside") {
    if (payload.pane === "ide" && !canDevelop) return { kind: "none" };
    return resolveRegionDrop(payload.pane, zone, primary, beside, canDevelop);
  }
  if (!projectID) return { kind: "none" };
  const keepBeside = zone === "full" ? undefined : primary === "document" ? beside : primary;
  const besideSide: BesideSide | undefined = keepBeside && zone === "right" ? "left" : undefined;
  const split = {
    ...(keepBeside ? { beside: keepBeside } : {}),
    ...(besideSide ? { besideSide } : {}),
  };
  return payload.kind === "ticket"
    ? { kind: "navigate-ticket", ticketID: payload.ticketID, projectID, ...split }
    : { kind: "navigate-space", space: payload.space, projectID, ...split };
}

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
        c.state === "queued" ||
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
