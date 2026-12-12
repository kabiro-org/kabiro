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

export function desktopSpaceLabel(
  space: DesktopSpaceKind,
  options?: {
    ticketRef?: string | undefined;
    draftTitle?: string | undefined;
    projectName?: string | undefined;
    includeProject?: boolean | undefined;
  },
): string {
  const project = options?.includeProject ? options.projectName : undefined;
  switch (space) {
    case "board":
      return project ? t("desktop.homeProjectTitle", { project }) : t("desktop.home");
    case "agents":
      return project ? t("desktop.agentsProjectTitle", { project }) : t("desktop.agents");
    case "system":
      return project ? t("desktop.systemProjectTitle", { project }) : t("desktop.system");
    case "wiki":
      return project ? t("desktop.wikiProjectTitle", { project }) : t("common.wiki");
    case "my-ide":
      return t("desktop.ide");
    case "live-app":
      return t("desktop.preview");
    case "ticket":
      return options?.ticketRef || t("desktop.ticket");
    case "ticket-draft":
      return options?.draftTitle?.trim() || t("desktop.newTicket");
    case "epic-proposal":
      return t("desktop.epicProposal");
    case "settings":
      return t("common.settings");
    case "trash":
      return t("common.trash");
    case "inbox":
      return t("common.inbox");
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
      return desktopSpaceLabel(space, { ticketRef: ticketLabel });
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
  secondaryPane: StageSecondaryPane | null | undefined,
  primary: StageSecondaryPane,
  space: DesktopSpaceKind,
): StageSecondaryPane | null {
  if (!secondaryPane || secondaryPane === primary) return null;
  if (secondaryPane === "document" && !isDocumentSpace(space)) return null;
  return secondaryPane;
}

export function isSplitSwappable(layout: SplitLayout): boolean {
  return layout.split && layout.primary !== "chat" && layout.secondary !== "chat";
}

function maybeSwap(layout: SplitLayout, swapped?: boolean): SplitLayout {
  if (!swapped || !isSplitSwappable(layout) || !layout.primary || !layout.secondary) return layout;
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
      return "board";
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
  if (input.space === "my-ide") {
    return { primary: "ide", chatRatio: 34, splitRatio: 54, soloRatio: 54 };
  }
  if (input.space === "live-app") {
    return { primary: "preview", chatRatio: 34, splitRatio: 54, soloRatio: 54 };
  }
  if (input.space === "ticket") {
    const primary: StageSecondaryPane =
      input.ticketArtifactMode === "preview"
        ? "preview"
        : input.ticketArtifactMode === "ide"
          ? "ide"
          : "document";
    return { primary, chatRatio: 36, splitRatio: 58, soloRatio: 58 };
  }
  return { primary: "document", chatRatio: 34, splitRatio: 56, soloRatio: 50 };
}

export function resolveSplitLayout(input: SplitLayoutInput): SplitLayout {
  if (input.chatDock === "expanded") {
    return createLayout(input, "chat", null, 50);
  }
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
    const companion = validSecondaryPane(input.secondaryPane, stage.primary, input.space);
    base = createLayout(
      input,
      stage.primary,
      companion,
      companion ? stage.splitRatio : stage.soloRatio,
    );
  }
  return maybeSwap(base, input.panesSwapped);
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
  if (history.length === 0) {
    return { target: { kind: "orchestrator" }, rest: [] };
  }
  const target = history[history.length - 1] ?? { kind: "orchestrator" };
  return { target, rest: history.slice(0, -1) };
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

function firstNonChatSlot(layout: SplitLayout): SplitPaneSlot | null {
  if (layout.primary && layout.primary !== "chat") return layout.primary;
  if (layout.secondary && layout.secondary !== "chat") return layout.secondary;
  return null;
}

function planSoloSplitDrop(
  existing: SplitPaneSlot | null,
  droppedSlot: SplitPaneSlot,
  side: SplitDropSide,
): SplitDropPlan {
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

function selectKeepSlot(
  preferred: SplitPaneSlot | null,
  fallback: SplitPaneSlot | null,
  droppedSlot: SplitPaneSlot,
): SplitPaneSlot | null {
  if (preferred && preferred !== droppedSlot) return preferred;
  if (fallback && fallback !== droppedSlot) return fallback;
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
    const keep = firstNonChatSlot(layout);
    return { companion: keep, desiredLeft: "chat", desiredRight: keep };
  }
  if (!layout.split) {
    return planSoloSplitDrop(layout.primary, droppedSlot, side);
  }
  const left = layout.primary;
  const right = layout.secondary;
  if (left === "chat" && droppedSlot === right) {
    return { companion: "chat", desiredLeft: "chat", desiredRight: right };
  }
  if (side === "left") {
    const keep = selectKeepSlot(right, left, droppedSlot);
    return { companion: keep, desiredLeft: droppedSlot, desiredRight: keep };
  }
  const keep = selectKeepSlot(left, right, droppedSlot);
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
