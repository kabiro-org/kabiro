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

export type ChatDock = "closed" | "docked" | "expanded";
type CodingChatSpace = "ide" | "system" | "agents";

export type ChatTarget =
  | { readonly kind: "orchestrator" }
  | { readonly kind: "ticket"; readonly ticketID: string }
  | { readonly kind: "coding"; readonly space: CodingChatSpace };

export type TicketArtifactMode = "document" | "preview" | "ide" | "split-ide-preview";
export type RuntimeSplitMode = "none" | "ide-preview";
export type SplitPaneSlot = "board" | "document" | "ide" | "preview" | "chat";
export type StageSecondaryPane = Exclude<SplitPaneSlot, "chat">;

export interface SplitLayout {
  readonly split: boolean;
  readonly primary: SplitPaneSlot | null;
  readonly secondary: SplitPaneSlot | null;
  readonly primaryLabel: string;
  readonly secondaryLabel: string;
  readonly defaultRatio: number;
}

const PROJECT_TITLE_SPACES = {
  board: { plain: "desktop.home", withProject: "desktop.homeProjectTitle" },
  agents: { plain: "desktop.agents", withProject: "desktop.agentsProjectTitle" },
  system: { plain: "desktop.system", withProject: "desktop.systemProjectTitle" },
  wiki: { plain: "common.wiki", withProject: "desktop.wikiProjectTitle" },
} as const;

const STATIC_SPACE_LABELS = {
  "my-ide": "desktop.ide",
  "live-app": "desktop.preview",
  "epic-proposal": "desktop.epicProposal",
  settings: "common.settings",
  trash: "common.trash",
  inbox: "common.inbox",
} as const;

export function desktopSpaceLabel(
  space: DesktopSpaceKind,
  options?: {
    ticketRef?: string | undefined;
    draftTitle?: string | undefined;
    projectName?: string | undefined;
    includeProject?: boolean | undefined;
  },
): string {
  if (space === "ticket") return options?.ticketRef || t("desktop.ticket");
  if (space === "ticket-draft") return options?.draftTitle?.trim() || t("desktop.newTicket");
  if (space in PROJECT_TITLE_SPACES) {
    const entry = PROJECT_TITLE_SPACES[space as keyof typeof PROJECT_TITLE_SPACES];
    const project = options?.includeProject ? options.projectName : undefined;
    return project ? t(entry.withProject, { project }) : t(entry.plain);
  }
  return t(STATIC_SPACE_LABELS[space as keyof typeof STATIC_SPACE_LABELS]);
}

function paneLabel(slot: SplitPaneSlot, space: DesktopSpaceKind, ticketLabel?: string): string {
  if (slot === "board") return t("desktop.home");
  if (slot === "document") return desktopSpaceLabel(space, { ticketRef: ticketLabel });
  const ticket = space === "ticket";
  if (slot === "chat") return t(ticket ? "desktop.ticketChat" : "desktop.assistant");
  if (slot === "ide") return t(ticket ? "desktop.branchIde" : "desktop.ide");
  return t(ticket ? "desktop.branchPreview" : "desktop.preview");
}

function isDocumentSpace(space: DesktopSpaceKind): boolean {
  return space !== "board" && space !== "my-ide" && space !== "live-app";
}

export function isSplitSwappable(layout: SplitLayout): boolean {
  return layout.split && layout.primary !== "chat" && layout.secondary !== "chat";
}

const TAB_VIEW_TO_SPACE: Record<WorkspaceTab["view"], DesktopSpaceKind> = {
  agents: "agents",
  system: "system",
  knowledge: "wiki",
  ide: "my-ide",
  preview: "live-app",
  chat: "board",
  ticket: "ticket",
  settings: "settings",
  "ticket-draft": "ticket-draft",
  "epic-proposal": "epic-proposal",
  trash: "trash",
  inbox: "inbox",
};

export function resolveDesktopSpace(
  workspaceVisible: boolean,
  activeTab: WorkspaceTab | undefined,
): DesktopSpaceKind {
  return workspaceVisible && activeTab ? TAB_VIEW_TO_SPACE[activeTab.view] : "board";
}

type SplitLayoutInput = {
  space: DesktopSpaceKind;
  chatDock: ChatDock;
  runtimeSplit: RuntimeSplitMode;
  ticketArtifactMode: TicketArtifactMode;
  secondaryPane?: StageSecondaryPane | null | undefined;
  panesSwapped?: boolean | undefined;
  ticketLabel?: string;
};

function createLayout(
  input: SplitLayoutInput,
  primary: SplitPaneSlot,
  secondary: SplitPaneSlot | null,
  defaultRatio: number,
): SplitLayout {
  return {
    split: secondary !== null,
    primary,
    secondary,
    primaryLabel: paneLabel(primary, input.space, input.ticketLabel),
    secondaryLabel: secondary ? paneLabel(secondary, input.space, input.ticketLabel) : "",
    defaultRatio,
  };
}

function stagePrimarySlot(input: SplitLayoutInput): {
  readonly primary: StageSecondaryPane;
  readonly chatRatio: number;
  readonly splitRatio: number;
  readonly soloRatio: number;
} {
  if (input.space === "board") {
    return { primary: "board", chatRatio: 32, splitRatio: 56, soloRatio: 50 };
  }
  if (input.space === "my-ide" || input.space === "live-app") {
    return {
      primary: input.space === "my-ide" ? "ide" : "preview",
      chatRatio: 34,
      splitRatio: 54,
      soloRatio: 54,
    };
  }
  if (input.space === "ticket") {
    const primary: StageSecondaryPane =
      input.ticketArtifactMode === "preview" || input.ticketArtifactMode === "ide"
        ? input.ticketArtifactMode
        : "document";
    return { primary, chatRatio: 36, splitRatio: 58, soloRatio: 58 };
  }
  return { primary: "document", chatRatio: 34, splitRatio: 56, soloRatio: 50 };
}

export function resolveSplitLayout(input: SplitLayoutInput): SplitLayout {
  if (input.chatDock === "expanded") return createLayout(input, "chat", null, 50);
  const stage = stagePrimarySlot(input);
  let base: SplitLayout;
  if (input.chatDock === "docked") {
    base = createLayout(input, "chat", stage.primary, stage.chatRatio);
  } else if (
    (input.space === "my-ide" || input.space === "live-app") &&
    input.runtimeSplit === "ide-preview"
  ) {
    base = createLayout(input, "ide", "preview", 54);
  } else if (input.space === "ticket" && input.ticketArtifactMode === "split-ide-preview") {
    base = createLayout(input, "ide", "preview", 52);
  } else {
    const companion =
      input.secondaryPane &&
      input.secondaryPane !== stage.primary &&
      (input.secondaryPane !== "document" || isDocumentSpace(input.space))
        ? input.secondaryPane
        : null;
    base = createLayout(
      input,
      stage.primary,
      companion,
      companion ? stage.splitRatio : stage.soloRatio,
    );
  }
  if (!input.panesSwapped || !isSplitSwappable(base) || !base.primary || !base.secondary) {
    return base;
  }
  return {
    ...base,
    primary: base.secondary,
    secondary: base.primary,
    primaryLabel: base.secondaryLabel,
    secondaryLabel: base.primaryLabel,
    defaultRatio: 100 - base.defaultRatio,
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
  if (last && sameChatTarget(last, from)) return filtered;
  return [...filtered, from].slice(-12);
}

export function popChatHistory(history: readonly ChatTarget[]): {
  readonly target: ChatTarget;
  readonly rest: ChatTarget[];
} {
  return {
    target: history.at(-1) ?? { kind: "orchestrator" },
    rest: history.slice(0, -1),
  };
}

export function resolvePersonalDraftOpen(input: {
  readonly projectID: string;
  readonly userID: string;
  readonly primaryStorageKey: string;
  readonly retained: PersonalTicketDraft;
  readonly proposed?: PersonalTicketDraft | undefined;
  readonly stage?: "inbox" | "ready" | undefined;
}): {
  readonly primaryTabID: string;
  readonly tabID: string;
  readonly storageKey: string;
  readonly draft: PersonalTicketDraft;
  readonly keepPrimaryIntact: boolean;
} {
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
  const draft = input.stage ? { ...base, stage: input.stage } : base;
  return { primaryTabID, tabID, storageKey, draft, keepPrimaryIntact };
}

export const MIN_SPLIT_PANE_PX = 320;
export const SPLIT_DIVIDER_PX = 10;

export type SplitDropSide = "left" | "right";

export interface SplitDropPlan {
  readonly companion: SplitPaneSlot | null;
  readonly desiredLeft: SplitPaneSlot;
  readonly desiredRight: SplitPaneSlot | null;
}

function selectKeepSlot(
  preferred: SplitPaneSlot | null,
  fallback: SplitPaneSlot | null,
  excluded: SplitPaneSlot,
): SplitPaneSlot | null {
  if (preferred && preferred !== excluded) return preferred;
  if (fallback && fallback !== excluded) return fallback;
  return null;
}

/**
 * Deterministically plans a Drop Left / Drop Right placement:
 * - Orchestrator ("chat") always stays static on the left when docked.
 * - Solo window: keeps the current window on the opposite side and places the dropped item on `side`.
 * - 2-pane split: replaces the exact side where the user dropped, keeping the opposite side intact
 *   (or swaps the two panes cleanly when dropping an already-open slot onto the other side).
 */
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

export function shouldSwapForLeftSlot(
  unswappedLayout: SplitLayout,
  desiredLeft: SplitPaneSlot,
): boolean {
  return (
    isSplitSwappable(unswappedLayout) &&
    unswappedLayout.primary !== desiredLeft &&
    unswappedLayout.secondary === desiredLeft
  );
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
    entry?: {
      mode: "plan" | "build";
      kind: string;
      payload?: Record<string, unknown>;
    };
  },
  seenImplementation: boolean,
): TicketNarrativeStage {
  if (item.kind !== "conversation" || item.entry?.mode === "build") return "Implementation";
  return item.entry && seenImplementation ? "Review & revisions" : "Planning";
}

interface ActiveIDEFile {
  readonly workspaceID: string;
  readonly path: string;
}

interface ActiveIDEContext {
  readonly workspaceID: string | undefined;
  readonly kind: "personal" | "ticket";
  readonly ticketID?: string | undefined;
  readonly label: string;
}

const [activeIDEFile, setActiveIDEFile] = createSignal<ActiveIDEFile | undefined>(undefined);
const [activeIDEContext, setActiveIDEContext] = createSignal<ActiveIDEContext | undefined>(
  undefined,
);

export { activeIDEContext, activeIDEFile, setActiveIDEContext, setActiveIDEFile };

export interface WarmupEnvironment {
  // Narrow windows and touch devices keep the editor cold until it is opened.
  constrained(): boolean;
  afterLoad(run: () => void): () => void;
  whenIdle(run: () => void): () => void;
}

// Prepare the existing editor after the page's first idle turn, not after another
// interaction or timer. Constrained viewports still fetch only the small chunks.
export function scheduleWarmup(options: {
  prefetch(): void;
  warm(): void;
  environment: WarmupEnvironment;
}) {
  const { environment } = options;
  let stopped = false;
  let cancelIdle: (() => void) | undefined;
  const cancelLoad = environment.afterLoad(() => {
    if (stopped) return;
    cancelIdle = environment.whenIdle(() => {
      if (stopped) return;
      options.prefetch();
      if (!environment.constrained()) options.warm();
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
    const child = option.children?.find((candidate) => candidate.id === selectedID);
    if (child) return { option, child };
  }
  const exact = options.find((option) => option.id === selectedID);
  if (exact) {
    return {
      option: exact,
      child: exact.children?.length === 1 ? exact.children[0] : undefined,
    };
  }
  if (hasFallbackLabel || options.length === 0) return undefined;
  const first = options[0];
  return first ? { option: first, child: first.children?.[0] } : undefined;
}

export function countRuntimeContextChoices(options: readonly RuntimeContextOption[]): number {
  return options.reduce((total, option) => total + Math.max(1, option.children?.length ?? 0), 0);
}
