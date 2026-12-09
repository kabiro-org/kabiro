import { createSignal } from "solid-js";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";

export type DesktopSpaceKind =
  | "board"
  | "agents"
  | "system"
  | "wiki"
  | "live-app"
  | "my-ide"
  | "chat"
  | "ticket"
  | "settings"
  | "ticket-draft"
  | "epic-proposal"
  | "trash"
  | "inbox";

export type TicketArtifactMode = "none" | "document" | "preview" | "ide" | "split-ide-preview";
export type RuntimeSplitMode = "none" | "ide-preview";
export type SplitPaneSlot = "board" | "document" | "ide" | "preview" | "chat";

export interface SplitLayout {
  readonly split: boolean;
  readonly primary: SplitPaneSlot | null;
  readonly secondary: SplitPaneSlot | null;
  readonly primaryLabel: string;
  readonly secondaryLabel: string;
  readonly defaultRatio: number;
}

function documentPaneLabel(space: DesktopSpaceKind, ticketLabel?: string): string {
  switch (space) {
    case "ticket":
      return ticketLabel ?? t("desktop.ticket");
    case "agents":
      return t("desktop.agents");
    case "system":
      return t("desktop.system");
    case "wiki":
      return t("common.wiki");
    case "settings":
      return t("common.settings");
    case "trash":
      return t("common.trash");
    case "ticket-draft":
      return t("desktop.newTicket");
    case "epic-proposal":
      return t("desktop.epicProposal");
    case "inbox":
      return t("common.inbox");
    default:
      return t("desktop.workspace");
  }
}

function paneLabel(slot: SplitPaneSlot, space: DesktopSpaceKind, ticketLabel?: string): string {
  switch (slot) {
    case "board":
      return t("desktop.home");
    case "chat":
      return space === "ticket" ? t("desktop.ticketChat") : t("desktop.assistant");
    case "ide":
      return space === "ticket" ? t("desktop.branchIde") : t("desktop.ide");
    case "preview":
      return space === "ticket" ? t("desktop.branchPreview") : t("desktop.preview");
    case "document":
      return documentPaneLabel(space, ticketLabel);
  }
}

function isDocumentSpace(space: DesktopSpaceKind): boolean {
  return (
    space === "ticket" ||
    space === "agents" ||
    space === "system" ||
    space === "wiki" ||
    space === "settings" ||
    space === "trash" ||
    space === "ticket-draft" ||
    space === "epic-proposal" ||
    space === "inbox"
  );
}

function validSecondaryPane(
  secondaryPane: SplitPaneSlot | null | undefined,
  primary: SplitPaneSlot,
  space: DesktopSpaceKind,
): SplitPaneSlot | null {
  if (!secondaryPane || secondaryPane === primary) return null;
  if (secondaryPane === "document" && !isDocumentSpace(space)) return null;
  return secondaryPane;
}

function maybeSwap(layout: SplitLayout, swapped?: boolean): SplitLayout {
  if (!swapped || !layout.split || !layout.primary || !layout.secondary) return layout;
  return {
    ...layout,
    primary: layout.secondary,
    secondary: layout.primary,
    primaryLabel: layout.secondaryLabel,
    secondaryLabel: layout.primaryLabel,
    defaultRatio: 100 - layout.defaultRatio,
  };
}

export function resolveDesktopSpace(
  workspaceVisible: boolean,
  activeTab: WorkspaceTab | undefined,
): DesktopSpaceKind {
  if (!workspaceVisible || !activeTab) return "board";
  switch (activeTab.view) {
    case "agents":
      return "agents";
    case "system":
      return "system";
    case "knowledge":
      return "wiki";
    case "ide":
      return "my-ide";
    case "preview":
      return "live-app";
    case "chat":
      return "chat";
    case "ticket":
      return "ticket";
    case "settings":
      return "settings";
    case "ticket-draft":
      return "ticket-draft";
    case "epic-proposal":
      return "epic-proposal";
    case "trash":
      return "trash";
    case "inbox":
      return "inbox";
  }
}

type SplitLayoutInput = {
  space: DesktopSpaceKind;
  runtimeSplit: RuntimeSplitMode;
  ticketArtifactMode: TicketArtifactMode;
  ticketChatOpen: boolean;
  secondaryPane?: SplitPaneSlot | null | undefined;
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

function resolveWithChatPrimary(
  input: SplitLayoutInput,
  primary: SplitPaneSlot,
  companion: SplitPaneSlot | null,
  ratios: { chat: number; split: number; solo: number },
): SplitLayout {
  if (companion === "chat") return createLayout(input, "chat", primary, ratios.chat);
  return createLayout(input, primary, companion, companion ? ratios.split : ratios.solo);
}

function resolveBoardOrChatLayout(input: SplitLayoutInput): SplitLayout {
  if (input.space === "board") {
    const companion = validSecondaryPane(input.secondaryPane, "board", input.space);
    return resolveWithChatPrimary(input, "board", companion, { chat: 32, split: 56, solo: 50 });
  }
  const companion = validSecondaryPane(input.secondaryPane, "chat", input.space);
  return createLayout(input, "chat", companion, companion ? 44 : 50);
}

function resolveRuntimeSpaceLayout(input: SplitLayoutInput): SplitLayout {
  if (input.space === "my-ide") {
    const companion =
      input.runtimeSplit === "ide-preview"
        ? "preview"
        : validSecondaryPane(input.secondaryPane, "ide", input.space);
    return resolveWithChatPrimary(input, "ide", companion, { chat: 34, split: 54, solo: 54 });
  }
  const companion =
    input.runtimeSplit === "ide-preview"
      ? "ide"
      : validSecondaryPane(input.secondaryPane, "preview", input.space);
  if (companion === "chat") return createLayout(input, "chat", "preview", 34);
  if (input.runtimeSplit === "ide-preview") return createLayout(input, "ide", "preview", 54);
  return createLayout(input, "preview", companion, 54);
}

function resolveTicketLayout(input: SplitLayoutInput): SplitLayout {
  if (input.ticketArtifactMode === "none") {
    const companion = validSecondaryPane(input.secondaryPane, "chat", input.space);
    return createLayout(input, "chat", companion, companion ? 44 : 50);
  }
  if (input.ticketArtifactMode === "split-ide-preview") {
    return createLayout(input, "ide", "preview", 52);
  }
  const primary: SplitPaneSlot =
    input.ticketArtifactMode === "preview"
      ? "preview"
      : input.ticketArtifactMode === "ide"
        ? "ide"
        : "document";
  const companion: SplitPaneSlot | null =
    input.ticketChatOpen || input.secondaryPane === "chat"
      ? "chat"
      : validSecondaryPane(input.secondaryPane, primary, input.space);
  return resolveWithChatPrimary(input, primary, companion, { chat: 36, split: 58, solo: 58 });
}

export function resolveSplitLayout(input: SplitLayoutInput): SplitLayout {
  let base: SplitLayout;
  if (input.space === "board" || input.space === "chat") {
    base = resolveBoardOrChatLayout(input);
  } else if (input.space === "my-ide" || input.space === "live-app") {
    base = resolveRuntimeSpaceLayout(input);
  } else if (input.space === "ticket") {
    base = resolveTicketLayout(input);
  } else {
    const companion = validSecondaryPane(input.secondaryPane, "document", input.space);
    base = resolveWithChatPrimary(input, "document", companion, { chat: 34, split: 56, solo: 50 });
  }
  return maybeSwap(base, input.panesSwapped);
}

export const MIN_SPLIT_PANE_PX = 320;
export const SPLIT_DIVIDER_PX = 10;

export type SplitDropSide = "left" | "right";

export interface SplitDropPlan {
  readonly companion: SplitPaneSlot | null;
  readonly desiredLeft: SplitPaneSlot;
  readonly desiredRight: SplitPaneSlot | null;
}

/**
 * Deterministically plans a Drop Left / Drop Right placement:
 * - Solo window: keeps the current window on the opposite side and places the dropped item on `side`.
 * - 2-pane split: replaces the exact side where the user dropped, keeping the opposite side intact
 *   (or swaps the two panes cleanly when dropping an already-open slot onto the other side).
 */
export function planSplitDrop(
  layout: SplitLayout,
  droppedSlot: SplitPaneSlot,
  side: SplitDropSide,
): SplitDropPlan {
  if (!layout.split) {
    const existing = layout.primary;
    if (!existing || existing === droppedSlot) {
      return { companion: null, desiredLeft: droppedSlot, desiredRight: null };
    }
    return side === "left"
      ? { companion: existing, desiredLeft: droppedSlot, desiredRight: existing }
      : { companion: existing, desiredLeft: existing, desiredRight: droppedSlot };
  }
  const left = layout.primary;
  const right = layout.secondary;
  if (side === "left") {
    const keep =
      right && right !== droppedSlot ? right : left && left !== droppedSlot ? left : null;
    return {
      companion: keep,
      desiredLeft: droppedSlot,
      desiredRight: keep,
    };
  }
  const keep = left && left !== droppedSlot ? left : right && right !== droppedSlot ? right : null;
  return {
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
    unswappedLayout.split &&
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
  const maxPercent = 100 - minPercent;
  return Math.max(minPercent, Math.min(maxPercent, Math.round(requestedPercent * 10) / 10));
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
  if (item.kind === "change-agent" || item.kind === "activity-group") return "Implementation";
  const entry = item.entry;
  if (!entry) return "Planning";
  if (entry.mode === "build") return "Implementation";
  if (seenImplementation) return "Review & revisions";
  return "Planning";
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
  const cancels = new Set<() => void>();
  let stopped = false;
  const track = (cancel: () => void) => {
    cancels.add(cancel);
    return cancel;
  };
  track(
    environment.afterLoad(() => {
      if (stopped) return;
      track(
        environment.whenIdle(() => {
          if (stopped) return;
          options.prefetch();
          if (!environment.constrained()) options.warm();
        }),
      );
    }),
  );
  return () => {
    stopped = true;
    for (const cancel of cancels) cancel();
    cancels.clear();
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
