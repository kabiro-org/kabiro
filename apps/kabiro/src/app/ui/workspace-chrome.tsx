import type { JSX } from "@solidjs/web";
import { createContext, onSettled, Show, useContext } from "solid-js";
import { t } from "../i18n/client";
import { Button } from "./button";
import { Icon } from "./icon";

type Opt<T> = T | undefined;
export interface StudioWindowChrome {
  readonly onClose?: Opt<() => void>;
  readonly closeLabel?: Opt<string>;
}
export interface StageWindowDragHandler {
  readonly enabled: () => boolean;
  readonly startDrag: (e: DragEvent) => void;
  readonly onDoubleClick?: Opt<() => void>;
}
export const StageWindowDragContext = createContext<StageWindowDragHandler | null>(null);

const HEADER_INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="tab"], [role="combobox"], [role="menuitem"], [contenteditable="true"]';
const isInteractiveHeaderTarget = (target: EventTarget | null): boolean =>
  target instanceof Element && Boolean(target.closest(HEADER_INTERACTIVE_SELECTOR));

export const WINDOW_HEADER_TAB_CLASS =
  "relative -mb-px inline-flex h-[var(--pane-header-height)] flex-none cursor-pointer items-center gap-1.5 rounded-none border-0 bg-transparent px-0 text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-[current=page]:text-ink [&_svg]:size-3.5";
export const WINDOW_HEADER_TAB_INDICATOR_CLASS =
  "pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink";

export const WindowControlCluster = (p: {
  hasActions?: Opt<boolean>;
  extra?: Opt<JSX.Element>;
  onClose?: Opt<() => void>;
  closeLabel?: Opt<string>;
}) => (
  <Show when={p.extra || p.onClose}>
    {p.hasActions && <span class="mx-0.5 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />}
    <div class="window-control-cluster flex flex-none items-center gap-1">
      {p.extra}
      {p.onClose && (
        <Button
          variant="icon"
          size="sm"
          class="window-close-button rounded-pill pointer-coarse:size-9 pointer-coarse:min-h-[36px] pointer-coarse:min-w-[36px]"
          aria-label={p.closeLabel ?? t("desktop.closeWindow")}
          data-tip={p.closeLabel ?? t("common.close")}
          data-tip-speed="quick"
          onClick={() => p.onClose?.()}
        >
          <Icon name="close" />
        </Button>
      )}
    </div>
  </Show>
);

export function WindowChromeBar(p: {
  class?: Opt<string>;
  start: JSX.Element;
  center?: Opt<JSX.Element>;
  actions?: Opt<JSX.Element>;
  windowControls?: Opt<JSX.Element>;
}) {
  const stageDrag = useContext(StageWindowDragContext);
  const draggable = () => Boolean(stageDrag?.enabled());
  let headerEl: HTMLElement | undefined;

  onSettled(() => {
    const el = headerEl;
    if (!el || !stageDrag) return;
    const ac = new AbortController();
    const { signal } = ac;
    let pointerOnControl = false;
    el.addEventListener(
      "pointerdown",
      (e) => {
        pointerOnControl = isInteractiveHeaderTarget(e.target);
      },
      { signal },
    );
    const clearPointer = () => {
      pointerOnControl = false;
    };
    el.addEventListener("pointerup", clearPointer, { signal });
    el.addEventListener("pointercancel", clearPointer, { signal });
    el.addEventListener(
      "dragstart",
      (e) => {
        if (!stageDrag.enabled() || pointerOnControl || isInteractiveHeaderTarget(e.target)) {
          pointerOnControl = false;
          e.preventDefault();
          return;
        }
        stageDrag.startDrag(e);
      },
      { signal },
    );
    el.addEventListener("dragend", clearPointer, { signal });
    el.addEventListener(
      "dblclick",
      (e) => {
        if (!stageDrag.enabled() || isInteractiveHeaderTarget(e.target)) return;
        stageDrag.onDoubleClick?.();
      },
      { signal },
    );
    return () => ac.abort();
  });

  return (
    <header
      ref={headerEl}
      draggable={draggable() ? "true" : undefined}
      data-window-draggable={draggable() ? "true" : undefined}
      class={[
        "desktop-pane-header @container/chrome flex h-[var(--pane-header-height)] min-h-[var(--pane-header-height)] flex-none items-center border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_52%,transparent)] px-3 pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:py-0.5",
        draggable() ? "cursor-grab select-none active:cursor-grabbing" : undefined,
        p.class,
      ]}
    >
      <div
        class={[
          "min-w-0 flex-1 items-center gap-2",
          p.center
            ? "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @max-[860px]/chrome:grid-cols-[minmax(0,1fr)_auto_auto]"
            : "flex justify-between",
        ]}
      >
        <div class="desktop-pane-header-start flex min-w-0 items-center gap-1.5">{p.start}</div>
        {p.center && (
          <div class="desktop-pane-header-center flex min-w-0 items-center justify-center">
            {p.center}
          </div>
        )}
        <div class="desktop-pane-header-actions flex min-w-0 flex-none items-center justify-end gap-1.5">
          {p.actions}
          {p.windowControls}
        </div>
      </div>
    </header>
  );
}

export const StudioChrome = (p: {
  windowChrome?: Opt<StudioWindowChrome>;
  start: JSX.Element;
  center?: Opt<JSX.Element>;
  actions?: Opt<JSX.Element>;
  hasActions?: Opt<boolean>;
}) => (
  <WindowChromeBar
    start={p.start}
    center={p.center}
    actions={p.actions}
    windowControls={
      p.windowChrome && (
        <WindowControlCluster
          hasActions={p.hasActions ?? Boolean(p.actions)}
          onClose={p.windowChrome.onClose}
          closeLabel={p.windowChrome.closeLabel}
        />
      )
    }
  />
);

export const DesktopEmpty = (p: {
  hasProjects?: Opt<boolean>;
  modelRelayConfigured?: Opt<boolean>;
  sandboxBusy?: Opt<boolean>;
  onChoose(): void;
  onCreate?: Opt<() => void>;
  onImport?: Opt<() => void>;
  onOpenSandbox?: Opt<() => void>;
  onOpenModels?: Opt<() => void>;
  onInviteTeam?: Opt<() => void>;
}) => (
  <div class="desktop-empty grid h-full place-items-center content-center p-6 text-ink-muted">
    <Show
      when={p.hasProjects === false && p.onCreate}
      fallback={
        <div class="glass-window grid max-w-[28rem] justify-items-center gap-3 rounded-xl px-6 py-5 text-center">
          <p class="m-0 text-sm leading-[var(--leading-body)] text-ink">
            {p.hasProjects === false
              ? p.onOpenSandbox
                ? t("onboarding.sandboxEmptyMember")
                : t("common.desktopEmptyNoProjectsMember")
              : t("common.desktopEmptyMessage")}
          </p>
          <Show when={p.hasProjects === false}>
            <p class="m-0 text-xs text-ink-muted">
              {t("onboarding.contributorStep1")} · {t("onboarding.contributorStep2")} ·{" "}
              {t("onboarding.contributorStep3")}
            </p>
            <Show when={p.onOpenSandbox}>
              {(openSandbox) => (
                <Button
                  variant="primary"
                  size="md"
                  disabled={Boolean(p.sandboxBusy)}
                  onClick={() => openSandbox()()}
                >
                  {p.sandboxBusy ? t("onboarding.sandboxOpening") : t("onboarding.openMySandbox")}
                </Button>
              )}
            </Show>
          </Show>
          <Show when={p.hasProjects !== false}>
            <Button variant="quiet" size="md" onClick={() => p.onChoose()}>
              {t("common.desktopEmptyChooseProject")}
            </Button>
          </Show>
        </div>
      }
    >
      <div class="glass-window grid w-[min(37rem,100%)] gap-4 rounded-xl px-6 py-5 text-left">
        <div class="grid gap-1">
          <p class="eyebrow m-0">{t("onboarding.adminEyebrow")}</p>
          <h2 class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.08] font-normal tracking-[-0.02em] italic text-ink">
            {t("onboarding.adminTitle")}
          </h2>
        </div>
        <ol class="m-0 grid list-none gap-2.5 p-0 text-sm">
          <li
            class={[
              "flex flex-wrap items-center justify-between gap-2 rounded-md border px-3.5 py-2.5",
              p.modelRelayConfigured
                ? "border-line-subtle bg-subpane/80"
                : "border-line-default bg-subpane py-3",
            ]}
          >
            <span class="inline-flex min-w-0 flex-1 items-center gap-2 text-ink">
              <Show
                when={p.modelRelayConfigured}
                fallback={
                  <span class="inline-flex size-5 flex-none items-center justify-center rounded-pill bg-accent text-xs font-semibold text-river-deep">
                    1
                  </span>
                }
              >
                <span class="inline-flex size-5 flex-none items-center justify-center rounded-pill bg-accent text-river-deep [&_svg]:size-3">
                  <Icon name="check" />
                </span>
              </Show>
              <span>
                {p.modelRelayConfigured
                  ? t("onboarding.adminModelsReady")
                  : t("onboarding.adminStepConnectModel")}
              </span>
            </span>
            <Show when={!p.modelRelayConfigured && p.onOpenModels}>
              {(openModels) => (
                <Button variant="primary" size="sm" onClick={() => openModels()()}>
                  {t("onboarding.adminModelsAction")}
                </Button>
              )}
            </Show>
          </li>
          <li
            class={[
              "grid gap-2.5 rounded-md border px-3.5 py-3",
              p.modelRelayConfigured
                ? "border-line-default bg-subpane"
                : "border-line-subtle bg-subpane/80",
            ]}
          >
            <span class="inline-flex items-center gap-2 text-ink">
              <span
                class={[
                  "inline-flex size-5 flex-none items-center justify-center rounded-pill text-xs",
                  p.modelRelayConfigured
                    ? "bg-accent font-semibold text-river-deep"
                    : "border border-line-default font-medium text-ink-muted",
                ]}
              >
                2
              </span>
              <span>{t("onboarding.adminStepFirstProject")}</span>
            </span>
            <div class="flex flex-wrap items-center gap-2 pl-7">
              <Show when={p.onImport}>
                {(onImport) => (
                  <Button
                    variant={p.modelRelayConfigured ? "primary" : "quiet"}
                    size="md"
                    onClick={() => onImport()()}
                  >
                    {t("onboarding.importGit")}
                  </Button>
                )}
              </Show>
              <Show
                when={p.onOpenSandbox}
                fallback={
                  <Button
                    variant={p.onImport || !p.modelRelayConfigured ? "quiet" : "primary"}
                    size="md"
                    onClick={() => p.onCreate?.()}
                  >
                    {t("common.createProject")}
                  </Button>
                }
              >
                {(openSandbox) => (
                  <Button
                    variant="quiet"
                    size="md"
                    disabled={Boolean(p.sandboxBusy)}
                    onClick={() => openSandbox()()}
                  >
                    {p.sandboxBusy ? t("onboarding.sandboxOpening") : t("onboarding.openMySandbox")}
                  </Button>
                )}
              </Show>
            </div>
          </li>
          <li class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-subtle bg-subpane/80 px-3.5 py-2.5">
            <span class="inline-flex min-w-0 flex-1 items-center gap-2 text-ink-muted">
              <span class="inline-flex size-5 flex-none items-center justify-center rounded-pill border border-line-default text-xs font-medium">
                3
              </span>
              <span>{t("onboarding.adminStepTeamOrMcp")}</span>
            </span>
            <Show when={p.onInviteTeam}>
              {(invite) => (
                <Button variant="quiet" size="sm" onClick={() => invite()()}>
                  {t("onboarding.adminInviteAction")}
                </Button>
              )}
            </Show>
          </li>
        </ol>
      </div>
    </Show>
  </div>
);

export const WindowHeading = (p: {
  eyebrow: string;
  title: string;
  titleID?: string;
  onClose?: () => void;
}) => (
  <header class="window-heading flex items-start justify-between gap-4 border-0 border-b border-line-subtle px-5 pt-4 pb-3 max-[760px]:px-4 max-[760px]:py-3">
    <div>
      <p class="eyebrow m-0 mb-1.5">{p.eyebrow}</p>
      <h2
        id={p.titleID}
        class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.05] font-normal tracking-[-0.02em] italic"
      >
        {p.title}
      </h2>
    </div>
    {p.onClose && (
      <button
        type="button"
        class="bare-icon"
        aria-label={t("common.closeWorkspace")}
        title={t("common.closeWorkspace")}
        onClick={() => p.onClose?.()}
      >
        <Icon name="close" />
      </button>
    )}
  </header>
);
