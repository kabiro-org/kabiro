import { createSignal } from "solid-js";
import type { PersonalTicketDraft } from "../../coding/change/contracts";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";

export type DesktopSpaceKind =
  | "board"
  | "agents"
  | "system"
  | "wiki"
  | "live-app"
  | "my-ide"
  | "ticket"
  | "settings"
  | "ticket-draft"
  | "epic-proposal"
  | "trash"
  | "inbox";

type CodingChatSpace = "ide" | "system" | "agents";
export type ChatTarget =
  | { readonly kind: "orchestrator" }
  | { readonly kind: "ticket"; readonly ticketID: string }
  | { readonly kind: "coding"; readonly space: CodingChatSpace };

export type SplitPaneSlot = "board" | "document" | "ide" | "preview" | "chat";
export type StagePaneSlot = Exclude<SplitPaneSlot, "chat">;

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

const STATIC_SPACE_LABELS = {
  board: "desktop.home",
  agents: "desktop.agents",
  system: "common.system",
  wiki: "common.wiki",
  "my-ide": "desktop.ide",
  "live-app": "common.preview",
  "epic-proposal": "desktop.epicProposal",
  settings: "common.settings",
  trash: "common.trash",
  inbox: "common.inbox",
} as const;

export function desktopSpaceLabel(
  space: DesktopSpaceKind,
  options?: { ticketRef?: string | undefined; draftTitle?: string | undefined },
): string {
  if (space === "ticket") return options?.ticketRef || t("desktop.ticket");
  if (space === "ticket-draft") return options?.draftTitle?.trim() || t("common.newTicket");
  return t(STATIC_SPACE_LABELS[space as keyof typeof STATIC_SPACE_LABELS]);
}

function paneLabel(slot: SplitPaneSlot, space: DesktopSpaceKind, ticketLabel?: string): string {
  if (slot === "board") return t("desktop.home");
  if (slot === "document") return desktopSpaceLabel(space, { ticketRef: ticketLabel });
  const ticket = space === "ticket";
  if (slot === "chat") return t(ticket ? "desktop.ticketChat" : "common.chatActorAssistant");
  if (slot === "ide") return t(ticket ? "desktop.branchIde" : "desktop.ide");
  return t(ticket ? "desktop.branchPreview" : "common.preview");
}

export const isSplitSwappable = (layout: Pick<SplitLayout, "primary" | "secondary">): boolean =>
  layout.secondary !== null && layout.primary !== "chat" && layout.secondary !== "chat";

const TAB_VIEW_TO_SPACE: Record<WorkspaceTab["view"], DesktopSpaceKind> = {
  agents: "agents",
  system: "system",
  knowledge: "wiki",
  ide: "my-ide",
  preview: "live-app",
  ticket: "ticket",
  settings: "settings",
  "ticket-draft": "ticket-draft",
  "epic-proposal": "epic-proposal",
  trash: "trash",
  inbox: "inbox",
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

type LayoutOptions = {
  workspaceVisible?: boolean | undefined;
  narrowPane?: "primary" | "secondary" | undefined;
};

export function openSolo(
  state: DesktopLayoutState,
  slot: SplitPaneSlot,
  options?: LayoutOptions,
): DesktopLayoutState {
  const workspaceVisible = options?.workspaceVisible ?? state.workspaceVisible;
  const narrowPane = options?.narrowPane ?? "primary";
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

export function openBeside(
  state: DesktopLayoutState,
  left: SplitPaneSlot,
  right: SplitPaneSlot | null,
  options?: LayoutOptions,
): DesktopLayoutState {
  if (!right || left === right) return openSolo(state, left, options);
  const workspaceVisible = options?.workspaceVisible ?? state.workspaceVisible;
  const narrowPane = options?.narrowPane ?? "primary";
  return right === "chat"
    ? { workspaceVisible, primary: "chat", secondary: left, narrowPane }
    : { workspaceVisible, primary: left, secondary: right, narrowPane };
}

export function swapPanes(state: DesktopLayoutState): DesktopLayoutState {
  return isSplitSwappable(state) && state.secondary
    ? {
        workspaceVisible: state.workspaceVisible,
        primary: state.secondary,
        secondary: state.primary,
        narrowPane: state.narrowPane,
      }
    : state;
}

export function dockChat(
  state: DesktopLayoutState,
  stageSlot: StagePaneSlot,
  options?: { narrow?: boolean | undefined; openOnlyIfClosed?: boolean | undefined },
): DesktopLayoutState {
  const narrowPane = options?.narrow ? "primary" : state.narrowPane;
  if (state.primary === "chat") {
    if (state.secondary !== null || options?.openOnlyIfClosed) {
      return narrowPane === state.narrowPane ? state : { ...state, narrowPane };
    }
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

export function openStageSpace(
  state: DesktopLayoutState,
  stageSlot: StagePaneSlot,
  workspaceVisible: boolean,
): DesktopLayoutState {
  return state.primary === "chat"
    ? { workspaceVisible, primary: "chat", secondary: stageSlot, narrowPane: "primary" }
    : { workspaceVisible, primary: stageSlot, secondary: null, narrowPane: "primary" };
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
  if (slot === "document" && remaining === "chat") {
    return { workspaceVisible: false, primary: "chat", secondary: "board", narrowPane: "primary" };
  }
  return {
    workspaceVisible: remaining === "board" ? false : state.workspaceVisible,
    primary: remaining,
    secondary: null,
    narrowPane: "primary",
    ...(remaining === "chat" ? { returnSlot: "board" as const } : {}),
  };
}

function defaultSplitRatio(
  primary: SplitPaneSlot,
  secondary: SplitPaneSlot | null,
  space: DesktopSpaceKind,
): number {
  if (!secondary) {
    if (primary === "chat") return 50;
    return space === "ticket" ? 58 : space === "my-ide" || space === "live-app" ? 54 : 50;
  }
  if (primary === "chat") return secondary === "board" ? 32 : space === "ticket" ? 36 : 34;
  const pair = new Set<SplitPaneSlot>([primary, secondary]);
  if (pair.has("ide") && pair.has("preview")) {
    const ideLeft = space === "ticket" ? 52 : 54;
    return primary === "ide" ? ideLeft : 100 - ideLeft;
  }
  const primaryBase = pair.has("document") && space === "ticket" ? 58 : 56;
  return primary === defaultStageSlot(space) ? primaryBase : 100 - primaryBase;
}

export function resolvePaneLayout(
  state: DesktopLayoutState,
  space: DesktopSpaceKind,
  ticketLabel?: string,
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
    defaultRatio: defaultSplitRatio(primary, secondary, space),
  };
}

function sameChatTarget(a: ChatTarget, b: ChatTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "ticket" && b.kind === "ticket") return a.ticketID === b.ticketID;
  if (a.kind === "coding" && b.kind === "coding") return a.space === b.space;
  return true;
}

export function pushChatHistory(
  history: readonly ChatTarget[],
  from: ChatTarget,
  to: ChatTarget,
): ChatTarget[] {
  if (sameChatTarget(from, to)) return [...history];
  const filtered = history.filter((entry) => !sameChatTarget(entry, to));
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
  const hasDirtyRetained =
    input.retained.title.trim().length > 0 || input.retained.description.trim().length > 0;
  const keepPrimaryIntact = Boolean(
    input.proposed && hasDirtyRetained && input.retained.id !== input.proposed.id,
  );
  const tabID =
    keepPrimaryIntact && input.proposed
      ? `ticket-draft:${input.projectID}:${input.proposed.id}`
      : primaryTabID;
  const storageKey = keepPrimaryIntact
    ? tabID.replace(/^ticket-draft:/, `ticket-draft:${input.userID}:`)
    : input.primaryStorageKey;
  const base = input.proposed ?? input.retained;
  return {
    primaryTabID,
    tabID,
    storageKey,
    draft: input.stage ? { ...base, stage: input.stage } : base,
    keepPrimaryIntact,
  };
}

export const MIN_SPLIT_PANE_PX = 320;
export const SPLIT_DIVIDER_PX = 10;
export type SplitDropSide = "left" | "right";
export interface SplitDropPlan {
  readonly companion: SplitPaneSlot | null;
  readonly desiredLeft: SplitPaneSlot;
  readonly desiredRight: SplitPaneSlot | null;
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
    if (!existing || existing === droppedSlot) {
      return { companion: null, desiredLeft: droppedSlot, desiredRight: null };
    }
    if (existing === "chat") {
      return { companion: "chat", desiredLeft: "chat", desiredRight: droppedSlot };
    }
    return side === "left"
      ? { companion: existing, desiredLeft: droppedSlot, desiredRight: existing }
      : { companion: existing, desiredLeft: existing, desiredRight: droppedSlot };
  }
  const { primary: left, secondary: right } = layout;
  if (left === "chat" && droppedSlot === right) {
    return { companion: "chat", desiredLeft: "chat", desiredRight: right };
  }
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

export function clampSplitRatio(
  requestedPercent: number,
  containerWidthPx: number,
  minPanePx = MIN_SPLIT_PANE_PX,
  dividerPx = SPLIT_DIVIDER_PX,
): number {
  const usable = Math.max(1, containerWidthPx - dividerPx);
  if (usable <= minPanePx * 2) return 50;
  const minPercent = (minPanePx / usable) * 100;
  return Math.max(minPercent, Math.min(100 - minPercent, Math.round(requestedPercent * 10) / 10));
}

export type TicketNarrativeStage = "Planning" | "Implementation" | "Review & revisions";

export function resolveTimelineItemChapter(
  item: {
    kind: "conversation" | "change-agent" | "activity-group";
    entry?: { mode: "plan" | "build"; kind: string; payload?: Record<string, unknown> };
  },
  seenImplementation: boolean,
): TicketNarrativeStage {
  if (item.kind !== "conversation" || item.entry?.mode === "build") return "Implementation";
  return item.entry && seenImplementation ? "Review & revisions" : "Planning";
}

const [activeIDEFile, setActiveIDEFile] = createSignal<
  { readonly workspaceID: string; readonly path: string } | undefined
>(undefined);

export { activeIDEFile, setActiveIDEFile };

export interface WarmupEnvironment {
  constrained(): boolean;
  afterLoad(run: () => void): () => void;
  whenIdle(run: () => void): () => void;
}

export function scheduleWarmup(options: {
  prefetch(): void;
  warm(): void;
  environment: WarmupEnvironment;
}) {
  let stopped = false;
  let cancelIdle: (() => void) | undefined;
  const cancelLoad = options.environment.afterLoad(() => {
    if (stopped) return;
    cancelIdle = options.environment.whenIdle(() => {
      if (stopped) return;
      options.prefetch();
      if (!options.environment.constrained()) options.warm();
    });
  });
  return () => {
    stopped = true;
    cancelLoad();
    cancelIdle?.();
  };
}

export function browserWarmupEnvironment(): WarmupEnvironment {
  return {
    constrained: () => matchMedia("(max-width: 760px), (pointer: coarse)").matches,
    afterLoad(run) {
      if (document.readyState === "complete") {
        const timer = setTimeout(run, 0);
        return () => clearTimeout(timer);
      }
      window.addEventListener("load", run, { once: true });
      return () => window.removeEventListener("load", run);
    },
    whenIdle(run) {
      if (typeof requestIdleCallback === "function") {
        const handle = requestIdleCallback(run, { timeout: 2_000 });
        return () => cancelIdleCallback(handle);
      }
      const timer = setTimeout(run, 200);
      return () => clearTimeout(timer);
    },
  };
}

export type RuntimeContextGroup = "project" | "ticket" | "other";
export type RuntimeContextStatusTone = "success" | "warning" | "danger";

export interface RuntimeContextSubOption {
  id: string;
  label: string;
  badge?: string | undefined;
  detail?: string | undefined;
  statusTone?: RuntimeContextStatusTone | undefined;
}

export interface RuntimeContextOption {
  id: string;
  label: string;
  triggerLabel?: string | undefined;
  badge?: string | undefined;
  detail?: string | undefined;
  group: RuntimeContextGroup;
  statusTone?: RuntimeContextStatusTone | undefined;
  children?: readonly RuntimeContextSubOption[] | undefined;
}

export interface ResolvedRuntimeContext {
  option: RuntimeContextOption;
  child?: RuntimeContextSubOption | undefined;
}

export function resolveSelectedRuntimeContext(
  options: readonly RuntimeContextOption[],
  selectedID: string,
  hasFallbackLabel: boolean,
): ResolvedRuntimeContext | undefined {
  for (const option of options) {
    const child = option.children?.find((c) => c.id === selectedID);
    if (child) return { option, child };
  }
  const exact = options.find((o) => o.id === selectedID);
  if (exact) {
    return { option: exact, child: exact.children?.length === 1 ? exact.children[0] : undefined };
  }
  if (hasFallbackLabel || options.length === 0) return undefined;
  const first = options[0];
  return first ? { option: first, child: first.children?.[0] } : undefined;
}

export const countRuntimeContextChoices = (options: readonly RuntimeContextOption[]): number =>
  options.reduce((total, option) => total + Math.max(1, option.children?.length ?? 0), 0);
