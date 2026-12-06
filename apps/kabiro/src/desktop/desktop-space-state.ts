import { t } from "../i18n/client";
import type { WorkspaceTab } from "../workspace-tabs";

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
      if (space === "ticket") return ticketLabel ?? t("desktop.ticket");
      if (space === "agents") return t("desktop.agents");
      if (space === "system") return t("desktop.system");
      if (space === "wiki") return t("common.wiki");
      if (space === "settings") return t("common.settings");
      if (space === "trash") return t("common.trash");
      if (space === "ticket-draft") return t("desktop.newTicket");
      if (space === "epic-proposal") return t("desktop.epicProposal");
      if (space === "inbox") return t("common.inbox");
      return t("desktop.workspace");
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

export function resolveSplitLayout(input: {
  space: DesktopSpaceKind;
  runtimeSplit: RuntimeSplitMode;
  ticketArtifactMode: TicketArtifactMode;
  ticketChatOpen: boolean;
  secondaryPane?: SplitPaneSlot | null | undefined;
  panesSwapped?: boolean | undefined;
  ticketLabel?: string;
}): SplitLayout {
  let base: SplitLayout;
  if (input.space === "board") {
    const companion = validSecondaryPane(input.secondaryPane, "board", input.space);
    if (companion === "chat") {
      base = {
        split: true,
        primary: "chat",
        secondary: "board",
        primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
        secondaryLabel: paneLabel("board", input.space, input.ticketLabel),
        defaultRatio: 32,
      };
    } else if (companion) {
      base = {
        split: true,
        primary: "board",
        secondary: companion,
        primaryLabel: paneLabel("board", input.space, input.ticketLabel),
        secondaryLabel: paneLabel(companion, input.space, input.ticketLabel),
        defaultRatio: 56,
      };
    } else {
      base = {
        split: false,
        primary: "board",
        secondary: null,
        primaryLabel: paneLabel("board", input.space, input.ticketLabel),
        secondaryLabel: "",
        defaultRatio: 50,
      };
    }
    return maybeSwap(base, input.panesSwapped);
  }
  if (input.space === "chat") {
    const companion = validSecondaryPane(input.secondaryPane, "chat", input.space);
    if (companion) {
      base = {
        split: true,
        primary: "chat",
        secondary: companion,
        primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
        secondaryLabel: paneLabel(companion, input.space, input.ticketLabel),
        defaultRatio: 44,
      };
    } else {
      base = {
        split: false,
        primary: "chat",
        secondary: null,
        primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
        secondaryLabel: "",
        defaultRatio: 50,
      };
    }
    return maybeSwap(base, input.panesSwapped);
  }
  if (input.space === "my-ide") {
    const companion =
      input.runtimeSplit === "ide-preview"
        ? "preview"
        : validSecondaryPane(input.secondaryPane, "ide", input.space);
    if (companion === "chat") {
      base = {
        split: true,
        primary: "chat",
        secondary: "ide",
        primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
        secondaryLabel: paneLabel("ide", input.space, input.ticketLabel),
        defaultRatio: 34,
      };
      return maybeSwap(base, input.panesSwapped);
    }
    base = companion
      ? {
          split: true,
          primary: "ide",
          secondary: companion,
          primaryLabel: paneLabel("ide", input.space, input.ticketLabel),
          secondaryLabel: paneLabel(companion, input.space, input.ticketLabel),
          defaultRatio: 54,
        }
      : {
          split: false,
          primary: "ide",
          secondary: null,
          primaryLabel: paneLabel("ide", input.space, input.ticketLabel),
          secondaryLabel: "",
          defaultRatio: 54,
        };
    return maybeSwap(base, input.panesSwapped);
  }
  if (input.space === "live-app") {
    const companion =
      input.runtimeSplit === "ide-preview"
        ? "ide"
        : validSecondaryPane(input.secondaryPane, "preview", input.space);
    if (companion === "chat") {
      base = {
        split: true,
        primary: "chat",
        secondary: "preview",
        primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
        secondaryLabel: paneLabel("preview", input.space, input.ticketLabel),
        defaultRatio: 34,
      };
      return maybeSwap(base, input.panesSwapped);
    }
    base =
      input.runtimeSplit === "ide-preview"
        ? {
            split: true,
            primary: "ide",
            secondary: "preview",
            primaryLabel: paneLabel("ide", input.space, input.ticketLabel),
            secondaryLabel: paneLabel("preview", input.space, input.ticketLabel),
            defaultRatio: 54,
          }
        : companion
          ? {
              split: true,
              primary: "preview",
              secondary: companion,
              primaryLabel: paneLabel("preview", input.space, input.ticketLabel),
              secondaryLabel: paneLabel(companion, input.space, input.ticketLabel),
              defaultRatio: 54,
            }
          : {
              split: false,
              primary: "preview",
              secondary: null,
              primaryLabel: paneLabel("preview", input.space, input.ticketLabel),
              secondaryLabel: "",
              defaultRatio: 54,
            };
    return maybeSwap(base, input.panesSwapped);
  }
  if (input.space === "ticket") {
    if (input.ticketArtifactMode === "none") {
      const companion = validSecondaryPane(input.secondaryPane, "chat", input.space);
      base = companion
        ? {
            split: true,
            primary: "chat",
            secondary: companion,
            primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
            secondaryLabel: paneLabel(companion, input.space, input.ticketLabel),
            defaultRatio: 44,
          }
        : {
            split: false,
            primary: "chat",
            secondary: null,
            primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
            secondaryLabel: "",
            defaultRatio: 50,
          };
      return maybeSwap(base, input.panesSwapped);
    }
    if (input.ticketArtifactMode === "split-ide-preview") {
      base = {
        split: true,
        primary: "ide",
        secondary: "preview",
        primaryLabel: paneLabel("ide", input.space, input.ticketLabel),
        secondaryLabel: paneLabel("preview", input.space, input.ticketLabel),
        defaultRatio: 52,
      };
      return maybeSwap(base, input.panesSwapped);
    }
    const primary: SplitPaneSlot =
      input.ticketArtifactMode === "preview"
        ? "preview"
        : input.ticketArtifactMode === "ide"
          ? "ide"
          : "document";
    const primaryLabel = paneLabel(primary, input.space, input.ticketLabel);
    const companion: SplitPaneSlot | null =
      input.ticketChatOpen || input.secondaryPane === "chat"
        ? "chat"
        : validSecondaryPane(input.secondaryPane, primary, input.space);
    if (companion === "chat") {
      base = {
        split: true,
        primary: "chat",
        secondary: primary,
        primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
        secondaryLabel: primaryLabel,
        defaultRatio: 36,
      };
      return maybeSwap(base, input.panesSwapped);
    }
    base = companion
      ? {
          split: true,
          primary,
          secondary: companion,
          primaryLabel,
          secondaryLabel: paneLabel(companion, input.space, input.ticketLabel),
          defaultRatio: 58,
        }
      : {
          split: false,
          primary,
          secondary: null,
          primaryLabel,
          secondaryLabel: "",
          defaultRatio: 58,
        };
    return maybeSwap(base, input.panesSwapped);
  }
  const companion = validSecondaryPane(input.secondaryPane, "document", input.space);
  if (companion === "chat") {
    base = {
      split: true,
      primary: "chat",
      secondary: "document",
      primaryLabel: paneLabel("chat", input.space, input.ticketLabel),
      secondaryLabel: paneLabel("document", input.space, input.ticketLabel),
      defaultRatio: 34,
    };
    return maybeSwap(base, input.panesSwapped);
  }
  base = companion
    ? {
        split: true,
        primary: "document",
        secondary: companion,
        primaryLabel: paneLabel("document", input.space, input.ticketLabel),
        secondaryLabel: paneLabel(companion, input.space, input.ticketLabel),
        defaultRatio: 56,
      }
    : {
        split: false,
        primary: "document",
        secondary: null,
        primaryLabel: paneLabel("document", input.space, input.ticketLabel),
        secondaryLabel: "",
        defaultRatio: 50,
      };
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
