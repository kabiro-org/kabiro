import { createMemo, createStore, For, Show } from "solid-js";
import type { AgentEvalView } from "#domain/project-agents";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { markdownHTML } from "../../planning/editor/client";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import { formatDuration, formatScorePct, parseEvalImportText } from "./agent-detail-helpers";
import { useAgentDetailContext } from "./agent-detail-workbench-state";

const EVAL_ACTION_BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5";
const DISMISS_BTN =
  "cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink";
const FILTER_PILL_CLASS =
  "cursor-pointer rounded-pill border border-line-subtle bg-transparent px-2.5 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep";
export const STUDIO_ROW_HOVER =
  "transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]";
export const STUDIO_LIST_DIVIDER = "divide-y divide-line-subtle border-b border-line-subtle";
export const STUDIO_INLINE_BTN =
  "inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink disabled:opacity-50";

export const statusDotColor = (status: string) =>
  status === "pass" || status === "ok"
    ? "bg-[var(--color-success)]"
    : status === "fail" || status === "error"
      ? "bg-[var(--color-danger)]"
      : "bg-ink-faint";

export function EvalStatusTitle(props: { item: AgentEvalView; showInlineScore?: boolean }) {
  const label = () =>
    t(
      props.item.lastStatus === "pass"
        ? "desktop.agentsEvalsPass"
        : props.item.lastStatus === "fail"
          ? "desktop.agentsEvalsFail"
          : "desktop.agentsEvalsPending",
    );
  return (
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <span
        class={`size-2 flex-none rounded-full ${statusDotColor(props.item.lastStatus)}`}
        title={label()}
      />
      <strong class="truncate text-xs font-semibold text-ink">{props.item.name}</strong>
      <Show when={props.item.category}>
        {(cat) => (
          <span class="rounded-pill border border-line-subtle bg-card px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
            {cat()}
          </span>
        )}
      </Show>
      <Show when={(props.item.followUps?.length ?? 0) > 0}>
        <span class="rounded-pill bg-code px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
          {1 + (props.item.followUps?.length ?? 0)} turns
        </span>
      </Show>
      <Show when={props.showInlineScore && props.item.lastScore !== null}>
        <span class="font-mono text-[11px] tabular-nums text-ink-muted">
          {formatScorePct(props.item.lastScore)}
        </span>
      </Show>
      <Show when={props.showInlineScore && props.item.lastDurationMs !== null}>
        <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
          · {formatDuration(props.item.lastDurationMs ?? 0)}
        </span>
      </Show>
    </div>
  );
}

function summarizeChecks(item: AgentEvalView): string[] {
  const c = item.checks;
  if (!c) return [];
  const pills: string[] = [];
  if (c.expectedTools?.length) pills.push(`tools: ${c.expectedTools.join(", ")}`);
  if (c.anyOfTools?.length) pills.push(`any tool: ${c.anyOfTools.join(" | ")}`);
  if (c.forbiddenTools?.length) pills.push(`no tool: ${c.forbiddenTools.join(", ")}`);
  if (c.minSources !== undefined) pills.push(`≥ ${c.minSources} src`);
  if (c.maxLatencyMs !== undefined) pills.push(`≤ ${formatDuration(c.maxLatencyMs)}`);
  if (c.expectBlocked) pills.push("guardrail block");
  if (c.mustMatch?.length || c.mustMatchAny?.length) pills.push("pattern match");
  return pills;
}

export function AgentStudioEvalsPane() {
  const ctx = useAgentDetailContext();
  const wb = () => ctx.wb;
  const agent = () => ctx.detail.agent;
  const evals = () => ctx.agentEvals();
  const canEditEvals = () => Boolean(agent().evalsPath && ctx.detail.canContribute);
  const [ui, setUi] = createStore({
    categoryFilter: "all",
    searchQuery: "",
    expandedEvalKey: null as string | null,
    mode: "none" as "none" | "form" | "import",
    category: "",
    name: "",
    prompt: "",
    expected: "",
    importText: "",
    importing: false,
    importProgress: null as { done: number; total: number } | null,
    importError: "",
  });
  let importFileInput: HTMLInputElement | undefined;

  const categories = createMemo(() =>
    [...new Set(evals().flatMap((e) => (e.category ? [e.category] : [])))].sort(),
  );
  const filteredEvals = createMemo(() => {
    const q = ui.searchQuery.trim().toLowerCase();
    return evals().filter(
      (item) =>
        (ui.categoryFilter === "all" || item.category === ui.categoryFilter) &&
        (!q ||
          item.name.toLowerCase().includes(q) ||
          item.prompt.toLowerCase().includes(q) ||
          (item.category ?? "").toLowerCase().includes(q)),
    );
  });
  const parsedImport = createMemo(() =>
    ui.importText.trim() ? parseEvalImportText(ui.importText.trim()) : null,
  );
  const importProgressText = () =>
    ui.importProgress
      ? t("desktop.agentsEvalsImportProgress", {
          done: ui.importProgress.done,
          total: ui.importProgress.total,
        })
      : null;
  const openImportPanel = () =>
    setUi((s) => {
      s.mode = "import";
      s.importError = "";
    });

  async function submitNewEval(event: Event) {
    event.preventDefault();
    const [name, prompt, expected] = [ui.name.trim(), ui.prompt.trim(), ui.expected.trim()];
    if (!name || !prompt || !expected) return;
    const category = ui.category.trim() || undefined;
    if (await wb().upsertEval({ ...(category ? { category } : {}), name, prompt, expected })) {
      setUi((s) => {
        s.category = "";
        s.name = "";
        s.prompt = "";
        s.expected = "";
        s.mode = "none";
      });
    }
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    setUi((s) => {
      s.importError = "";
    });
    try {
      const text = await file.text();
      setUi((s) => {
        s.importText = text;
      });
    } catch {
      setUi((s) => {
        s.importError = "Failed to read file.";
      });
    } finally {
      if (importFileInput) importFileInput.value = "";
    }
  }

  async function submitBatchImport(event: Event) {
    event.preventDefault();
    if (ui.importing) return;
    const parsed = parseEvalImportText(ui.importText);
    if (!parsed.ok) {
      setUi((s) => {
        s.importError = parsed.error;
      });
      return;
    }
    setUi((s) => {
      s.importing = true;
      s.importError = "";
      s.importProgress = { done: 0, total: parsed.cases.length };
    });
    try {
      const outcome = await wb().importEvalBatch(parsed.cases, (done, total) =>
        setUi((s) => {
          s.importProgress = { done, total };
        }),
      );
      setUi((s) => {
        if (outcome.failed > 0) {
          const prefix = `${outcome.created}/${parsed.cases.length} imported`;
          s.importError = outcome.error ? `${prefix}: ${outcome.error}` : `${prefix}.`;
        } else {
          s.importText = "";
          s.mode = "none";
        }
      });
    } finally {
      setUi((s) => {
        s.importing = false;
        s.importProgress = null;
      });
    }
  }

  const busy = () => wb().runningEvals() || wb().runningRepoSuite();

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/45 px-5 py-2">
        <span class="text-xs text-ink-muted">
          {evals().filter((e) => e.lastStatus === "pass").length}/{evals().length}{" "}
          {t("desktop.agentsEvalsPass")}
        </span>
        <div class="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            class="quiet-button h-7.5 px-2.5 text-xs"
            disabled={busy()}
            onClick={ctx.onGenerateEvals}
          >
            <Icon name="agent" />
            <span>{t("desktop.agentsEvalsGenerate")}</span>
          </Button>
          <Show when={Boolean(agent().evalCommand?.length)}>
            <Button
              type="button"
              class="quiet-button h-7.5 px-2.5 text-xs"
              disabled={busy() || !ctx.detail.workspaceAwake}
              title={
                ctx.detail.workspaceAwake
                  ? agent().evalCommand?.join(" ")
                  : t("desktop.agentsEvalRepoSuiteNeedsWorkspace")
              }
              onClick={() => void wb().runRepoEvalSuite()}
            >
              <Icon name="play" />
              <span>
                {wb().runningRepoSuite()
                  ? t("desktop.agentsEvalsRunning")
                  : t("desktop.agentsEvalRunRepoSuite")}
              </span>
            </Button>
          </Show>
          <Button
            type="button"
            class="primary-button h-7.5 px-3 text-xs"
            disabled={busy() || evals().length === 0}
            onClick={() => void wb().runEvals()}
          >
            <Icon name="play" />
            <span>
              {t(wb().runningEvals() ? "desktop.agentsEvalsRunning" : "desktop.agentsEvalsRunAll")}
            </span>
          </Button>
        </div>
      </div>

      <Show when={categories().length > 0 || evals().length > 5}>
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/25 px-5 py-2">
          <div class="flex flex-wrap items-center gap-1.5">
            <Show when={categories().length > 0}>
              <button
                type="button"
                data-active={ui.categoryFilter === "all" ? "true" : "false"}
                class={FILTER_PILL_CLASS}
                onClick={() =>
                  setUi((s) => {
                    s.categoryFilter = "all";
                  })
                }
              >
                {t("common.all")} ({evals().length})
              </button>
              <For each={categories()}>
                {(cat) => (
                  <button
                    type="button"
                    data-active={ui.categoryFilter === cat ? "true" : "false"}
                    class={FILTER_PILL_CLASS}
                    onClick={() =>
                      setUi((s) => {
                        s.categoryFilter = cat;
                      })
                    }
                  >
                    {cat} ({evals().filter((e) => e.category === cat).length})
                  </button>
                )}
              </For>
            </Show>
          </div>
          <Show when={evals().length > 5}>
            <Input
              class="h-7 w-52 text-xs"
              placeholder={t("desktop.agentsEvalsSearchPlaceholder")}
              value={ui.searchQuery}
              onValueChange={(v) =>
                setUi((s) => {
                  s.searchQuery = v;
                })
              }
            />
          </Show>
        </div>
      </Show>

      <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div class="grid gap-4">
          <Show
            when={filteredEvals().length > 0}
            fallback={
              <p class="m-0 py-6 text-center text-xs text-ink-muted">
                {t("desktop.agentsEvalsEmpty")}
              </p>
            }
          >
            <div class={STUDIO_LIST_DIVIDER}>
              <For each={filteredEvals()}>
                {(item) => {
                  const checkPills = summarizeChecks(item);
                  const isExpanded = () => ui.expandedEvalKey === item.evalKey;
                  const hasOutputDetails = () =>
                    Boolean(item.lastOutput || item.lastTools.length > 0);
                  return (
                    <article class={`grid gap-1.5 px-1.5 py-3 ${STUDIO_ROW_HOVER}`}>
                      <div class="flex items-center justify-between gap-2">
                        <EvalStatusTitle item={item} showInlineScore />
                        <div class="flex flex-none items-center gap-1">
                          <Show when={hasOutputDetails()}>
                            <button
                              type="button"
                              class={STUDIO_INLINE_BTN}
                              onClick={() =>
                                setUi((s) => {
                                  s.expandedEvalKey =
                                    s.expandedEvalKey === item.evalKey ? null : item.evalKey;
                                })
                              }
                            >
                              {isExpanded()
                                ? t("desktop.agentsEvalHideOutput")
                                : t("desktop.agentsEvalShowOutput")}
                            </button>
                          </Show>
                          <button
                            type="button"
                            class={STUDIO_INLINE_BTN}
                            disabled={busy()}
                            onClick={() => void wb().runEvals(item.evalKey)}
                          >
                            {t("desktop.agentsEvalsRunOne")}
                          </button>
                          <Show when={canEditEvals()}>
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                              aria-label={t("common.removeNamed", { name: item.name })}
                              onClick={() => void wb().removeEval(item.evalKey)}
                            >
                              ×
                            </button>
                          </Show>
                        </div>
                      </div>
                      <p class="m-0 pl-4 text-xs text-ink-soft">
                        <strong class="font-medium text-ink">
                          {t("desktop.agentsEvalsPromptLabel")}:
                        </strong>{" "}
                        {item.prompt}
                        <Show when={(item.followUps?.length ?? 0) > 0}>
                          <span class="text-ink-muted"> → {item.followUps?.join(" → ")}</span>
                        </Show>
                      </p>
                      <p class="m-0 pl-4 text-xs text-ink-muted">
                        <strong class="font-medium text-ink-soft">
                          {t("desktop.agentsEvalsExpectedLabel")}:
                        </strong>{" "}
                        {item.expected}
                      </p>
                      <Show when={checkPills.length > 0}>
                        <div class="flex flex-wrap items-center gap-1 pl-4">
                          <For each={checkPills}>
                            {(pill) => (
                              <span class="rounded-pill border border-line-subtle bg-window px-2 py-0.5 font-mono text-[10px] text-ink-muted">
                                {pill}
                              </span>
                            )}
                          </For>
                        </div>
                      </Show>
                      <Show when={item.lastReason}>
                        {(reason) => (
                          <p class="m-0 pl-4 font-mono text-[11px] text-ink-muted">{reason()}</p>
                        )}
                      </Show>
                      <Show when={isExpanded() && hasOutputDetails()}>
                        <div class="mt-1 ml-4 grid gap-2 rounded-md border border-line-subtle bg-window/80 p-3">
                          <Show when={item.lastTools.length > 0}>
                            <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span class="font-semibold text-ink-faint uppercase">
                                {t("desktop.agentsToolsTitle")}:
                              </span>
                              <For each={item.lastTools}>
                                {(tool) => (
                                  <span class="rounded-pill bg-code px-2 py-0.5 font-mono text-[10.5px] text-ink">
                                    {tool}
                                  </span>
                                )}
                              </For>
                            </div>
                          </Show>
                          <Show when={item.lastOutput}>
                            {(output) => (
                              <div class="grid gap-1">
                                <span class="text-[10.5px] font-semibold text-ink-faint uppercase">
                                  {t("desktop.agentsStepOutputLabel")}
                                </span>
                                <div
                                  class={`${MARKDOWN_BODY_CLASS} max-h-56 overflow-y-auto rounded-xs bg-card/70 p-2.5 text-xs text-ink`}
                                  innerHTML={markdownHTML(output())}
                                />
                              </div>
                            )}
                          </Show>
                        </div>
                      </Show>
                    </article>
                  );
                }}
              </For>
            </div>
          </Show>

          <Show when={canEditEvals() && evals().length > 0 && ui.mode === "none"}>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class={EVAL_ACTION_BTN}
                onClick={() =>
                  setUi((s) => {
                    s.mode = "form";
                  })
                }
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsEvalsNewToggle")}</span>
              </button>
              <button type="button" class={EVAL_ACTION_BTN} onClick={openImportPanel}>
                <Icon name="attachment" />
                <span>{t("desktop.agentsEvalsImportToggle")}</span>
              </button>
            </div>
          </Show>

          <Show when={canEditEvals() && ui.mode === "import"}>
            <form
              class="grid gap-2 border-t border-line-subtle pt-3"
              onSubmit={(e) => void submitBatchImport(e)}
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-ink">
                  {t("desktop.agentsEvalsImportTitle")}
                </span>
                <div class="flex items-center gap-1.5">
                  <input
                    ref={importFileInput}
                    type="file"
                    accept=".csv,.json,text/csv,application/json"
                    class="sr-only"
                    onChange={(e) => void handleImportFile(e.currentTarget.files?.[0])}
                  />
                  <button
                    type="button"
                    class={EVAL_ACTION_BTN}
                    disabled={ui.importing}
                    onClick={() => importFileInput?.click()}
                  >
                    <Icon name="attachment" />
                    <span>{t("desktop.agentsEvalsImportFile")}</span>
                  </button>
                  <button
                    type="button"
                    class={DISMISS_BTN}
                    aria-label={t("common.close")}
                    disabled={ui.importing}
                    onClick={() =>
                      setUi((s) => {
                        s.mode = "none";
                      })
                    }
                  >
                    ×
                  </button>
                </div>
              </div>
              <Textarea
                rows={5}
                class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2.5 font-mono text-xs leading-relaxed text-ink focus:border-line-accent focus:outline-none"
                placeholder={t("desktop.agentsEvalsImportPlaceholder")}
                value={ui.importText}
                disabled={ui.importing}
                onValueChange={(value) =>
                  setUi((s) => {
                    s.importText = value;
                    s.importError = "";
                  })
                }
              />
              <Show when={ui.importError}>
                {(err) => (
                  <p class="m-0 text-xs font-medium text-danger" role="alert">
                    {err()}
                  </p>
                )}
              </Show>
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs text-ink-muted">
                  {importProgressText() ??
                    (() => {
                      const res = parsedImport();
                      if (!res) return null;
                      return res.ok ? (
                        formatPlural(res.cases.length, {
                          one: "desktop.agentsEvalsImportReadyOne",
                          other: "desktop.agentsEvalsImportReadyOther",
                        })
                      ) : (
                        <span class="text-danger">{res.error}</span>
                      );
                    })()}
                </span>
                <Button
                  type="submit"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={ui.importing || !parsedImport()?.ok}
                >
                  {(ui.importing && importProgressText()) || t("common.import")}
                </Button>
              </div>
            </form>
          </Show>

          <Show
            when={
              canEditEvals() && ui.mode !== "import" && (ui.mode === "form" || evals().length === 0)
            }
          >
            <form
              class="grid gap-2 border-t border-line-subtle pt-3"
              onSubmit={(e) => void submitNewEval(e)}
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-ink">
                  {t("desktop.agentsEvalsAddTitle")}
                </span>
                <div class="flex items-center gap-1.5">
                  <button type="button" class={EVAL_ACTION_BTN} onClick={openImportPanel}>
                    <Icon name="attachment" />
                    <span>{t("desktop.agentsEvalsImportToggle")}</span>
                  </button>
                  <Show when={evals().length > 0}>
                    <button
                      type="button"
                      class={DISMISS_BTN}
                      onClick={() =>
                        setUi((s) => {
                          s.mode = "none";
                        })
                      }
                    >
                      ×
                    </button>
                  </Show>
                </div>
              </div>
              <div class="grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <Input
                  class="h-8 text-xs"
                  placeholder={t("desktop.agentsEvalsNamePlaceholder")}
                  value={ui.name}
                  onValueChange={(v) =>
                    setUi((s) => {
                      s.name = v;
                    })
                  }
                />
                <Input
                  class="h-8 text-xs"
                  placeholder={t("desktop.agentsEvalsCategoryPlaceholder")}
                  value={ui.category}
                  onValueChange={(v) =>
                    setUi((s) => {
                      s.category = v;
                    })
                  }
                />
              </div>
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsPromptPlaceholder")}
                value={ui.prompt}
                onValueChange={(v) =>
                  setUi((s) => {
                    s.prompt = v;
                  })
                }
              />
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsExpectedPlaceholder")}
                value={ui.expected}
                onValueChange={(v) =>
                  setUi((s) => {
                    s.expected = v;
                  })
                }
              />
              <div class="flex justify-end">
                <Button
                  type="submit"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={!ui.name.trim() || !ui.prompt.trim() || !ui.expected.trim()}
                >
                  {t("desktop.agentsEvalsAddButton")}
                </Button>
              </div>
            </form>
          </Show>
        </div>
      </div>
    </div>
  );
}
