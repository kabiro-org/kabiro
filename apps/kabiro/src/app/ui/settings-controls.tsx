import type { JSX } from "@solidjs/web";
import {
  children,
  createStore,
  createUniqueId,
  For,
  Repeat,
  Show,
  snapshot,
  untrack,
} from "solid-js";
import { createChangeEffect, shallowEqual } from "../../shared/change-effect";
import { Button } from "./button";
import { CopyButton } from "./feedback";
import { Input } from "./input";
import { Toggle, ToggleGroup } from "./tabs";

type Opt<T> = T | undefined;

export function createSettingsDraftStore<Draft extends object, Source, Scope = undefined>(o: {
  scope?: () => Scope;
  source: () => Source | undefined;
  toDraft: (source: Source | undefined) => Draft;
  isDirty?: (draft: Draft, baseline: Source | undefined) => boolean;
  onScopeChange?: (scope: Scope, previous: Scope | undefined) => void;
}) {
  const readScope = () => (o.scope ? o.scope() : (undefined as Scope));
  const initial = untrack(o.source);
  const [store, setStore] = createStore<{ baseline: Source | undefined; draft: Draft }>({
    baseline: initial,
    draft: o.toDraft(initial),
  });
  let [syncedScope, hasSynced] = [untrack(readScope), initial !== undefined];
  const apply = (next: Source | undefined, targetScope: Scope) => {
    [syncedScope, hasSynced] = [targetScope, next !== undefined];
    setStore((s) => {
      s.baseline = next;
      s.draft = o.toDraft(next);
    });
  };
  createChangeEffect(
    () => ({ scope: readScope(), source: o.source() }),
    ({ scope, source }, prev) => {
      if (o.scope && !shallowEqual(scope, syncedScope)) {
        const previous = prev ? prev.scope : syncedScope;
        apply(source, scope);
        o.onScopeChange?.(scope, previous);
      } else if (source === undefined) {
        if (!hasSynced) apply(undefined, scope);
      } else if (
        !hasSynced ||
        !o.isDirty ||
        !untrack(() => o.isDirty?.(store.draft, store.baseline))
      )
        apply(source, scope);
    },
    { defer: true },
  );
  return {
    get draft() {
      return store.draft;
    },
    baseline: () => store.baseline,
    dirty: () => Boolean(o.isDirty?.(store.draft, store.baseline)),
    update: (fn: (d: Draft) => void) => setStore((s) => fn(s.draft)),
    patch: (partial: Partial<Draft>) => setStore((s) => void Object.assign(s.draft, partial)),
    sync: (next: Source | undefined, targetScope: Scope = untrack(readScope)) =>
      apply(next, targetScope),
    rebase: (next: Source | undefined, targetScope: Scope = untrack(readScope)) => {
      [syncedScope, hasSynced] = [targetScope, next !== undefined];
      setStore((s) => {
        s.baseline = next;
      });
    },
    snapshot: () => snapshot(store.draft) as Draft,
  };
}

export type SettingsScopeOption<T extends string = string> = {
  id: T;
  label: string;
  hint?: Opt<string>;
};

const CARD_SHELL =
  "settings-card grid max-w-[var(--settings-canvas-max,52rem)] min-w-0 bg-transparent [.settings-card+&]:mt-7 [.settings-card+&]:border-t [.settings-card+&]:border-line-subtle [.settings-card+&]:pt-7 [.settings-section+&]:mt-7 [.settings-section+&]:border-t [.settings-section+&]:border-line-subtle [.settings-section+&]:pt-7";

export const SETTINGS_BODY_CLASS =
  "model-settings-body mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-4 pb-8 @max-[760px]/workspace:px-4 @max-[760px]/workspace:pt-3 @max-[760px]/workspace:pb-5";

export const SettingsScopeTabs = <T extends string>(p: {
  label: string;
  options: readonly SettingsScopeOption<T>[];
  value: T;
  disabled?: Opt<boolean>;
  onChange: (value: T) => void;
}) => (
  <Show when={p.options.length > 1}>
    <ToggleGroup
      class="settings-segmented m-0 inline-flex! max-w-full min-w-0 flex-row! flex-wrap items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
      aria-label={p.label}
      deselectable={false}
      value={[p.value]}
      disabled={Boolean(p.disabled)}
      onValueChange={([next]) => next && next !== p.value && p.onChange(next as T)}
    >
      <For each={p.options} keyed={(o) => o.id}>
        {(o) => (
          <Toggle
            value={o().id}
            class="settings-segment inline-flex min-h-7 cursor-pointer items-center justify-center rounded-pill border-0 bg-transparent px-3 py-1 font-sans text-xs font-medium leading-tight whitespace-nowrap text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-disabled:not-data-[active=true]:bg-row-hover hover:not-disabled:not-data-[active=true]:text-ink aria-pressed:bg-segment-active aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-segment-active data-[active=true]:bg-segment-active data-[active=true]:font-semibold data-[active=true]:text-ink data-[active=true]:shadow-segment-active pointer-coarse:min-h-9 pointer-coarse:px-3"
            data-active={p.value === o().id ? "true" : "false"}
            disabled={Boolean(p.disabled)}
            title={o().hint}
          >
            {o().label}
          </Toggle>
        )}
      </For>
    </ToggleGroup>
  </Show>
);

export const SettingsAuthorityBadge = (p: {
  label: string;
  tone: "personal" | "project" | "system" | "readonly";
  detail?: Opt<string>;
}) => (
  <span
    class="settings-authority-badge group inline-flex flex-none items-center gap-1.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_70%,transparent)] px-2.5 py-1 text-xs font-medium leading-[1.3] whitespace-nowrap text-ink-muted data-[tone=personal]:border-[color-mix(in_srgb,var(--color-success)_26%,var(--line-subtle))] data-[tone=personal]:bg-[color-mix(in_srgb,var(--color-success)_8%,transparent)] data-[tone=personal]:text-[color-mix(in_srgb,var(--color-success)_82%,var(--color-ink))] data-[tone=project]:border-[color-mix(in_srgb,var(--color-river-deep)_24%,var(--line-subtle))] data-[tone=project]:bg-[color-mix(in_srgb,var(--color-river-deep)_7%,transparent)] data-[tone=project]:text-river-deep data-[tone=readonly]:border-line-subtle data-[tone=readonly]:bg-[color-mix(in_srgb,var(--material-code)_65%,transparent)] data-[tone=readonly]:text-ink-muted data-[tone=system]:border-[color-mix(in_srgb,var(--color-warning)_32%,var(--line-subtle))] data-[tone=system]:bg-[color-mix(in_srgb,var(--color-warning)_9%,transparent)] data-[tone=system]:text-[color-mix(in_srgb,var(--color-warning)_82%,var(--color-ink))]"
    data-tone={p.tone}
    title={p.detail}
  >
    <span
      class="settings-authority-dot size-1.5 flex-none rounded-full bg-ink-faint group-data-[tone=personal]:bg-success group-data-[tone=project]:bg-river-deep group-data-[tone=system]:bg-warning"
      aria-hidden="true"
    />
    <span>{p.label}</span>
  </span>
);

export const SettingsCard = (p: {
  title?: Opt<string>;
  description?: Opt<string>;
  actions?: Opt<JSX.Element>;
  footer?: Opt<JSX.Element>;
  footerHint?: Opt<JSX.Element>;
  class?: Opt<string>;
  ariaLabel?: Opt<string>;
  children: JSX.Element;
}) => {
  const [actions, footer, footerHint] = [
    children(() => p.actions),
    children(() => p.footer),
    children(() => p.footerHint),
  ];
  return (
    <section class={[CARD_SHELL, p.class]} aria-label={p.ariaLabel}>
      {(p.title || p.description || actions()) && (
        <header class="settings-card-header flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2 pb-3">
          <div class="settings-card-heading grid min-w-0 flex-[1_1_16rem] gap-0.5">
            {p.title && (
              <h3 class="m-0 font-sans text-md font-semibold leading-[var(--leading-label)] tracking-[var(--tracking-heading)] text-ink">
                {p.title}
              </h3>
            )}
            {p.description && (
              <p class="m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
                {p.description}
              </p>
            )}
          </div>
          {actions() && (
            <div class="settings-card-actions flex flex-none flex-wrap items-center justify-end gap-2">
              {actions()}
            </div>
          )}
        </header>
      )}
      <div class="settings-card-body grid min-w-0 gap-3 py-0 empty:hidden">{p.children}</div>
      {(footer() || footerHint()) && (
        <footer class="settings-card-footer mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line-subtle pt-3 [.settings-card-body:has(>.settings-rows:last-child)+&]:mt-0 [.settings-card-body:has(>.settings-rows:last-child)+&]:border-t-0">
          <div class="settings-card-footer-hint min-w-0 flex-[1_1_14rem] text-xs leading-[var(--leading-body)] text-ink-muted">
            {footerHint()}
          </div>
          {footer() && (
            <div class="settings-card-footer-actions flex flex-none flex-wrap items-center justify-end gap-2">
              {footer()}
            </div>
          )}
        </footer>
      )}
    </section>
  );
};

export const SettingsCardSkeleton = (p: {
  rows?: number;
  showHeader?: boolean;
  hasFooter?: boolean;
  label?: string;
}) => (
  <div class={CARD_SHELL} role={p.label ? "status" : undefined} aria-busy="true">
    {p.label && <span class="sr-only">{p.label}</span>}
    <div class="grid min-w-0 divide-y divide-line-subtle border-y border-line-subtle">
      <Repeat count={Math.max(1, p.rows ?? 3)}>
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

export const SettingsErrorBanner = (p: {
  error: Opt<string>;
  retryLabel?: Opt<string>;
  disabled?: Opt<boolean>;
  onRetry?: Opt<() => void>;
  class?: Opt<string>;
}) => (
  <Show when={p.error}>
    {(msg) => (
      <div class={["model-settings-error mt-4 text-sm text-danger", p.class]}>
        <p role="alert" class="m-0">
          {msg()}
        </p>
        {p.onRetry && p.retryLabel && (
          <Button
            variant="quiet"
            size="md"
            class="mt-2"
            disabled={Boolean(p.disabled)}
            onClick={() => p.onRetry?.()}
          >
            {p.retryLabel}
          </Button>
        )}
      </div>
    )}
  </Show>
);

export const SettingsField = (p: {
  label: string;
  for: string;
  hint?: Opt<string>;
  class?: Opt<string>;
  children: JSX.Element;
}) => (
  <div class={["model-role grid gap-1.5 border-t-0 py-0", p.class]}>
    <label for={p.for} class="grid gap-1 text-xs font-medium text-ink-muted">
      {p.label}
    </label>
    {p.children}
    {p.hint && <small class="text-xs text-ink-muted">{p.hint}</small>}
  </div>
);

export const SettingsConfirmInline = (p: {
  prompt?: Opt<string>;
  cancelLabel: string;
  confirmLabel: string;
  disabled?: Opt<boolean>;
  onCancel: () => void;
  onConfirm: () => void;
}) => (
  <div class="access-confirm flex flex-wrap items-center gap-2 text-sm">
    {p.prompt && <span>{p.prompt}</span>}
    <Button variant="quiet" size="md" disabled={Boolean(p.disabled)} onClick={() => p.onCancel()}>
      {p.cancelLabel}
    </Button>
    <Button variant="danger" size="md" disabled={Boolean(p.disabled)} onClick={() => p.onConfirm()}>
      {p.confirmLabel}
    </Button>
  </div>
);

export const SecretRevealField = (p: {
  label?: Opt<string>;
  value: string;
  revealed?: Opt<boolean>;
  onToggleReveal?: Opt<() => void>;
  revealLabel?: Opt<string>;
  hideLabel?: Opt<string>;
  copyLabel: string;
  copyAria: string;
  copyScope?: unknown;
  copyClass?: Opt<string>;
  copySuccessMessage?: Opt<string>;
  copyErrorMessage?: Opt<string>;
  inputClass?: Opt<string>;
  extraActions?: Opt<JSX.Element>;
}) => {
  const inputId = createUniqueId();
  const field = (
    <Input
      id={p.label ? inputId : undefined}
      type={p.onToggleReveal && !p.revealed ? "password" : "text"}
      class={p.inputClass ?? "min-w-[240px] flex-1 font-mono text-xs"}
      readonly
      value={p.value}
      autocomplete="off"
      spellcheck={false}
    />
  );
  const actions = (
    <>
      {p.onToggleReveal && (
        <Button
          variant="quiet"
          size="md"
          class="text-xs"
          aria-pressed={p.revealed ? "true" : "false"}
          onClick={() => p.onToggleReveal?.()}
        >
          {p.revealed ? p.hideLabel : p.revealLabel}
        </Button>
      )}
      <CopyButton
        value={p.value}
        label={p.copyLabel}
        accessibleLabel={p.copyAria}
        scope={p.copyScope}
        class={p.copyClass ?? "quiet-button text-xs"}
        {...(p.copySuccessMessage !== undefined ? { successMessage: p.copySuccessMessage } : {})}
        {...(p.copyErrorMessage !== undefined ? { errorMessage: p.copyErrorMessage } : {})}
      />
      {p.extraActions}
    </>
  );
  return (
    <div
      class={
        p.label
          ? "grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]"
          : "flex flex-wrap items-center gap-2"
      }
    >
      {p.label ? (
        <div class="grid min-w-0 gap-2">
          <label for={inputId}>{p.label}</label>
          {field}
        </div>
      ) : (
        field
      )}
      {p.label ? <div class="flex flex-wrap items-center gap-2">{actions}</div> : actions}
    </div>
  );
};
