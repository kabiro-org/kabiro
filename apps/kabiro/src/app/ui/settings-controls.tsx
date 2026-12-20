import type { JSX } from "@solidjs/web";
import { createStore, createUniqueId, For, Repeat, Show, snapshot, untrack } from "solid-js";
import { CopyButton } from "./feedback";
import { Input } from "./input";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { Toggle, ToggleGroup } from "./tabs";

const scopeKey = (v: unknown): string =>
  v === undefined ? "undefined" : typeof v === "object" ? JSON.stringify(v) : String(v);

export function createSettingsDraftStore<Draft extends object, Source, Scope = undefined>(options: {
  scope?: () => Scope;
  source: () => Source | undefined;
  toDraft: (source: Source | undefined) => Draft;
  isDirty?: (draft: Draft, baseline: Source | undefined) => boolean;
  onScopeChange?: (scope: Scope, previous: Scope | undefined) => void;
}) {
  const readScope = () => (options.scope ? options.scope() : (undefined as Scope));
  const initialSource = untrack(options.source);
  let lastScope: Scope | undefined = untrack(readScope);
  let lastScopeKey = scopeKey(lastScope);
  let syncedScopeKey: string | undefined = initialSource !== undefined ? lastScopeKey : undefined;

  const [store, setStore] = createStore<{ baseline: Source | undefined; draft: Draft }>(
    (draft) => {
      const [currentScope, next] = [readScope(), options.source()];
      const nextKey = scopeKey(currentScope);
      if (options.scope && nextKey !== lastScopeKey) {
        const previous = lastScope;
        lastScope = currentScope;
        lastScopeKey = nextKey;
        syncedScopeKey = next !== undefined ? nextKey : undefined;
        options.onScopeChange?.(currentScope, previous);
        return { baseline: next, draft: options.toDraft(next) };
      }
      const sameActive = syncedScopeKey === nextKey;
      if (next === undefined) {
        if (!sameActive) {
          syncedScopeKey = undefined;
          return { baseline: undefined, draft: options.toDraft(undefined) };
        }
        return;
      }
      if (
        sameActive &&
        options.isDirty &&
        untrack(() => options.isDirty?.(draft.draft, draft.baseline))
      )
        return;
      syncedScopeKey = nextKey;
      return { baseline: next, draft: options.toDraft(next) };
    },
    { baseline: initialSource, draft: options.toDraft(initialSource) },
  );

  return {
    get draft() {
      return store.draft;
    },
    baseline: () => store.baseline,
    dirty: () => Boolean(options.isDirty?.(store.draft, store.baseline)),
    update: (updater: (draft: Draft) => void) => setStore((s) => updater(s.draft)),
    patch: (partial: Partial<Draft>) =>
      setStore((s) => {
        Object.assign(s.draft, partial);
      }),
    sync(next: Source | undefined, targetScope: Scope = untrack(readScope)) {
      syncedScopeKey = next !== undefined ? scopeKey(targetScope) : undefined;
      setStore((s) => {
        s.baseline = next;
        s.draft = options.toDraft(next);
      });
    },
    snapshot: () => snapshot(store.draft) as Draft,
  };
}

export type SettingsScopeOption<T extends string = string> = {
  id: T;
  label: string;
  hint?: string | undefined;
};
export type SettingsAuthorityTone = "personal" | "project" | "system" | "readonly";

const CARD_SHELL =
  "settings-card grid max-w-[var(--settings-canvas-max,52rem)] min-w-0 bg-transparent [.settings-card+&]:mt-7 [.settings-card+&]:border-t [.settings-card+&]:border-line-subtle [.settings-card+&]:pt-7 [.settings-section+&]:mt-7 [.settings-section+&]:border-t [.settings-section+&]:border-line-subtle [.settings-section+&]:pt-7";
const CARD_FOOTER =
  "mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line-subtle pt-3 [.settings-card-body:has(>.settings-rows:last-child)+&]:mt-0 [.settings-card-body:has(>.settings-rows:last-child)+&]:border-t-0";

export const GALLERY_GRID_CLASS = {
  skills:
    "grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4",
  mcp: "grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4 @max-[360px]/skill-library:grid-cols-1",
} as const;
export const SETTINGS_BODY_CLASS =
  "model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 @max-[760px]/workspace:px-4 @max-[760px]/workspace:pt-3 @max-[760px]/workspace:pb-5";

export const SettingsScopeTabs = <T extends string>(props: {
  label: string;
  options: readonly SettingsScopeOption<T>[];
  value: T;
  disabled?: boolean | undefined;
  onChange: (value: T) => void;
}) => (
  <Show when={props.options.length > 1}>
    <ToggleGroup
      class="settings-segmented m-0 inline-flex! max-w-full min-w-0 flex-row! flex-wrap items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
      aria-label={props.label}
      deselectable={false}
      value={[props.value]}
      disabled={Boolean(props.disabled)}
      onValueChange={([next]) => next && next !== props.value && props.onChange(next as T)}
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

export const SettingsAuthorityBadge = (props: {
  label: string;
  tone: SettingsAuthorityTone;
  detail?: string | undefined;
}) => (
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

export const SettingsCard = (props: {
  title?: string | undefined;
  description?: string | undefined;
  actions?: JSX.Element | undefined;
  footer?: JSX.Element | undefined;
  footerHint?: JSX.Element | undefined;
  class?: string | undefined;
  ariaLabel?: string | undefined;
  children: JSX.Element;
}) => (
  <section class={[CARD_SHELL, props.class]} aria-label={props.ariaLabel}>
    <Show when={props.title || props.description || props.actions}>
      <header class="settings-card-header flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2 pb-3">
        <div class="settings-card-heading grid min-w-0 flex-[1_1_16rem] gap-0.5">
          <Show when={props.title}>
            <h3 class="m-0 font-sans text-md font-semibold leading-[var(--leading-label)] tracking-[-0.015em] text-ink">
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
    <div class="settings-card-body grid min-w-0 gap-3 py-0 empty:hidden">{props.children}</div>
    <Show when={props.footer || props.footerHint}>
      <footer class={["settings-card-footer", CARD_FOOTER]}>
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

export const SettingsCardSkeleton = (props: {
  rows?: number;
  showHeader?: boolean;
  hasFooter?: boolean;
  label?: string;
}) => (
  <div class={CARD_SHELL} role={props.label ? "status" : undefined} aria-busy="true">
    <Show when={props.label}>
      <span class="sr-only">{props.label}</span>
    </Show>
    <div class="grid min-w-0 divide-y divide-line-subtle border-y border-line-subtle">
      <Repeat count={Math.max(1, props.rows ?? 3)}>
        {() => (
          <div class="flex items-center justify-between gap-4 px-2 py-3.5" aria-hidden="true">
            <span class="settings-skeleton-bar h-3.5 w-1/2" />
            <span class="settings-skeleton-bar h-8 w-24 rounded-control" />
          </div>
        )}
      </Repeat>
    </div>
  </div>
);

export const SettingsScopeBarSkeleton = () => (
  <div
    class="mb-4 flex min-h-[42px] items-center justify-between border-b border-line-subtle pb-3"
    aria-hidden="true"
  >
    <span class="settings-skeleton-bar h-8 w-56 rounded-pill" />
  </div>
);

export const SettingsGallerySkeleton = (props: { variant: "skills" | "mcp" }) => (
  <div class={GALLERY_GRID_CLASS[props.variant]} aria-busy="true">
    <Repeat count={props.variant === "skills" ? 8 : 6}>
      {() => (
        <span
          class={`settings-skeleton-bar w-full ${props.variant === "skills" ? "aspect-[3/4] rounded-xs" : "aspect-[3/2] rounded-sm"}`}
          aria-hidden="true"
        />
      )}
    </Repeat>
  </div>
);

export const SettingsErrorBanner = (props: {
  error: string | undefined;
  retryLabel?: string | undefined;
  disabled?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  class?: string | undefined;
}) => (
  <Show when={props.error}>
    {(msg) => (
      <div class={["model-settings-error mt-4 text-sm text-danger", props.class]}>
        <p role="alert" class="m-0">
          {msg()}
        </p>
        <Show when={props.onRetry && props.retryLabel}>
          <button
            type="button"
            class="quiet-button mt-2"
            disabled={props.disabled}
            onClick={() => props.onRetry?.()}
          >
            {props.retryLabel}
          </button>
        </Show>
      </div>
    )}
  </Show>
);

export const SettingsField = (props: {
  label: string;
  for: string;
  hint?: string | undefined;
  class?: string | undefined;
  children: JSX.Element;
}) => (
  <div class={["model-role grid gap-1.5 border-t-0 py-0", props.class]}>
    <label for={props.for} class="grid gap-1 text-xs font-medium text-ink-muted">
      {props.label}
    </label>
    {props.children}
    <Show when={props.hint}>
      {(hint) => <small class="text-xs text-ink-muted">{hint()}</small>}
    </Show>
  </div>
);

export const SettingsConfirmInline = (props: {
  prompt?: string | undefined;
  cancelLabel: string;
  confirmLabel: string;
  disabled?: boolean | undefined;
  onCancel: () => void;
  onConfirm: () => void;
}) => (
  <div class="access-confirm flex flex-wrap items-center gap-2 text-sm">
    <Show when={props.prompt}>{(text) => <span>{text()}</span>}</Show>
    <button
      type="button"
      class="quiet-button"
      disabled={props.disabled}
      onClick={() => props.onCancel()}
    >
      {props.cancelLabel}
    </button>
    <button
      type="button"
      class="danger-button"
      disabled={props.disabled}
      onClick={() => props.onConfirm()}
    >
      {props.confirmLabel}
    </button>
  </div>
);

export const SecretRevealField = (props: {
  label?: string | undefined;
  value: string;
  revealed?: boolean | undefined;
  onToggleReveal?: (() => void) | undefined;
  revealLabel?: string | undefined;
  hideLabel?: string | undefined;
  copyLabel: string;
  copyAria: string;
  copyScope?: unknown;
  copyClass?: string | undefined;
  copySuccessMessage?: string | undefined;
  copyErrorMessage?: string | undefined;
  inputClass?: string | undefined;
  extraActions?: JSX.Element | undefined;
}) => {
  const inputId = createUniqueId();
  const field = (
    <Input
      id={props.label ? inputId : undefined}
      type={props.onToggleReveal && !props.revealed ? "password" : "text"}
      class={props.inputClass ?? "h-9 min-w-[240px] flex-1 font-mono text-xs"}
      readonly
      value={props.value}
      autocomplete="off"
      spellcheck={false}
    />
  );
  const actions = (
    <>
      <Show when={props.onToggleReveal}>
        {(toggle) => (
          <button
            type="button"
            class="quiet-button h-9 px-3 text-xs"
            aria-pressed={props.revealed ? "true" : "false"}
            onClick={() => toggle()()}
          >
            {props.revealed ? props.hideLabel : props.revealLabel}
          </button>
        )}
      </Show>
      <CopyButton
        value={props.value}
        label={props.copyLabel}
        accessibleLabel={props.copyAria}
        scope={props.copyScope}
        class={props.copyClass ?? "quiet-button h-9 px-3 text-xs"}
        {...(props.copySuccessMessage !== undefined
          ? { successMessage: props.copySuccessMessage }
          : {})}
        {...(props.copyErrorMessage !== undefined ? { errorMessage: props.copyErrorMessage } : {})}
      />
      {props.extraActions}
    </>
  );
  return props.label ? (
    <div class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
      <div class="grid min-w-0 gap-2">
        <label for={inputId}>{props.label}</label>
        {field}
      </div>
      <div class="flex flex-wrap items-center gap-2">{actions}</div>
    </div>
  ) : (
    <div class="flex flex-wrap items-center gap-2">
      {field}
      {actions}
    </div>
  );
};

export const LibraryFilterPopover = (props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  label: string;
  children: JSX.Element;
}) => (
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
