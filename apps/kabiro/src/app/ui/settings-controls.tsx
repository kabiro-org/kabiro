import type { JSX } from "@solidjs/web";
import { createStore, For, Repeat, Show, snapshot, untrack } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { Toggle, ToggleGroup } from "./tabs";

const scopeKey = (value: unknown): string =>
  value === undefined
    ? "undefined"
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);

export interface SettingsDraftStoreOptions<Draft extends object, Source, Scope = undefined> {
  scope?: () => Scope;
  source: () => Source | undefined;
  toDraft: (source: Source | undefined) => Draft;
  isDirty?: (draft: Draft, baseline: Source | undefined) => boolean;
  onScopeChange?: (scope: Scope, previous: Scope | undefined) => void;
  reopen?: {
    active: () => boolean;
    key?: () => unknown;
    onReopen: () => void;
  };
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

/**
 * Solid 2.0 Settings draft store with automatic baseline hydration, scope-switch reset,
 * and deferred active/reopen refresh.
 */
export function createSettingsDraftStore<Draft extends object, Source, Scope = undefined>(
  options: SettingsDraftStoreOptions<Draft, Source, Scope>,
): SettingsDraftStore<Draft, Source, Scope> {
  const readScope = () => (options.scope ? options.scope() : (undefined as Scope));
  const initialSource = untrack(options.source);
  let lastScope: Scope | undefined = untrack(readScope);
  let lastScopeKey = scopeKey(lastScope);
  let hasSyncedScope = initialSource !== undefined;
  let syncedScope: Scope | undefined = hasSyncedScope ? lastScope : undefined;

  const [store, setStore] = createStore<{
    baseline: Source | undefined;
    draft: Draft;
    syncKey: number;
  }>({
    baseline: initialSource,
    draft: options.toDraft(initialSource),
    syncKey: 0,
  });

  const dirty = () => (options.isDirty ? options.isDirty(store.draft, store.baseline) : false);

  function sync(next: Source | undefined, targetScope: Scope = untrack(readScope)) {
    hasSyncedScope = next !== undefined;
    syncedScope = hasSyncedScope ? targetScope : undefined;
    setStore((state) => {
      state.baseline = next;
      state.draft = options.toDraft(next);
      state.syncKey += 1;
    });
  }

  createChangeEffect(
    () => [readScope(), options.source()] as const,
    ([currentScope, next]) => {
      const nextScopeKey = scopeKey(currentScope);
      if (options.scope && nextScopeKey !== lastScopeKey) {
        const previous = lastScope;
        lastScope = currentScope;
        lastScopeKey = nextScopeKey;
        hasSyncedScope = false;
        syncedScope = undefined;
        options.onScopeChange?.(currentScope, previous);
        sync(next, currentScope);
        return;
      }
      const sameActiveScope = hasSyncedScope && scopeKey(syncedScope) === nextScopeKey;
      if (next === undefined) {
        if (!sameActiveScope) sync(undefined, currentScope);
        return;
      }
      if (sameActiveScope && untrack(dirty)) return;
      sync(next, currentScope);
    },
  );

  if (options.reopen) {
    const { active, key, onReopen } = options.reopen;
    createChangeEffect(
      () => [active(), key?.()] as const,
      ([isActive]) => {
        if (isActive) onReopen();
      },
      { defer: true },
    );
  }

  return {
    get draft() {
      return store.draft;
    },
    baseline: () => store.baseline,
    syncKey: () => store.syncKey,
    dirty,
    update(updater) {
      setStore((state) => updater(state.draft));
    },
    patch(partial) {
      setStore((state) => void Object.assign(state.draft, partial));
    },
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

/** Segmented scope switcher used consistently across multi-scope Settings pages. */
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
        <For each={props.options} keyed={(option) => option.id}>
          {(option) => (
            <Toggle
              value={option().id}
              class="settings-segment inline-flex min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-3 py-1 font-sans text-xs font-medium leading-[1.25] whitespace-nowrap text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-disabled:not-data-[active=true]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-disabled:not-data-[active=true]:text-ink aria-pressed:bg-segment-active aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-segment-active data-[active=true]:bg-segment-active data-[active=true]:font-semibold data-[active=true]:text-ink data-[active=true]:shadow-segment-active pointer-coarse:min-h-9 pointer-coarse:px-3"
              data-active={props.value === option().id ? "true" : "false"}
              disabled={Boolean(props.disabled)}
              title={option().hint}
            >
              {option().label}
            </Toggle>
          )}
        </For>
      </ToggleGroup>
    </Show>
  );
}

/** Compact indicator showing what scope changes affect or whether the view is read-only. */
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

/** Calm Vercel-style settings card with crisp header, clean body, and optional footer bar. */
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
      class={`settings-card grid max-w-[var(--settings-canvas-max,52rem)] min-w-0 rounded-md border border-line-subtle bg-card shadow-card [.settings-card+&]:mt-5 [.settings-section+&]:mt-5${props.class ? ` ${props.class}` : ""}`}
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
        <footer class="settings-card-footer flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-b-[calc(var(--radius-md)-1px)] border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_52%,transparent)] px-5 py-3 max-[600px]:px-4">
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

/** Calm structural skeleton matching SettingsCard geometry to prevent layout shift. */
export function SettingsCardSkeleton(props: {
  rows?: number;
  showHeader?: boolean;
  hasFooter?: boolean;
  label?: string;
  class?: string;
}) {
  const rowCount = () => Math.max(1, props.rows ?? 3);
  return (
    <div
      class={`settings-card grid max-w-[var(--settings-canvas-max,52rem)] min-w-0 rounded-md border border-line-subtle bg-card shadow-card [.settings-card+&]:mt-5${props.class ? ` ${props.class}` : ""}`}
      role={props.label ? "status" : undefined}
      aria-busy="true"
    >
      <Show when={props.label}>
        <span class="sr-only">{props.label}</span>
      </Show>
      <Show when={props.showHeader !== false}>
        <div class="flex min-w-0 items-start justify-between gap-4 border-b border-line-subtle px-5 pt-4 pb-3 max-[600px]:px-4">
          <div class="grid min-w-0 flex-1 gap-2">
            <span class="settings-skeleton-bar h-4 w-40" aria-hidden="true" />
            <span class="settings-skeleton-bar h-3 w-72 max-w-full" aria-hidden="true" />
          </div>
        </div>
      </Show>
      <div class="grid min-w-0 divide-y divide-line-subtle">
        <Repeat count={rowCount()}>
          {(index) => (
            <div class="flex min-w-0 items-center justify-between gap-4 px-5 py-3.5 max-[600px]:px-4">
              <div class="grid min-w-0 flex-1 gap-1.5">
                <span
                  class="settings-skeleton-bar h-3.5"
                  style={{ width: `${index % 2 === 0 ? 34 : 26}%`, "min-width": "7rem" }}
                  aria-hidden="true"
                />
                <span
                  class="settings-skeleton-bar h-3"
                  style={{ width: `${index % 2 === 0 ? 58 : 48}%`, "min-width": "10rem" }}
                  aria-hidden="true"
                />
              </div>
              <span
                class="settings-skeleton-bar h-8 w-28 flex-none rounded-control"
                aria-hidden="true"
              />
            </div>
          )}
        </Repeat>
      </div>
      <Show when={props.hasFooter}>
        <div class="flex min-w-0 items-center justify-between gap-4 rounded-b-[calc(var(--radius-md)-1px)] border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_52%,transparent)] px-5 py-3 max-[600px]:px-4">
          <span class="settings-skeleton-bar h-3 w-52 max-w-full" aria-hidden="true" />
          <span class="settings-skeleton-bar h-8 w-24 rounded-control" aria-hidden="true" />
        </div>
      </Show>
    </div>
  );
}

/** Reserves exact height of SettingsScopeTabs + SettingsAuthorityBadge bar during initial load. */
export function SettingsScopeBarSkeleton(props: { class?: string }) {
  return (
    <div
      class={`mb-4 flex min-h-[42px] flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3${props.class ? ` ${props.class}` : ""}`}
      aria-hidden="true"
    >
      <span class="settings-skeleton-bar h-9 w-64 max-w-full rounded-pill" />
      <span class="settings-skeleton-bar h-6 w-36 rounded-pill" />
    </div>
  );
}

/** Structural card-grid skeleton for Skills (3:4) and MCP (3:2) galleries. */
export function SettingsGallerySkeleton(props: {
  count?: number;
  variant: "skills" | "mcp";
  label?: string;
}) {
  const count = () => props.count ?? (props.variant === "skills" ? 8 : 6);
  return (
    <div
      class={
        props.variant === "skills"
          ? "grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4"
          : "grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1"
      }
      role={props.label ? "status" : undefined}
      aria-busy="true"
    >
      <Show when={props.label}>
        <span class="sr-only">{props.label}</span>
      </Show>
      <Repeat count={count()}>
        {() => (
          <div class="grid min-w-0 gap-2" aria-hidden="true">
            <span
              class={`settings-skeleton-bar w-full ${props.variant === "skills" ? "aspect-[3/4] rounded-xs" : "aspect-[3/2] rounded-sm"}`}
            />
            <span class="settings-skeleton-bar mt-0.5 h-4 w-3/4" />
            <span class="settings-skeleton-bar h-3 w-full" />
          </div>
        )}
      </Repeat>
    </div>
  );
}

export const SETTINGS_BODY_CLASS =
  "model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 max-[760px]:px-4 max-[760px]:pt-3 max-[760px]:pb-5";

/** Shared inline error banner with optional retry/reload button across Settings pages. */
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
        <div
          class={`model-settings-error mt-4 text-sm text-danger${props.class ? ` ${props.class}` : ""}`}
        >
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

/** Shared labeled field wrapper for Settings forms (always associates `<label for>` with its control). */
export function SettingsField(props: {
  label: string;
  for: string;
  hint?: string | undefined;
  class?: string | undefined;
  labelClass?: string | undefined;
  children: JSX.Element;
}) {
  return (
    <div class={`model-role grid gap-1.5 border-t-0 py-0${props.class ? ` ${props.class}` : ""}`}>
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

/** Inline destructive confirmation strip (prompt + cancel + confirm). */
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

/** Shared filter popover used by Skills and MCP library headers. */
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
