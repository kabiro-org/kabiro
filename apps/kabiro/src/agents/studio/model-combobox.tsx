import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxCreate,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxItemText,
  ComboboxList,
  ComboboxTrigger,
} from "@ui-sdk/solid/combobox";
import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { FLOATING_SURFACE_CLASS } from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { detectModelProvider, type ModelProviderGroup } from "../models/inference-contracts";

const PROVIDERS: ReadonlyArray<{
  id: ModelProviderGroup;
  label: string;
  envHints: readonly string[];
}> = [
  {
    id: "google",
    label: "Google",
    envHints: [
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_SERVICE_ACCOUNT_JSON",
      "GOOGLE_VERTEX_PROJECT",
      "GOOGLE_CLOUD_PROJECT",
      "AI_ASSISTANT_PROJECT_ID",
    ],
  },
  { id: "openai", label: "OpenAI", envHints: ["OPENAI_API_KEY", "AZURE_OPENAI_API_KEY"] },
  { id: "anthropic", label: "Anthropic", envHints: ["ANTHROPIC_API_KEY"] },
  { id: "deepseek", label: "DeepSeek", envHints: ["DEEPSEEK_API_KEY"] },
  { id: "custom", label: "Other", envHints: [] },
];

const ITEM_CLASS =
  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-ink transition-colors data-[highlighted]:bg-code data-[selected]:bg-accent data-[selected]:text-river-deep";

const providerLabel = (id: ModelProviderGroup) =>
  id === "custom"
    ? t("desktop.agentsModelProviderOther")
    : (PROVIDERS.find((g) => g.id === id)?.label ?? t("common.model"));

export interface ModelComboboxProps {
  value: string;
  defaultModelId: string | null;
  availableModels: readonly string[];
  configuredEnvKeys?: readonly string[] | undefined;
  ariaLabel: string;
  defaultLabel: string;
  onChange: (nextModelId: string) => void;
  onOpenSettings?: (() => void) | undefined;
}

export function ModelCombobox(props: ModelComboboxProps) {
  const [open, setOpen] = createSignal(false);
  const [draftQuery, setDraftQuery] = createSignal<string | null>(null);
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({});
  const inputQuery = () => draftQuery() ?? props.value;
  const envSet = createMemo(() => new Set((props.configuredEnvKeys ?? []).map((k) => k.trim())));
  const defaultProvider = createMemo(() =>
    props.defaultModelId ? detectModelProvider(props.defaultModelId) : undefined,
  );
  const grouped = createMemo(() => {
    const q = (draftQuery() ?? "").trim().toLowerCase();
    const buckets = new Map<ModelProviderGroup, string[]>();
    for (const m of new Set([props.value, ...props.availableModels].filter(Boolean))) {
      const p = detectModelProvider(m);
      buckets.set(p, [...(buckets.get(p) ?? []), m]);
    }
    return PROVIDERS.map((meta) => {
      const items = buckets.get(meta.id) ?? [];
      const visible = q || expanded()[meta.id] ? items : items.slice(0, 6);
      return {
        meta,
        hasEnv: meta.id === defaultProvider() || meta.envHints.some((h) => envSet().has(h)),
        hiddenCount: Math.max(0, items.length - visible.length),
        visible,
      };
    }).filter((g) => g.visible.length > 0);
  });

  return (
    <Combobox
      value={props.value || null}
      open={open()}
      query={inputQuery()}
      autoHighlight
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setDraftQuery(null);
      }}
      onQueryChange={(next, details) => {
        setDraftQuery(details.reason === "input-change" ? next : null);
      }}
      onValueChange={(next, details) => {
        if (details.reason !== "input-change") setDraftQuery(null);
        props.onChange(!next || next === "__default__" ? "" : next);
      }}
    >
      <div class="flex min-h-8.5 w-full items-center gap-1.5 rounded-sm border border-line-subtle bg-card px-2.5 py-1 text-xs text-ink transition-colors focus-within:border-line-accent hover:border-line-accent">
        <span class="text-ink-faint [&_svg]:size-3.5" aria-hidden="true">
          <Icon name="search" />
        </span>
        <ComboboxInput
          aria-label={props.ariaLabel}
          placeholder={props.defaultLabel || t("desktop.agentsModelSearchPlaceholder")}
          class="min-h-0 flex-1 border-0 bg-transparent p-0 font-mono text-xs text-ink shadow-none placeholder:text-ink-muted focus:outline-none"
        />
        <ComboboxClear
          aria-label={t("common.close")}
          class="min-h-0 cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
        >
          ×
        </ComboboxClear>
        <ComboboxTrigger
          aria-label={props.ariaLabel}
          class="flex min-h-0 flex-none items-center gap-1.5 border-0 bg-transparent p-0"
        >
          <span class="rounded-pill bg-code px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
            {props.value
              ? providerLabel(detectModelProvider(props.value))
              : t("desktop.agentsModelDefaultBadge")}
          </span>
          <span class="text-[10px] text-ink-faint">▾</span>
        </ComboboxTrigger>
      </div>
      <ComboboxContent
        align="start"
        sideOffset={4}
        collisionPadding={8}
        class={`glass-popover z-50 flex w-[min(360px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line-subtle bg-card p-0 shadow-float ${FLOATING_SURFACE_CLASS}`}
      >
        <ComboboxList class="max-h-72 overflow-y-auto p-1.5">
          <ComboboxItem
            value="__default__"
            label={props.defaultLabel}
            data-selected={!props.value ? "" : undefined}
            class={ITEM_CLASS}
          >
            <ComboboxItemText class="truncate font-medium">{props.defaultLabel}</ComboboxItemText>
            <Show when={!props.value}>
              <span class="text-[11px]" aria-hidden="true">
                ✓
              </span>
            </Show>
          </ComboboxItem>
          <ComboboxCreate
            class={`${ITEM_CLASS} text-river-deep`}
            onCreate={(custom) => {
              const trimmed = custom.trim();
              setDraftQuery(null);
              props.onChange(trimmed);
              setOpen(false);
            }}
          >
            {(s) => (
              <>
                <span class="truncate font-mono">
                  {t("desktop.agentsModelUseCustom", { model: s.query.trim() })}
                </span>
                <span class="text-[10px] text-ink-faint">↵</span>
              </>
            )}
          </ComboboxCreate>
          <For each={grouped()} keyed={(g) => g.meta.id}>
            {(group) => (
              <ComboboxGroup class="mt-2 first:mt-1">
                <ComboboxGroupLabel class="flex items-center justify-between px-2.5 py-1">
                  <span class="text-[10px] font-semibold tracking-wider text-ink-faint uppercase">
                    {providerLabel(group().meta.id)}
                  </span>
                  <span class="inline-flex items-center gap-1 text-[10px] text-ink-faint">
                    <span
                      class={`size-1.5 rounded-full ${group().hasEnv ? "bg-[var(--color-success)]" : "bg-ink-faint/40"}`}
                    />
                    <span>
                      {t(
                        group().hasEnv
                          ? "desktop.agentsModelEnvReady"
                          : "desktop.agentsModelEnvMissing",
                      )}
                    </span>
                  </span>
                </ComboboxGroupLabel>
                <For each={group().visible} keyed={(id) => id}>
                  {(modelId) => (
                    <ComboboxItem
                      value={modelId()}
                      label={modelId()}
                      keywords={[providerLabel(group().meta.id)]}
                      class={`${ITEM_CLASS} font-mono`}
                    >
                      <ComboboxItemText class="truncate">{modelId()}</ComboboxItemText>
                      <ComboboxItemIndicator class="text-[11px]">✓</ComboboxItemIndicator>
                    </ComboboxItem>
                  )}
                </For>
                <Show when={group().hiddenCount > 0}>
                  <button
                    type="button"
                    class="w-full cursor-pointer rounded-lg border-0 bg-transparent px-2.5 py-1 text-left text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
                    onClick={() => setExpanded((prev) => ({ ...prev, [group().meta.id]: true }))}
                  >
                    {t("desktop.agentsModelShowMore", {
                      count: group().hiddenCount,
                      provider: providerLabel(group().meta.id),
                    })}
                  </button>
                </Show>
              </ComboboxGroup>
            )}
          </For>
        </ComboboxList>
        <Show when={props.onOpenSettings}>
          <div class="flex items-center justify-between border-t border-line-subtle px-3 py-1.5">
            <span class="text-[10.5px] text-ink-faint">{t("desktop.agentsModelSettingsHint")}</span>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-river-deep hover:underline"
              onClick={() => {
                setOpen(false);
                props.onOpenSettings?.();
              }}
            >
              {t("desktop.shortcutOpenSettings")} →
            </button>
          </div>
        </Show>
      </ComboboxContent>
    </Combobox>
  );
}
