import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";
import { Toggle, ToggleGroup } from "../ui/tabs";
import {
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
  leading?: JSX.Element;
  actions?: JSX.Element;
  split?: boolean | undefined;
  draggable?: boolean | undefined;
  onSwap?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  onContextMenu?: ((event: MouseEvent) => void) | undefined;
}

/**
 * Universal draggable frosted-glass window titlebar shared across every OS window
 * (Board, Ticket, Wiki, IDE, Preview, Settings, Trash).
 */
export function WindowHeader(props: WindowHeaderProps) {
  const canDrag = () => Boolean(props.split) && props.draggable !== false;
  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: Window titlebar acts as a drag handle and context menu target; Swap and Close buttons provide keyboard parity. */
    <header
      class="desktop-pane-header flex h-[42px] min-h-[42px] flex-none items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] px-3 data-[draggable-header=true]:cursor-grab data-[draggable-header=true]:active:cursor-grabbing pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:py-0.5"
      data-draggable-header={canDrag() ? "true" : "false"}
      draggable={canDrag() ? "true" : "false"}
      onDragStart={(event) => {
        if (!canDrag()) return;
        if (
          event.target instanceof HTMLElement &&
          event.target.closest("button, a, select, input, textarea")
        ) {
          event.preventDefault();
          return;
        }
        writeDockDragPayload(event, { kind: "pane", slot: props.slot });
      }}
      onContextMenu={(event) => props.onContextMenu?.(event)}
    >
      <div class="desktop-pane-header-start flex min-w-0 items-center gap-1.5">
        <Show when={props.icon}>
          {(icon) => (
            <span
              class="desktop-pane-icon order-0 inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
              aria-hidden="true"
            >
              <Icon name={icon()} />
            </span>
          )}
        </Show>
        <Show when={props.leading}>{props.leading}</Show>
        <div class="desktop-pane-title-group order-1 flex min-w-0 items-baseline gap-2">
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
      </div>

      <div class="desktop-pane-header-actions flex flex-none items-center gap-1.5">
        {props.actions}
        <Show when={props.split && props.onSwap}>
          {(onSwap) => (
            <Button
              variant="icon"
              size="sm"
              class="window-swap-button rounded-pill"
              aria-label={t("desktop.swapLeftRight")}
              data-tip={t("desktop.swapLeftRight")}
              data-tip-speed="quick"
              onClick={() => onSwap()()}
            >
              <span aria-hidden="true" class="text-[13px] leading-none font-medium">
                ⇄
              </span>
            </Button>
          )}
        </Show>
        <Show when={Boolean(props.onClose)}>
          <Button
            variant="icon"
            size="sm"
            class="window-close-button rounded-pill"
            aria-label={props.closeLabel ?? t("desktop.closeTarget", { title: props.title })}
            data-tip={props.closeLabel ?? t("common.close")}
            data-tip-speed="quick"
            onClick={() => props.onClose?.()}
          >
            <Icon name="close" />
          </Button>
        </Show>
      </div>
    </header>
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
  if (space === "system") return t("desktop.system");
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

interface CodingSpaceTreeRowInput {
  readonly label: string;
  readonly subtitle: string;
  readonly keywords: string;
  readonly active: boolean;
  readonly sessions: readonly PersonalCodingSessionSummary[];
  readonly manualExpanded: boolean | undefined;
  readonly query: string;
}

interface CodingSpaceTreeRowView {
  readonly visible: boolean;
  readonly isTree: boolean;
  readonly expanded: boolean;
  readonly visibleSessions: readonly PersonalCodingSessionSummary[];
  readonly totalSessionCount: number;
}

export function matchesSwitcherText(
  query: string,
  ...fields: readonly (string | undefined)[]
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => field?.toLowerCase().includes(needle));
}

export function resolveCodingSpaceTreeRow(input: CodingSpaceTreeRowInput): CodingSpaceTreeRowView {
  const needle = input.query.trim().toLowerCase();
  const parentMatches = matchesSwitcherText(needle, input.label, input.subtitle, input.keywords);
  const matchingSessions = needle
    ? input.sessions.filter((session) => session.title.toLowerCase().includes(needle))
    : input.sessions;
  const isTree = input.sessions.length >= 2;
  if (!needle) {
    return {
      visible: true,
      isTree,
      expanded: isTree ? (input.manualExpanded ?? input.active) : false,
      visibleSessions: isTree ? input.sessions : [],
      totalSessionCount: input.sessions.length,
    };
  }
  const visible = parentMatches || matchingSessions.length > 0;
  if (!isTree) {
    return {
      visible,
      isTree: false,
      expanded: false,
      visibleSessions: [],
      totalSessionCount: input.sessions.length,
    };
  }
  const hasSessionMatches = matchingSessions.length > 0;
  return {
    visible,
    isTree: true,
    expanded: hasSessionMatches ? true : (input.manualExpanded ?? input.active),
    visibleSessions: hasSessionMatches ? matchingSessions : input.sessions,
    totalSessionCount: input.sessions.length,
  };
}

export const THREAD_ROW_CLASS =
  "chat-thread-row flex-auto flex items-center gap-2 min-w-0 py-1.5 px-2 rounded-popover-item text-ink text-left cursor-pointer data-[active=true]:bg-river-soft data-[active=true]:border-line-accent";

export const THREAD_META_CLASS =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto text-left [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-ink [&>strong>span:last-child]:truncate [&>small]:truncate [&>small]:text-xs [&>small]:text-ink-faint [&>small]:font-normal [&>small]:normal-case [&>small]:tracking-normal";

export function SpaceRowButton(props: {
  icon: IconName;
  iconClass: string;
  rowClass?: string;
  active: boolean;
  showCheck?: boolean | undefined;
  title: string;
  subtitle: string;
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
        class={`chat-thread-icon inline-grid place-items-center flex-none ${props.iconClass} [&_svg]:size-[14px]`}
        aria-hidden="true"
      >
        <Icon name={props.icon} />
      </span>
      <span class={THREAD_META_CLASS}>
        <strong>{props.title}</strong>
        <small>{props.subtitle}</small>
      </span>
      <Show when={props.showCheck ?? props.active}>
        <span
          class="chat-thread-check ms-auto text-river-deep [&_svg]:size-[14px]"
          aria-hidden="true"
        >
          <Icon name="check" />
        </span>
      </Show>
    </Button>
  );
}

function sessionDotClass(state: PersonalCodingSessionSummary["state"], active: boolean): string {
  if (state === "working") return "animate-pulse bg-river-deep";
  if (state === "failed") return "bg-danger";
  return active ? "bg-river-deep" : "bg-ink-faint";
}

export function CodingSpaceTreeItem(props: {
  space: PersonalCodingSpace;
  icon: IconName;
  title: string;
  subtitle: string;
  active: boolean;
  tree: CodingSpaceTreeRowView;
  activeSessionId: string | null | undefined;
  canCreateSession: boolean;
  onSelectSpace: () => void;
  onToggleExpand: () => void;
  onNewSession: () => void;
  onSelectSession: (sessionId: string) => void;
}) {
  return (
    <div class="chat-thread-tree-node flex flex-col gap-0.5">
      <div class="chat-thread-item-wrap group/tree-row flex items-center gap-0.5">
        <SpaceRowButton
          icon={props.icon}
          iconClass={props.active ? "text-river-deep" : "text-ink-muted"}
          active={props.active && !props.tree.isTree}
          showCheck={props.active && !props.tree.isTree}
          title={props.title}
          subtitle={props.subtitle}
          onClick={props.onSelectSpace}
        />
        <Show when={props.tree.isTree}>
          <Button
            variant="ghost"
            size="xs"
            class="chat-tree-toggle h-6 min-h-6 flex-none gap-0.5 px-1.5 font-mono text-[10.5px] text-ink-muted"
            aria-expanded={props.tree.expanded ? "true" : "false"}
            aria-label={t("desktop.toggleSpaceSessionsAria", {
              space: props.title,
              count: props.tree.totalSessionCount,
            })}
            data-tip={t("desktop.workspaceSessions")}
            data-tip-speed="quick"
            onClick={(event) => {
              event.stopPropagation();
              props.onToggleExpand();
            }}
          >
            <span
              class={`inline-grid place-items-center transition-transform duration-[var(--duration-fast)] [&_svg]:size-3 ${
                props.tree.expanded ? "rotate-0" : "-rotate-90"
              }`}
              aria-hidden="true"
            >
              <Icon name="chevron" />
            </span>
            <Show when={!props.tree.expanded}>
              <span>{props.tree.totalSessionCount}</span>
            </Show>
          </Button>
        </Show>
        <Show when={props.canCreateSession}>
          <Button
            variant="icon"
            size="xs"
            class={`chat-tree-new-session flex-none text-ink-faint hover:text-ink ${
              props.tree.isTree
                ? "opacity-80 group-hover/tree-row:opacity-100 focus-visible:opacity-100"
                : "opacity-0 group-hover/tree-row:opacity-100 group-focus-within/tree-row:opacity-100 focus-visible:opacity-100"
            }`}
            aria-label={`${props.title}: ${t("desktop.workspaceNewSession")}`}
            data-tip={t("desktop.workspaceNewSession")}
            data-tip-speed="quick"
            onClick={(event) => {
              event.stopPropagation();
              props.onNewSession();
            }}
          >
            <Icon name="plus" />
          </Button>
        </Show>
      </div>

      <Show
        when={props.tree.isTree && props.tree.expanded && props.tree.visibleSessions.length > 0}
      >
        <fieldset
          aria-label={`${props.title} ${t("desktop.workspaceSessions")}`}
          class="chat-thread-children m-0 ms-3 flex min-w-0 flex-col gap-0.5 border-0 border-s border-line-subtle p-0 ps-2"
        >
          <For each={props.tree.visibleSessions.slice(0, 10)} keyed={(session) => session.id}>
            {(session) => {
              const isActiveSession = () => props.active && props.activeSessionId === session().id;
              return (
                <Button
                  variant="ghost"
                  size="xs"
                  class="chat-thread-row chat-thread-session-row w-full gap-2 rounded-popover-item px-2 py-1 text-left font-normal text-ink data-[active=true]:border-line-accent data-[active=true]:bg-river-soft data-[active=true]:font-medium"
                  data-active={isActiveSession() ? "true" : "false"}
                  onClick={() => props.onSelectSession(session().id)}
                >
                  <span
                    class={`chat-thread-dot size-1.5 flex-none rounded-full ${sessionDotClass(session().state, isActiveSession())}`}
                    aria-hidden="true"
                  />
                  <span class="min-w-0 flex-1 truncate text-xs text-ink">{session().title}</span>
                  <Show when={session().state !== "idle"}>
                    <span
                      class={`flex-none font-mono text-[10px] ${
                        session().state === "failed" ? "text-danger" : "text-river-deep"
                      }`}
                    >
                      {session().state === "working"
                        ? t("desktop.sessionStateWorking")
                        : t("desktop.sessionStateFailed")}
                    </span>
                  </Show>
                  <Show when={isActiveSession()}>
                    <span
                      class="chat-thread-check flex-none text-river-deep [&_svg]:size-3"
                      aria-hidden="true"
                    >
                      <Icon name="check" />
                    </span>
                  </Show>
                </Button>
              );
            }}
          </For>
        </fieldset>
      </Show>
    </div>
  );
}
