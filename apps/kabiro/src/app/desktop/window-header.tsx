import type { JSX } from "@solidjs/web";
import { createSignal, Show } from "solid-js";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";
import { Toggle, ToggleGroup } from "../ui/tabs";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import {
  type ChatTarget,
  clampSplitRatio,
  MIN_SPLIT_PANE_PX,
  SPLIT_DIVIDER_PX,
  type SplitPaneSlot,
} from "./desktop-space-state";
import { writeDockDragPayload } from "./top-dock";

export interface WindowHeaderProps {
  slot: SplitPaneSlot;
  icon?: IconName | undefined;
  title: string;
  subtitle?: string | undefined;
  /** Optional breadcrumb context switcher rendered after the title with a subtle `/` separator. */
  context?: JSX.Element;
  actions?: JSX.Element;
  hasActions?: boolean | undefined;
  split?: boolean | undefined;
  draggable?: boolean | undefined;
  onSwap?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  onContextMenu?: ((event: MouseEvent) => void) | undefined;
}

/**
 * Universal draggable frosted-glass window titlebar shared across OS windows
 * (Board, Ticket, Wiki, IDE, Preview, Settings, Trash).
 */
export function WindowHeader(props: WindowHeaderProps) {
  const canDrag = () => Boolean(props.split) && props.draggable !== false;
  return (
    <WindowChromeBar
      draggable={canDrag()}
      onDragStart={(event) => writeDockDragPayload(event, { kind: "pane", slot: props.slot })}
      onContextMenu={props.onContextMenu}
      start={
        <>
          <Show when={props.icon}>
            {(icon) => (
              <span
                class="desktop-pane-icon inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
                aria-hidden="true"
              >
                <Icon name={icon()} />
              </span>
            )}
          </Show>
          <div class="desktop-pane-title-group flex min-w-0 items-baseline gap-2">
            <strong
              class="desktop-pane-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-semibold text-ink"
              title={props.title}
            >
              {props.title}
            </strong>
            <Show when={props.subtitle}>
              {(subtitle) => (
                <span
                  class="desktop-pane-subtitle min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs text-ink-muted"
                  title={subtitle()}
                >
                  {subtitle()}
                </span>
              )}
            </Show>
          </div>
          <Show when={props.context}>
            <span class="flex-none text-xs text-ink-faint/60 select-none" aria-hidden="true">
              /
            </span>
            {props.context}
          </Show>
        </>
      }
      actions={props.actions}
      windowControls={
        <WindowControlCluster
          hasActions={props.hasActions ?? Boolean(props.actions)}
          onSwap={props.split && props.onSwap ? props.onSwap : undefined}
          onClose={props.onClose}
          closeLabel={props.closeLabel ?? t("desktop.closeTarget", { title: props.title })}
        />
      }
    />
  );
}

export interface TiledDesktopSplitProps {
  split: boolean;
  narrow: boolean;
  defaultRatio: number;
  primaryLabel: string;
  secondaryLabel: string;
  activeNarrowPane: "primary" | "secondary";
  onNarrowPaneChange: (pane: "primary" | "secondary") => void;
  ratioKey?: string | undefined;
  hidden?: boolean | undefined;
  children: JSX.Element;
}

const NARROW_TAB_CLASS =
  "tiled-split-narrow-tab min-h-9 cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap rounded-sm border-0 bg-transparent px-3 py-1 text-center text-sm font-medium text-ink-muted shadow-none aria-pressed:bg-accent-strong aria-pressed:font-semibold aria-pressed:text-river-deep aria-pressed:shadow-control-active pointer-coarse:min-h-[var(--touch-target)]";

export function TiledDesktopSplit(props: TiledDesktopSplitProps) {
  let container: HTMLDivElement | undefined;
  const [ratios, setRatios] = createSignal<Record<string, number>>({});
  const [dragging, setDragging] = createSignal(false);

  const key = () => props.ratioKey ?? "default";
  const currentRatio = () => ratios()[key()] ?? props.defaultRatio;

  function setRatio(next: number) {
    const width = container?.clientWidth ?? 1200;
    const clamped = clampSplitRatio(next, width, MIN_SPLIT_PANE_PX, SPLIT_DIVIDER_PX);
    setRatios((previous) => ({ ...previous, [key()]: clamped }));
  }

  const RESIZE_DRAG_THRESHOLD_PX = 4;
  let pendingResize: { pointerId: number; downX: number } | undefined;

  createChangeEffect(
    () => [props.split, props.narrow] as const,
    ([split, narrow]) => {
      if (!split || narrow) {
        pendingResize = undefined;
        setDragging(false);
      }
    },
  );

  function updateFromClientX(clientX: number) {
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    const usable = Math.max(1, bounds.width - SPLIT_DIVIDER_PX);
    const offset = clientX - bounds.left - SPLIT_DIVIDER_PX / 2;
    setRatio((offset / usable) * 100);
  }

  function onPointerDown(event: PointerEvent) {
    if (event.button !== 0 || !props.split || props.narrow) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    pendingResize = { pointerId: event.pointerId, downX: event.clientX };
  }

  function onPointerMove(event: PointerEvent) {
    if (!dragging()) {
      if (
        !pendingResize ||
        pendingResize.pointerId !== event.pointerId ||
        Math.abs(event.clientX - pendingResize.downX) < RESIZE_DRAG_THRESHOLD_PX
      ) {
        return;
      }
      setDragging(true);
    }
    updateFromClientX(event.clientX);
  }

  function onPointerUp(event: PointerEvent) {
    if (pendingResize?.pointerId === event.pointerId) pendingResize = undefined;
    if (dragging()) setDragging(false);
    const element = event.currentTarget as HTMLElement;
    if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
  }

  function onKeyDown(event: KeyboardEvent) {
    const step = event.shiftKey ? 10 : 5;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setRatio(currentRatio() - step);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setRatio(currentRatio() + step);
    } else if (event.key === "Home") {
      event.preventDefault();
      setRatio(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setRatio(100);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setRatio(props.defaultRatio);
    }
  }

  const desktopSplit = () => props.split && !props.narrow;

  return (
    <div
      ref={container}
      class="tiled-desktop-split group/split flex size-full min-h-0 min-w-0 flex-col gap-2 [&[hidden]]:hidden data-[dragging=true]:cursor-col-resize data-[dragging=true]:select-none"
      hidden={props.hidden}
      data-split={desktopSplit() ? "true" : "false"}
      data-narrow={props.narrow ? "true" : "false"}
      data-narrow-pane={props.activeNarrowPane}
      data-dragging={dragging() ? "true" : "false"}
      style={{
        "--split-primary": `${currentRatio()}%`,
      }}
    >
      <Show when={props.split && props.narrow}>
        <ToggleGroup
          class="tiled-split-narrow-tabs glass-chrome grid flex-none grid-cols-2 gap-1 rounded-md p-1"
          aria-label={t("desktop.splitPanesAria")}
          deselectable={false}
          value={[props.activeNarrowPane]}
          onValueChange={(values) => {
            const next = values[0] as "primary" | "secondary" | undefined;
            if (next && next !== props.activeNarrowPane) props.onNarrowPaneChange(next);
          }}
        >
          <Toggle value="primary" class={NARROW_TAB_CLASS}>
            {props.primaryLabel}
          </Toggle>
          <Toggle value="secondary" class={NARROW_TAB_CLASS}>
            {props.secondaryLabel}
          </Toggle>
        </ToggleGroup>
      </Show>
      <div class="tiled-split-panes relative grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-0 group-data-[split=true]/split:grid-cols-[minmax(320px,var(--split-primary,55%))_10px_minmax(320px,1fr)] [&>.tiled-split-pane]:relative [&>.tiled-split-pane]:inset-auto [&>.tiled-split-pane]:m-0 [&>.tiled-split-pane]:flex [&>.tiled-split-pane]:size-full [&>.tiled-split-pane]:min-h-0 [&>.tiled-split-pane]:min-w-0 [&>.tiled-split-pane]:flex-col [&>.tiled-split-pane]:text-ink [&>.tiled-split-pane]:animate-[window-in_var(--duration-normal)_var(--ease-enter)] [&>.tiled-split-pane[hidden]]:hidden [&>.tiled-split-pane:not(.is-solo-board)]:overflow-hidden [&>.tiled-split-pane:not(.is-solo-board)]:glass-window [&>.tiled-split-pane.is-solo-board]:overflow-visible [&>.tiled-split-pane.is-solo-board]:rounded-none [&>.tiled-split-pane.is-solo-board]:border-0 [&>.tiled-split-pane.is-solo-board]:bg-transparent [&>.tiled-split-pane.is-solo-board]:shadow-none [&>.tiled-split-pane[data-slot=primary]]:col-start-1 [&>.tiled-split-pane[data-slot=primary]]:row-start-1 [&>.tiled-split-pane[data-slot=secondary]]:col-start-3 [&>.tiled-split-pane[data-slot=secondary]]:row-start-1 group-data-[split=false]/split:[&>.tiled-split-pane[data-slot=secondary]]:col-start-1">
        {props.children}
        <Show when={desktopSplit()}>
          <hr
            class="tiled-split-divider relative col-start-2 row-start-1 m-0 grid h-full w-full cursor-col-resize touch-none place-items-center border-0 bg-transparent p-0 outline-none after:h-11 after:w-1 after:rounded-pill after:bg-[color-mix(in_srgb,var(--color-ink)_16%,transparent)] after:transition-[background-color,height,box-shadow] after:duration-150 after:ease-standard hover:after:h-[72px] hover:after:bg-river-deep focus-visible:after:h-[72px] focus-visible:after:bg-river-deep focus-visible:after:shadow-focus group-data-[dragging=true]/split:after:h-[72px] group-data-[dragging=true]/split:after:bg-river-deep"
            aria-orientation="vertical"
            aria-label={t("desktop.resizePanesAria", {
              primary: props.primaryLabel,
              secondary: props.secondaryLabel,
            })}
            data-tip={dragging() ? undefined : t("desktop.resizeDividerTip")}
            data-tip-anchor="pointer"
            data-tip-speed="quick"
            aria-valuenow={Math.round(currentRatio())}
            aria-valuemin={20}
            aria-valuemax={80}
            tabindex={0}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onDblClick={() => setRatio(props.defaultRatio)}
            onKeyDown={onKeyDown}
          />
        </Show>
      </div>
    </div>
  );
}

export function spaceLabelFor(space: PersonalCodingSpace): string {
  if (space === "system") return t("common.system");
  if (space === "agents") return t("desktop.agents");
  return t("desktop.ide");
}

export function spaceIconFor(space: PersonalCodingSpace): "system" | "agents" | "ide" {
  if (space === "system") return "system";
  if (space === "agents") return "agents";
  return "ide";
}

export type CodingComposerMode = "build" | "plan";

export function toggleCodingMode(mode: CodingComposerMode): CodingComposerMode {
  return mode === "build" ? "plan" : "build";
}

export function isCodingModeShortcut(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">,
): boolean {
  return event.key === "Tab" && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
}

export interface CodingSwitcherSessions {
  readonly sessionsFor: (space: PersonalCodingSpace) => readonly PersonalCodingSessionSummary[];
  readonly activeSpace: () => PersonalCodingSpace | undefined;
  readonly activeSessionId: () => string | null | undefined;
  readonly canCreateSession: () => boolean;
  readonly onSelectSession: (space: PersonalCodingSpace, sessionId: string) => void;
  readonly onNewSession: (space: PersonalCodingSpace) => void;
}

export interface FlatCodingThreadEntry {
  readonly id: string;
  readonly space: PersonalCodingSpace;
  readonly sessionId?: string | undefined;
  readonly title: string;
  readonly spaceLabel: string;
  readonly state: "idle" | "working" | "failed";
  readonly active: boolean;
  readonly updatedAt: string;
}

export interface FlatCodingThreadsInput {
  readonly spaces: readonly {
    readonly space: PersonalCodingSpace;
    readonly label: string;
    readonly keywords: string;
    readonly sessions: readonly PersonalCodingSessionSummary[];
  }[];
  readonly activeSpace: PersonalCodingSpace | undefined;
  readonly activeSessionId: string | null | undefined;
  readonly query: string;
}

export function matchesSwitcherText(
  query: string,
  ...fields: readonly (string | undefined)[]
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => field?.toLowerCase().includes(needle));
}

/**
 * Option A flat thread list for Personal Coding spaces:
 * shows only actually used sessions (plus the currently open space if empty, or query-matched spaces),
 * ordered by active work and recency — no empty studio folders or nested treeview.
 */
export function resolveFlatCodingThreads(input: FlatCodingThreadsInput): FlatCodingThreadEntry[] {
  const needle = input.query.trim().toLowerCase();
  const entries: FlatCodingThreadEntry[] = [];

  for (const spaceEntry of input.spaces) {
    const isSpaceActive = input.activeSpace === spaceEntry.space;
    if (spaceEntry.sessions.length > 0) {
      for (let i = 0; i < spaceEntry.sessions.length; i++) {
        const session = spaceEntry.sessions[i];
        if (!session) continue;
        if (!matchesSwitcherText(needle, session.title, spaceEntry.label, spaceEntry.keywords)) {
          continue;
        }
        const active =
          isSpaceActive && (input.activeSessionId ? session.id === input.activeSessionId : i === 0);
        entries.push({
          id: `${spaceEntry.space}:${session.id}`,
          space: spaceEntry.space,
          sessionId: session.id,
          title: session.title,
          spaceLabel: spaceEntry.label,
          state: session.state,
          active,
          updatedAt: session.updatedAt,
        });
      }
      continue;
    }

    const includeEmpty =
      isSpaceActive ||
      (needle.length > 0 && matchesSwitcherText(needle, spaceEntry.label, spaceEntry.keywords));
    if (!includeEmpty) continue;
    entries.push({
      id: `${spaceEntry.space}:default`,
      space: spaceEntry.space,
      title: spaceEntry.label,
      spaceLabel: spaceEntry.label,
      state: "idle",
      active: isSpaceActive,
      updatedAt: "",
    });
  }

  entries.sort((a, b) => {
    const aWorking = a.state === "working" ? 0 : 1;
    const bWorking = b.state === "working" ? 0 : 1;
    if (aWorking !== bWorking) return aWorking - bWorking;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return entries;
}

export interface ChatHeaderIdentityInput {
  readonly target: ChatTarget;
  readonly companionVisible: boolean;
  readonly sessionTitle?: string | null | undefined;
  readonly branch?: string | null | undefined;
  readonly ticketRef?: string | undefined;
  readonly ticketTitle?: string | undefined;
  readonly ticketImplementationSelected?: boolean | undefined;
}

export interface ChatHeaderIdentity {
  readonly icon: IconName;
  readonly ref?: string | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly subtitleMono?: boolean | undefined;
}

/**
 * Resolves a context-aware Chat header identity so the Chat pane never mirrors
 * the icon & title of an already-visible companion workspace (e.g. IDE + IDE Chat,
 * Agents Studio + Agents Chat, System Studio + System Chat, or Ticket + Ticket Chat).
 */
export function resolveChatHeaderIdentity(input: ChatHeaderIdentityInput): ChatHeaderIdentity {
  if (input.target.kind === "orchestrator") {
    return {
      icon: "agent",
      title: t("desktop.orchestrator"),
    };
  }

  if (input.target.kind === "coding") {
    const spaceLabel = spaceLabelFor(input.target.space);
    const rawSessionTitle = input.sessionTitle?.trim();
    const meaningfulTitle =
      rawSessionTitle && rawSessionTitle.toLowerCase() !== spaceLabel.toLowerCase()
        ? rawSessionTitle
        : undefined;
    const branch = input.branch?.trim() || undefined;

    if (meaningfulTitle) {
      if (input.companionVisible) {
        return {
          icon: "agent",
          title: meaningfulTitle,
          subtitle: branch,
          subtitleMono: Boolean(branch),
        };
      }
      return {
        icon: "agent",
        title: meaningfulTitle,
        subtitle: branch ? `${spaceLabel} · ${branch}` : spaceLabel,
      };
    }

    if (input.companionVisible) {
      return {
        icon: "agent",
        title: t("desktop.workspaceNewSession"),
        subtitle: branch,
        subtitleMono: Boolean(branch),
      };
    }

    return {
      icon: "agent",
      title: t("desktop.spaceChatTitle", { space: spaceLabel }),
      subtitle: branch ?? t("desktop.liveWorkspace"),
      subtitleMono: Boolean(branch),
    };
  }

  const roleTitle = input.ticketImplementationSelected
    ? t("desktop.codingAgent")
    : t("desktop.ticketChat");
  if (input.companionVisible) {
    return {
      icon: "agent",
      title: roleTitle,
    };
  }
  const ticketTitle = input.ticketTitle?.trim() || undefined;
  return {
    icon: "agent",
    ref: input.ticketRef,
    title: ticketTitle ?? roleTitle,
    subtitle: ticketTitle && input.ticketImplementationSelected ? roleTitle : undefined,
  };
}

export const THREAD_ROW_CLASS =
  "chat-thread-row flex-auto flex items-center gap-2 min-w-0 py-1.5 px-2 rounded-menu-item text-ink text-left cursor-pointer hover:bg-accent data-[active=true]:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] data-[active=true]:text-river-deep";

export const THREAD_META_CLASS =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto text-left [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-ink [&>strong>span:last-child]:truncate [&>small]:truncate [&>small]:text-xs [&>small]:text-ink-faint [&>small]:font-normal [&>small]:normal-case [&>small]:tracking-normal";

export function SpaceRowButton(props: {
  icon: IconName;
  iconClass: string;
  rowClass?: string;
  active: boolean;
  showCheck?: boolean | undefined;
  title: string;
  subtitle?: string | undefined;
  trailing?: JSX.Element;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      class={props.rowClass ? `${THREAD_ROW_CLASS} ${props.rowClass}` : THREAD_ROW_CLASS}
      data-active={props.active ? "true" : "false"}
      onClick={props.onClick}
    >
      <span
        class={`chat-thread-icon inline-grid size-4 place-items-center flex-none ${props.iconClass} [&_svg]:size-[14px]`}
        aria-hidden="true"
      >
        <Icon name={props.icon} />
      </span>
      <span class={THREAD_META_CLASS}>
        <strong>{props.title}</strong>
        <Show when={props.subtitle}>{(sub) => <small>{sub()}</small>}</Show>
      </span>
      <Show when={props.trailing}>{props.trailing}</Show>
      <Show when={props.showCheck ?? props.active}>
        <span
          class="chat-thread-check ms-auto inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
          aria-hidden="true"
        >
          <Icon name="check" />
        </span>
      </Show>
    </Button>
  );
}
