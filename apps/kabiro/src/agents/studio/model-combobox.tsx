import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { detectModelProvider, type ModelProviderGroup } from "../models/inference-contracts";

type ProviderGroupMeta = {
  id: ModelProviderGroup;
  label: string;
  envHints: readonly string[];
};

const PROVIDER_GROUPS: readonly ProviderGroupMeta[] = [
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

function providerLabel(id: ModelProviderGroup): string {
  if (id === "custom") return t("desktop.agentsModelProviderOther");
  return PROVIDER_GROUPS.find((g) => g.id === id)?.label ?? t("common.model");
}

const DEFAULT_PER_GROUP_LIMIT = 6;

export interface ModelComboboxProps {
  value: string;
  defaultModelId: string | null;
  availableModels: readonly string[];
  configuredEnvKeys?: readonly string[] | undefined;
  ariaLabel: string;
  defaultLabel: string;
  disabled?: boolean | undefined;
  onChange: (nextModelId: string) => void;
  onOpenSettings?: (() => void) | undefined;
}

export function ModelCombobox(props: ModelComboboxProps) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [expandedGroups, setExpandedGroups] = createSignal<Record<string, boolean>>({});
  let searchInputRef: HTMLInputElement | undefined;

  const envSet = createMemo(() => new Set((props.configuredEnvKeys ?? []).map((k) => k.trim())));
  const defaultProvider = createMemo(() =>
    props.defaultModelId ? detectModelProvider(props.defaultModelId) : undefined,
  );

  const normalizedQuery = () => query().trim().toLowerCase();

  const grouped = createMemo(() => {
    const q = normalizedQuery();
    const seen = new Set<string>();
    const all: string[] = [];
    if (props.value && !seen.has(props.value)) {
      seen.add(props.value);
      all.push(props.value);
    }
    for (const m of props.availableModels) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      all.push(m);
    }
    const buckets = new Map<ModelProviderGroup, string[]>();
    for (const m of all) {
      if (
        q &&
        !m.toLowerCase().includes(q) &&
        !providerLabel(detectModelProvider(m)).toLowerCase().includes(q)
      ) {
        continue;
      }
      const p = detectModelProvider(m);
      const list = buckets.get(p) ?? [];
      list.push(m);
      buckets.set(p, list);
    }
    return PROVIDER_GROUPS.map((meta) => {
      const items = buckets.get(meta.id) ?? [];
      const hasEnv =
        meta.id === defaultProvider() || meta.envHints.some((hint) => envSet().has(hint));
      const isExpanded = Boolean(q) || Boolean(expandedGroups()[meta.id]);
      const visible = isExpanded ? items : items.slice(0, DEFAULT_PER_GROUP_LIMIT);
      return {
        meta,
        hasEnv,
        total: items.length,
        hiddenCount: Math.max(0, items.length - visible.length),
        visible,
      };
    }).filter((g) => g.total > 0);
  });

  const exactMatchExists = createMemo(() => {
    const q = query().trim();
    if (!q) return true;
    return props.availableModels.some((m) => m.toLowerCase() === q.toLowerCase());
  });

  function selectModel(next: string) {
    props.onChange(next);
    setOpen(false);
    setQuery("");
  }

  const activeProviderBadge = () =>
    props.value
      ? providerLabel(detectModelProvider(props.value))
      : t("desktop.agentsModelDefaultBadge");

  return (
    <Popover
      open={open()}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          queueMicrotask(() => searchInputRef?.focus());
        } else {
          setQuery("");
        }
      }}
    >
      <PopoverTrigger
        type="button"
        disabled={Boolean(props.disabled)}
        aria-label={props.ariaLabel}
        class="flex min-h-8.5 w-full cursor-pointer items-center justify-between gap-2 rounded-sm border border-line-subtle bg-card px-2.5 py-1.5 text-left text-xs text-ink transition-colors hover:border-line-accent focus:border-line-accent focus:outline-none disabled:cursor-default disabled:opacity-75"
      >
        <span class="flex min-w-0 items-center gap-2">
          <span class="truncate font-mono text-xs text-ink">
            {props.value || props.defaultLabel}
          </span>
        </span>
        <span class="flex flex-none items-center gap-1.5">
          <span class="rounded-pill bg-code px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
            {activeProviderBadge()}
          </span>
          <span class="text-[10px] text-ink-faint">▾</span>
        </span>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        class="z-50 flex w-[min(360px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line-subtle bg-card p-0 shadow-float"
      >
        <div class="flex items-center gap-2 border-b border-line-subtle px-3 py-2">
          <span class="text-ink-faint [&_svg]:size-3.5">
            <Icon name="search" />
          </span>
          <Input
            ref={searchInputRef}
            type="text"
            class="w-full border-0 bg-transparent text-xs text-ink placeholder:text-ink-faint focus:outline-none"
            placeholder={t("desktop.agentsModelSearchPlaceholder")}
            value={query()}
            onValueChange={setQuery}
            onKeyDown={(e) => {
              if (e.key === "Enter" && query().trim()) {
                e.preventDefault();
                const first = grouped()[0]?.visible[0];
                selectModel(exactMatchExists() && first ? first : query().trim());
              }
            }}
          />
          <Show when={query().length > 0}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
              aria-label={t("common.close")}
              onClick={() => setQuery("")}
            >
              ×
            </button>
          </Show>
        </div>

        <div class="max-h-72 overflow-y-auto p-1.5">
          <Show when={!normalizedQuery()}>
            <button
              type="button"
              role="option"
              aria-selected={!props.value ? "true" : "false"}
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-ink transition-colors hover:bg-code aria-selected:bg-accent aria-selected:text-river-deep"
              onClick={() => selectModel("")}
            >
              <span class="truncate font-medium">{props.defaultLabel}</span>
              <Show when={!props.value}>
                <span class="text-[11px]">✓</span>
              </Show>
            </button>
          </Show>

          <Show when={query().trim() && !exactMatchExists()}>
            <button
              type="button"
              role="option"
              aria-selected="false"
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-river-deep transition-colors hover:bg-code"
              onClick={() => selectModel(query().trim())}
            >
              <span class="truncate font-mono">
                {t("desktop.agentsModelUseCustom", { model: query().trim() })}
              </span>
              <span class="text-[10px] text-ink-faint">↵</span>
            </button>
          </Show>

          <For each={grouped()}>
            {(group) => (
              <div class="mt-2 first:mt-1">
                <div class="flex items-center justify-between px-2.5 py-1">
                  <span class="text-[10px] font-semibold tracking-wider text-ink-faint uppercase">
                    {providerLabel(group.meta.id)}
                  </span>
                  <span class="inline-flex items-center gap-1 text-[10px] text-ink-faint">
                    <span
                      class={`size-1.5 rounded-full ${
                        group.hasEnv ? "bg-[var(--color-success)]" : "bg-ink-faint/40"
                      }`}
                    />
                    <span>
                      {group.hasEnv
                        ? t("desktop.agentsModelEnvReady")
                        : t("desktop.agentsModelEnvMissing")}
                    </span>
                  </span>
                </div>
                <For each={group.visible}>
                  {(modelId) => {
                    const selected = () => props.value === modelId;
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={selected() ? "true" : "false"}
                        class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left font-mono text-xs text-ink transition-colors hover:bg-code aria-selected:bg-accent aria-selected:text-river-deep"
                        onClick={() => selectModel(modelId)}
                      >
                        <span class="truncate">{modelId}</span>
                        <Show when={selected()}>
                          <span class="text-[11px]">✓</span>
                        </Show>
                      </button>
                    );
                  }}
                </For>
                <Show when={group.hiddenCount > 0}>
                  <button
                    type="button"
                    class="w-full cursor-pointer rounded-lg border-0 bg-transparent px-2.5 py-1 text-left text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
                    onClick={() =>
                      setExpandedGroups((prev) => ({ ...prev, [group.meta.id]: true }))
                    }
                  >
                    {t("desktop.agentsModelShowMore", {
                      count: group.hiddenCount,
                      provider: providerLabel(group.meta.id),
                    })}
                  </button>
                </Show>
              </div>
            )}
          </For>
        </div>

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
      </PopoverContent>
    </Popover>
  );
}
