import { createSignal, createUniqueId, For, Show } from "solid-js";
import { parseEnvironmentPaste } from "#domain/project";
import { t } from "../../app/i18n/client";
import { Input } from "../../app/ui/input";
import { EnvironmentImportPanel } from "./controls";
import { type EnvImportState, previewEnvironmentImport } from "./settings-state";
import { EnvironmentQuickAddBar } from "./variable-row";

export type SetupEnvEntry = {
  name: string;
  defaultValue: string;
  secretLike: boolean;
};

/**
 * Shared compact Environment Variables editor for Project Setup, reusing the
 * exact EnvironmentQuickAddBar, EnvironmentImportPanel, and card-list styling
 * from EnvironmentSettings so onboarding and Settings share one consistent UX.
 */
export function SetupEnvironmentEditor(props: {
  hints: readonly SetupEnvEntry[];
  values: Readonly<Record<string, string>>;
  disabled?: boolean | undefined;
  onChange(name: string, value: string): void;
  onMergeEntries(entries: readonly { name: string; value: string }[]): void;
}) {
  const importID = `setup-env-import-${createUniqueId()}`;
  const [importState, setImportState] = createSignal<EnvImportState>({ kind: "closed" });
  const [extraNames, setExtraNames] = createSignal<string[]>([]);
  const [revealed, setRevealed] = createSignal<Record<string, boolean>>({});

  const rows = () => {
    const seen = new Set<string>();
    const list: SetupEnvEntry[] = [];
    for (const h of props.hints) {
      if (seen.has(h.name)) continue;
      seen.add(h.name);
      list.push(h);
    }
    for (const name of extraNames()) {
      if (seen.has(name)) continue;
      seen.add(name);
      list.push({
        name,
        defaultValue: "",
        secretLike:
          /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE)(?:_|$)/i.test(name),
      });
    }
    return list;
  };

  const valueFor = (entry: SetupEnvEntry) =>
    Object.hasOwn(props.values, entry.name) ? (props.values[entry.name] ?? "") : entry.defaultValue;

  const filledCount = () => rows().filter((r) => valueFor(r).trim().length > 0).length;

  function applyEntries(entries: readonly { name: string; value: string }[]) {
    if (entries.length === 0) return;
    const hintNames = new Set(props.hints.map((h) => h.name));
    const added = entries.map((e) => e.name).filter((n) => !hintNames.has(n));
    if (added.length > 0) {
      setExtraNames((prev) => [...new Set([...prev, ...added])]);
    }
    props.onMergeEntries(entries);
  }

  function handlePasteEnv(text: string): boolean {
    try {
      const parsed = parseEnvironmentPaste(text);
      if (parsed.length === 0) return false;
      applyEntries(parsed);
      return true;
    } catch {
      return false;
    }
  }

  return (
    <div class="grid gap-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs text-ink-muted">
          {t("settingsCore.setupAutoProposalEnvHints")} ({rows().length} · {filledCount()} filled)
        </span>
        <button
          type="button"
          class="quiet-button text-xs"
          aria-controls={importID}
          aria-expanded={importState().kind === "open" ? "true" : "false"}
          disabled={props.disabled}
          onClick={() =>
            setImportState((cur) =>
              cur.kind === "open"
                ? { kind: "closed" }
                : { kind: "open", text: "", shown: false, result: { kind: "idle" } },
            )
          }
        >
          {t("settingsCore.envImportButton")}
        </button>
      </div>

      <EnvironmentImportPanel
        id={importID}
        open={importState().kind === "open"}
        state={
          importState().kind === "open"
            ? (importState() as Extract<EnvImportState, { kind: "open" }>)
            : undefined
        }
        canEditDraft={!props.disabled}
        onTextChange={(text) =>
          setImportState((cur) =>
            cur.kind === "open" ? { ...cur, text, result: { kind: "idle" } } : cur,
          )
        }
        onShownChange={(shown) =>
          setImportState((cur) => (cur.kind === "open" ? { ...cur, shown } : cur))
        }
        onPreview={() => setImportState((cur) => previewEnvironmentImport(cur))}
        onApply={(entries) => {
          applyEntries(entries);
          setImportState({ kind: "closed" });
        }}
        onClose={() => setImportState({ kind: "closed" })}
      />

      <fieldset
        class="environment-variable-list p-0 m-0 min-w-0 border border-line-subtle rounded-md bg-card shadow-card [&>.environment-variable+.environment-variable]:border-t [&>.environment-variable+.environment-variable]:border-line-subtle"
        aria-label={t("settingsCore.envVariablesListAria")}
      >
        <EnvironmentQuickAddBar
          disabled={Boolean(props.disabled)}
          onQuickAdd={(name, value) => applyEntries([{ name, value }])}
          onPasteEnv={handlePasteEnv}
        />
        <Show when={rows().length > 0}>
          <div class="max-h-60 overflow-auto divide-y divide-line-subtle">
            <For each={rows()} keyed={(entry) => entry.name}>
              {(entry) => {
                const isShown = () => Boolean(revealed()[entry().name]);
                return (
                  <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] items-center gap-2 px-4 py-2 text-xs">
                    <span class="truncate font-mono text-ink" title={entry().name}>
                      {entry().name}
                    </span>
                    <Input
                      type={entry().secretLike && !isShown() ? "password" : "text"}
                      autocomplete="off"
                      spellcheck={false}
                      disabled={props.disabled}
                      aria-label={t("settingsCore.envValueForAria", { name: entry().name })}
                      placeholder={
                        entry().secretLike ? "••••••••" : t("settingsCore.envValueLabel")
                      }
                      value={valueFor(entry())}
                      onValueChange={(val) => props.onChange(entry().name, val)}
                    />
                    <Show when={entry().secretLike} fallback={<span class="w-10" />}>
                      <button
                        type="button"
                        class="quiet-button px-2 py-1 text-[11px]"
                        onClick={() =>
                          setRevealed((prev) => ({
                            ...prev,
                            [entry().name]: !prev[entry().name],
                          }))
                        }
                      >
                        {isShown() ? "Hide" : "Show"}
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </fieldset>
    </div>
  );
}
