import { createMemo, createSignal, For, Show } from "solid-js";
import type { ProjectAgentEvalView } from "#domain/project-agents";
import { formatPlural, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Button } from "../../app/ui/button";
import { Input, Textarea } from "../../app/ui/input";
import type { useAgentWorkbenchState } from "./agent-detail-workbench-state";
import { parseEvalImportText } from "./format";

const EVAL_ACTION_BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5";

export function evalStatusIndicator(status: string) {
  if (status === "pass")
    return { dot: "bg-[var(--color-success)]", label: t("desktop.agentsEvalsPass") };
  if (status === "fail")
    return { dot: "bg-[var(--color-danger)]", label: t("desktop.agentsEvalsFail") };
  return { dot: "bg-ink-faint", label: t("desktop.agentsEvalsPending") };
}

export function AgentStudioEvalsPane(props: {
  evals: readonly ProjectAgentEvalView[];
  canManage: boolean;
  wb: ReturnType<typeof useAgentWorkbenchState>;
}) {
  const wb = () => props.wb;
  const [importOpen, setImportOpen] = createSignal(false);
  const [importText, setImportText] = createSignal("");
  const [importing, setImporting] = createSignal(false);
  const [importProgress, setImportProgress] = createSignal<{ done: number; total: number } | null>(
    null,
  );
  const [importError, setImportError] = createSignal("");

  let importFileInput: HTMLInputElement | undefined;

  const parsedImport = createMemo(() => {
    const raw = importText().trim();
    return raw ? parseEvalImportText(raw) : null;
  });

  function openImportPanel() {
    wb().setEvalFormOpen(false);
    setImportError("");
    setImportOpen(true);
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    setImportError("");
    try {
      setImportText(await file.text());
    } catch {
      setImportError("Failed to read file.");
    } finally {
      if (importFileInput) importFileInput.value = "";
    }
  }

  async function submitBatchImport(event: Event) {
    event.preventDefault();
    if (importing()) return;
    const parsed = parseEvalImportText(importText());
    if (!parsed.ok) {
      setImportError(parsed.error);
      return;
    }
    setImporting(true);
    setImportError("");
    setImportProgress({ done: 0, total: parsed.cases.length });
    try {
      const outcome = await wb().importEvalBatch(parsed.cases, (done, total) => {
        setImportProgress({ done, total });
      });
      if (outcome.failed > 0) {
        setImportError(
          outcome.error
            ? `${outcome.created}/${parsed.cases.length} imported: ${outcome.error}`
            : `${outcome.created}/${parsed.cases.length} imported.`,
        );
      } else {
        setImportText("");
        setImportOpen(false);
      }
    } finally {
      setImporting(false);
      setImportProgress(null);
    }
  }
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/50 px-5 py-2.5">
        <span class="text-xs text-ink-muted">
          {props.evals.filter((e) => e.lastStatus === "pass").length}/{props.evals.length}{" "}
          {t("desktop.agentsEvalsPass")}
        </span>
        <div class="flex items-center gap-2">
          <Button
            type="button"
            class="quiet-button h-7.5 px-2.5 text-xs"
            disabled={wb().generatingEvals() || wb().runningEvals()}
            onClick={() => void wb().generateEvals()}
          >
            <Icon name="agent" />
            <span>
              {wb().generatingEvals()
                ? t("desktop.agentsEvalsGenerating")
                : t("desktop.agentsEvalsGenerate")}
            </span>
          </Button>
          <Button
            type="button"
            class="primary-button h-7.5 px-3 text-xs"
            disabled={wb().runningEvals() || props.evals.length === 0}
            onClick={() => void wb().runEvals()}
          >
            <Icon name="play" />
            <span>
              {wb().runningEvals()
                ? t("desktop.agentsEvalsRunning")
                : t("desktop.agentsEvalsRunAll")}
            </span>
          </Button>
        </div>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div class="grid gap-4">
          <Show
            when={props.evals.length > 0}
            fallback={
              <p class="m-0 py-6 text-center text-xs text-ink-muted">
                {t("desktop.agentsEvalsEmpty")}
              </p>
            }
          >
            <div class="divide-y divide-line-subtle border-b border-line-subtle">
              <For each={props.evals}>
                {(item) => (
                  <article class="grid gap-1.5 px-1.5 py-3 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]">
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex min-w-0 flex-wrap items-center gap-2">
                        <span
                          class={`size-2 flex-none rounded-full ${evalStatusIndicator(item.lastStatus).dot}`}
                          title={evalStatusIndicator(item.lastStatus).label}
                        />
                        <strong class="truncate text-xs font-semibold text-ink">{item.name}</strong>
                        <Show when={item.lastScore !== null}>
                          <span class="font-mono text-[11px] tabular-nums text-ink-muted">
                            {Math.round((item.lastScore ?? 0) * 100)}%
                          </span>
                        </Show>
                      </div>
                      <Show when={props.canManage}>
                        <div class="flex flex-none items-center gap-1">
                          <button
                            type="button"
                            class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-0.5 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink disabled:opacity-50"
                            disabled={wb().runningEvals()}
                            onClick={() => void wb().runEvals(item.id)}
                          >
                            {t("desktop.agentsEvalsRunOne")}
                          </button>
                          <button
                            type="button"
                            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                            aria-label={`Delete ${item.name}`}
                            onClick={() => void wb().removeEval(item.id)}
                          >
                            ×
                          </button>
                        </div>
                      </Show>
                    </div>
                    <p class="m-0 pl-4 text-xs text-ink-soft">
                      <strong class="font-medium text-ink">
                        {t("desktop.agentsEvalsPromptLabel")}:
                      </strong>{" "}
                      {item.prompt}
                    </p>
                    <p class="m-0 pl-4 text-xs text-ink-muted">
                      <strong class="font-medium text-ink-soft">
                        {t("desktop.agentsEvalsExpectedLabel")}:
                      </strong>{" "}
                      {item.expected}
                    </p>
                    <Show when={item.lastReason}>
                      {(reason) => (
                        <p class="m-0 pl-4 font-mono text-[11px] text-ink-muted">{reason()}</p>
                      )}
                    </Show>
                  </article>
                )}
              </For>
            </div>
          </Show>

          <Show when={props.evals.length > 0 && !wb().evalFormOpen() && !importOpen()}>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class={EVAL_ACTION_BTN}
                onClick={() => {
                  setImportOpen(false);
                  wb().setEvalFormOpen(true);
                }}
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

          <Show when={importOpen()}>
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
                    disabled={importing()}
                    onClick={() => importFileInput?.click()}
                  >
                    <Icon name="attachment" />
                    <span>{t("desktop.agentsEvalsImportFile")}</span>
                  </button>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                    aria-label="Close import"
                    disabled={importing()}
                    onClick={() => setImportOpen(false)}
                  >
                    ×
                  </button>
                </div>
              </div>

              <Textarea
                rows={5}
                class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2.5 font-mono text-xs leading-relaxed text-ink focus:border-line-accent focus:outline-none"
                placeholder={t("desktop.agentsEvalsImportPlaceholder")}
                value={importText()}
                disabled={importing()}
                onValueChange={(value) => {
                  setImportText(value);
                  setImportError("");
                }}
              />

              <Show when={importError()}>
                {(err) => (
                  <p class="m-0 text-xs font-medium text-danger" role="alert">
                    {err()}
                  </p>
                )}
              </Show>

              <div class="flex items-center justify-between gap-2">
                <span class="text-xs text-ink-muted">
                  {(() => {
                    const prog = importProgress();
                    if (prog)
                      return t("desktop.agentsEvalsImportProgress", {
                        done: prog.done,
                        total: prog.total,
                      });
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
                  disabled={importing() || !parsedImport()?.ok}
                >
                  {importing() && importProgress()
                    ? t("desktop.agentsEvalsImportProgress", {
                        done: importProgress()?.done ?? 0,
                        total: importProgress()?.total ?? 0,
                      })
                    : t("desktop.agentsEvalsImportSubmit")}
                </Button>
              </div>
            </form>
          </Show>

          <Show when={!importOpen() && (wb().evalFormOpen() || props.evals.length === 0)}>
            <form
              class="grid gap-2 border-t border-line-subtle pt-3"
              onSubmit={(e) => void wb().addEval(e)}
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
                  <Show when={props.evals.length > 0}>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                      onClick={() => wb().setEvalFormOpen(false)}
                    >
                      ×
                    </button>
                  </Show>
                </div>
              </div>
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsNamePlaceholder")}
                value={wb().evalName()}
                onValueChange={wb().setEvalName}
              />
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsPromptPlaceholder")}
                value={wb().evalPrompt()}
                onValueChange={wb().setEvalPrompt}
              />
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsExpectedPlaceholder")}
                value={wb().evalExpected()}
                onValueChange={wb().setEvalExpected}
              />
              <div class="flex justify-end">
                <Button
                  type="submit"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={
                    !wb().evalName().trim() ||
                    !wb().evalPrompt().trim() ||
                    !wb().evalExpected().trim()
                  }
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
