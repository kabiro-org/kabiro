import type { JSX } from "@solidjs/web";
import { createStore, For, Repeat, Show, snapshot, untrack } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import { joinClass } from "./client";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { Toggle, ToggleGroup } from "./tabs";

const scopeKey = (v: unknown): string =>
  v === undefined ? "undefined" : typeof v === "object" ? JSON.stringify(v) : String(v);

export interface SettingsDraftStoreOptions<Draft extends object, Source, Scope = undefined> {
  scope?: () => Scope;
  source: () => Source | undefined;
  toDraft: (source: Source | undefined) => Draft;
  isDirty?: (draft: Draft, baseline: Source | undefined) => boolean;
  onScopeChange?: (scope: Scope, previous: Scope | undefined) => void;
}

export interface SettingsDraftStore<Draft extends object, Source, Scope = undefined> {
  readonly draft: Draft;
  readonly baseline: () => Source | undefined;
  readonly syncKey: () => number;
  readonly dirty: () => boolean;
  update: (updater: (draft: Draft) => void) => void;
  patch: (partial: Partial<Draft>) => void;
  sync: (source: Source | undefined, targetScope?: Scope) => void;
  snapshot: () => Draft;
}

/** Solid 2.0 Settings draft store with automatic baseline hydration and scope-switch reset. */
export function createSettingsDraftStore<Draft extends object, Source, Scope = undefined>(
  options: SettingsDraftStoreOptions<Draft, Source, Scope>,
): SettingsDraftStore<Draft, Source, Scope> {
  const readScope = () => (options.scope ? options.scope() : (undefined as Scope));
  const initial = untrack(options.source);
  let lastScope: Scope | undefined = untrack(readScope);
  let lastScopeKey = scopeKey(lastScope);
  let syncedScopeKey: string | undefined = initial !== undefined ? lastScopeKey : undefined;

  const [store, setStore] = createStore<{
    baseline: Source | undefined;
    draft: Draft;
    syncKey: number;
  }>({ baseline: initial, draft: options.toDraft(initial), syncKey: 0 });

  const dirty = () => (options.isDirty ? options.isDirty(store.draft, store.baseline) : false);
  const sync = (next: Source | undefined, targetScope: Scope = untrack(readScope)) => {
    syncedScopeKey = next !== undefined ? scopeKey(targetScope) : undefined;
    setStore((s) => {
      s.baseline = next;
      s.draft = options.toDraft(next);
      s.syncKey += 1;
    });
  };

  createChangeEffect(
    () => [readScope(), options.source()] as const,
    ([currentScope, next]) => {
      const nextKey = scopeKey(currentScope);
      if (options.scope && nextKey !== lastScopeKey) {
        const previous = lastScope;
        lastScope = currentScope;
        lastScopeKey = nextKey;
        syncedScopeKey = undefined;
        options.onScopeChange?.(currentScope, previous);
        return sync(next, currentScope);
      }
      const sameActive = syncedScopeKey === nextKey;
      if (next === undefined) return !sameActive ? sync(undefined, currentScope) : undefined;
      if (!(sameActive && untrack(dirty))) sync(next, currentScope);
    },
  );

  return {
    get draft() {
      return store.draft;
    },
    baseline: () => store.baseline,
    syncKey: () => store.syncKey,
    dirty,
    update: (updater) => setStore((s) => updater(s.draft)),
    patch: (partial) => setStore((s) => void Object.assign(s.draft, partial)),
    sync,
    snapshot: () => snapshot(store.draft) as Draft,
  };
}

export type SettingsScopeOption<T extends string = string> = {
  id: T;
  label: string;
  hint?: string | undefined;
};
export type SettingsAuthorityTone = "personal" | "project" | "system" | "readonly";

const CARD_SHELL_CLASS =
  "settings-card grid max-w-[var(--settings-canvas-max,52rem)] min-w-0 rounded-md border border-line-subtle bg-card shadow-card [.settings-card+&]:mt-5 [.settings-section+&]:mt-5";
const CARD_FOOTER_CLASS =
  "flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-b-[calc(var(--radius-md)-1px)] border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_52%,transparent)] px-5 py-3 max-[600px]:px-4";

export const GALLERY_GRID_CLASS = {
  skills:
    "grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4",
  mcp: "grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1",
} as const;

export const SETTINGS_BODY_CLASS =
  "model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 max-[760px]:px-4 max-[760px]:pt-3 max-[760px]:pb-5";

export function SettingsScopeTabs<T extends string>(props: {
  label: string;
  options: readonly SettingsScopeOption<T>[];
  value: T;
  disabled?: boolean | undefined;
  onChange: (value: T) => void;
}) {
  return (
    <Show when={props.options.length > 1}>
      <ToggleGroup
        class="settings-segmented m-0 inline-flex! max-w-full min-w-0 flex-row! flex-wrap items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
        aria-label={props.label}
        value={[props.value]}
        disabled={Boolean(props.disabled)}
        onValueChange={(values) => {
          const next = values[0] as T | undefined;
          if (next && next !== props.value) props.onChange(next);
        }}
      >
        <For each={props.options} keyed={(o) => o.id}>
          {(o) => (
            <Toggle
              value={o().id}
              class="settings-segment inline-flex min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-3 py-1 font-sans text-xs font-medium leading-[1.25] whitespace-nowrap text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-disabled:not-data-[active=true]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-disabled:not-data-[active=true]:text-ink aria-pressed:bg-segment-active aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-segment-active data-[active=true]:bg-segment-active data-[active=true]:font-semibold data-[active=true]:text-ink data-[active=true]:shadow-segment-active pointer-coarse:min-h-9 pointer-coarse:px-3"
              data-active={props.value === o().id ? "true" : "false"}
              disabled={Boolean(props.disabled)}
              title={o().hint}
            >
              {o().label}
            </Toggle>
          )}
        </For>
      </ToggleGroup>
    </Show>
  );
}

export function SettingsAuthorityBadge(props: {
  label: string;
  tone: SettingsAuthorityTone;
  detail?: string | undefined;
}) {
  return (
    <span
      class="settings-authority-badge group inline-flex flex-none items-center gap-1.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_70%,transparent)] px-2.5 py-1 text-xs font-medium leading-[1.3] whitespace-nowrap text-ink-muted data-[tone=personal]:border-[color-mix(in_srgb,var(--color-success)_26%,var(--line-subtle))] data-[tone=personal]:bg-[color-mix(in_srgb,var(--color-success)_8%,transparent)] data-[tone=personal]:text-[color-mix(in_srgb,var(--color-success)_82%,var(--color-ink))] data-[tone=project]:border-[color-mix(in_srgb,var(--color-river-deep)_24%,var(--line-subtle))] data-[tone=project]:bg-[color-mix(in_srgb,var(--color-river-deep)_7%,transparent)] data-[tone=project]:text-river-deep data-[tone=readonly]:border-line-subtle data-[tone=readonly]:bg-[color-mix(in_srgb,var(--material-code)_65%,transparent)] data-[tone=readonly]:text-ink-muted data-[tone=system]:border-[color-mix(in_srgb,var(--color-warning)_32%,var(--line-subtle))] data-[tone=system]:bg-[color-mix(in_srgb,var(--color-warning)_9%,transparent)] data-[tone=system]:text-[color-mix(in_srgb,var(--color-warning)_82%,var(--color-ink))]"
      data-tone={props.tone}
      title={props.detail}
    >
      <span
        class="settings-authority-dot size-1.5 flex-none rounded-full bg-ink-faint group-data-[tone=personal]:bg-success group-data-[tone=project]:bg-river-deep group-data-[tone=system]:bg-warning"
        aria-hidden="true"
      />
      <span>{props.label}</span>
    </span>
  );
}

export function SettingsCard(props: {
  title?: string | undefined;
  titleId?: string | undefined;
  description?: string | undefined;
  actions?: JSX.Element | undefined;
  footer?: JSX.Element | undefined;
  footerHint?: JSX.Element | undefined;
  class?: string | undefined;
  ariaLabel?: string | undefined;
  children: JSX.Element;
}) {
  return (
    <section
      class={joinClass(CARD_SHELL_CLASS, props.class)}
      aria-labelledby={props.title && props.titleId ? props.titleId : undefined}
      aria-label={props.ariaLabel}
    >
      <Show when={props.title || props.description || props.actions}>
        <header class="settings-card-header flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2 rounded-t-[calc(var(--radius-md)-1px)] border-b border-line-subtle px-5 pt-4 pb-3 max-[600px]:px-4">
          <div class="settings-card-heading grid min-w-0 flex-[1_1_16rem] gap-1">
            <Show when={props.title}>
              <h3
                id={props.titleId}
                class="m-0 font-sans text-md font-semibold leading-[var(--leading-label)] tracking-[-0.01em] text-ink"
              >
                {props.title}
              </h3>
            </Show>
            <Show when={props.description}>
              <p class="m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
                {props.description}
              </p>
            </Show>
          </div>
          <Show when={props.actions}>
            <div class="settings-card-actions flex flex-none flex-wrap items-center justify-end gap-2">
              {props.actions}
            </div>
          </Show>
        </header>
      </Show>
      <div class="settings-card-body grid min-w-0 gap-3 px-5 py-4 empty:hidden has-[>.settings-rows:not(.usage-limits-summary)]:p-0! max-[600px]:px-4 [&>.settings-rows:not(.usage-limits-summary)]:rounded-none! [&>.settings-rows:not(.usage-limits-summary)]:border-0! [&>.settings-rows:not(.usage-limits-summary)]:bg-transparent! [&>.settings-rows:not(.usage-limits-summary)]:shadow-none!">
        {props.children}
      </div>
      <Show when={props.footer || props.footerHint}>
        <footer class={`settings-card-footer ${CARD_FOOTER_CLASS}`}>
          <div class="settings-card-footer-hint min-w-0 flex-[1_1_14rem] text-xs leading-[var(--leading-body)] text-ink-muted">
            {props.footerHint}
          </div>
          <Show when={props.footer}>
            <div class="settings-card-footer-actions flex flex-none flex-wrap items-center justify-end gap-2">
              {props.footer}
            </div>
          </Show>
        </footer>
      </Show>
    </section>
  );
}

const SkeletonBar = (props: { class: string; width?: string; minWidth?: string }) => (
  <span
    class={`settings-skeleton-bar ${props.class}`}
    style={props.width ? { width: props.width, "min-width": props.minWidth } : undefined}
    aria-hidden="true"
  />
);

export function SettingsCardSkeleton(props: {
  rows?: number;
  showHeader?: boolean;
  hasFooter?: boolean;
  label?: string;
  class?: string;
}) {
  return (
    <div
      class={joinClass(CARD_SHELL_CLASS, props.class)}
      role={props.label ? "status" : undefined}
      aria-busy="true"
    >
      <Show when={props.label}>
        <span class="sr-only">{props.label}</span>
      </Show>
      <Show when={props.showHeader !== false}>
        <div class="flex min-w-0 items-start justify-between gap-4 border-b border-line-subtle px-5 pt-4 pb-3 max-[600px]:px-4">
          <div class="grid min-w-0 flex-1 gap-2">
            <SkeletonBar class="h-4 w-40" />
            <SkeletonBar class="h-3 w-72 max-w-full" />
          </div>
        </div>
      </Show>
      <div class="grid min-w-0 divide-y divide-line-subtle">
        <Repeat count={Math.max(1, props.rows ?? 3)}>
          {(i) => (
            <div class="flex min-w-0 items-center justify-between gap-4 px-5 py-3.5 max-[600px]:px-4">
              <div class="grid min-w-0 flex-1 gap-1.5">
                <SkeletonBar class="h-3.5" width={`${i % 2 === 0 ? 34 : 26}%`} minWidth="7rem" />
                <SkeletonBar class="h-3" width={`${i % 2 === 0 ? 58 : 48}%`} minWidth="10rem" />
              </div>
              <SkeletonBar class="h-8 w-28 flex-none rounded-control" />
            </div>
          )}
        </Repeat>
      </div>
      <Show when={props.hasFooter}>
        <div class={CARD_FOOTER_CLASS}>
          <SkeletonBar class="h-3 w-52 max-w-full" />
          <SkeletonBar class="h-8 w-24 rounded-control" />
        </div>
      </Show>
    </div>
  );
}

export const SettingsScopeBarSkeleton = (props: { class?: string }) => (
  <div
    class={joinClass(
      "mb-4 flex min-h-[42px] flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3",
      props.class,
    )}
    aria-hidden="true"
  >
    <SkeletonBar class="h-9 w-64 max-w-full rounded-pill" />
    <SkeletonBar class="h-6 w-36 rounded-pill" />
  </div>
);

export function SettingsGallerySkeleton(props: {
  count?: number;
  variant: "skills" | "mcp";
  label?: string;
}) {
  return (
    <div
      class={GALLERY_GRID_CLASS[props.variant]}
      role={props.label ? "status" : undefined}
      aria-busy="true"
    >
      <Show when={props.label}>
        <span class="sr-only">{props.label}</span>
      </Show>
      <Repeat count={props.count ?? (props.variant === "skills" ? 8 : 6)}>
        {() => (
          <div class="grid min-w-0 gap-2" aria-hidden="true">
            <SkeletonBar
              class={`w-full ${props.variant === "skills" ? "aspect-[3/4] rounded-xs" : "aspect-[3/2] rounded-sm"}`}
            />
            <SkeletonBar class="mt-0.5 h-4 w-3/4" />
            <SkeletonBar class="h-3 w-full" />
          </div>
        )}
      </Repeat>
    </div>
  );
}

export function SettingsErrorBanner(props: {
  error: string | undefined;
  retryLabel?: string | undefined;
  disabled?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  class?: string | undefined;
}) {
  return (
    <Show when={props.error}>
      {(msg) => (
        <div class={joinClass("model-settings-error mt-4 text-sm text-danger", props.class)}>
          <p role="alert" class="m-0">
            {msg()}
          </p>
          <Show when={props.onRetry && props.retryLabel}>
            <button
              type="button"
              class="quiet-button mt-2"
              disabled={props.disabled}
              onClick={props.onRetry}
            >
              {props.retryLabel}
            </button>
          </Show>
        </div>
      )}
    </Show>
  );
}

export function SettingsField(props: {
  label: string;
  for: string;
  hint?: string | undefined;
  class?: string | undefined;
  labelClass?: string | undefined;
  children: JSX.Element;
}) {
  return (
    <div class={joinClass("model-role grid gap-1.5 border-t-0 py-0", props.class)}>
      <label
        for={props.for}
        class={props.labelClass ?? "grid gap-1 text-xs font-medium text-ink-muted"}
      >
        {props.label}
      </label>
      {props.children}
      <Show when={props.hint}>
        {(hint) => <small class="text-xs text-ink-muted">{hint()}</small>}
      </Show>
    </div>
  );
}

export function SettingsConfirmInline(props: {
  prompt?: string | undefined;
  cancelLabel: string;
  confirmLabel: string;
  disabled?: boolean | undefined;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div class="access-confirm flex flex-wrap items-center gap-2 text-sm">
      <Show when={props.prompt}>{(text) => <span>{text()}</span>}</Show>
      <button type="button" class="quiet-button" disabled={props.disabled} onClick={props.onCancel}>
        {props.cancelLabel}
      </button>
      <button
        type="button"
        class="danger-button"
        disabled={props.disabled}
        onClick={props.onConfirm}
      >
        {props.confirmLabel}
      </button>
    </div>
  );
}

export function LibraryFilterPopover(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  label: string;
  children: JSX.Element;
}) {
  return (
    <div class="skill-filter-control">
      <Popover open={props.open} onOpenChange={props.onOpenChange}>
        <PopoverTrigger class="workspace-action skill-filter-toggle whitespace-nowrap">
          {props.label}
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={8}
          class="skill-filter-options grid w-[min(280px,calc(100vw-24px))] gap-3 rounded-sm p-3 shadow-float"
        >
          {props.children}
        </PopoverContent>
      </Popover>
    </div>
  );
}
