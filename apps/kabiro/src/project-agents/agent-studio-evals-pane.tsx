import { createMemo, createSignal, For, Show } from "solid-js";
import type { ProjectAgentEvalView } from "#domain/project/agents";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Input, Textarea } from "../ui/input";
import { type ParsedEvalCase, parseEvalImportText } from "./format";

export function AgentStudioEvalsPane(props: {
  evals: readonly ProjectAgentEvalView[];
  canManage: boolean;
  running: boolean;
  generating: boolean;
  formOpen: boolean;
  onFormOpenChange: (open: boolean) => void;
  evalName: string;
  onEvalNameChange: (value: string) => void;
  evalPrompt: string;
  onEvalPromptChange: (value: string) => void;
  evalExpected: string;
  onEvalExpectedChange: (value: string) => void;
  onGenerate: () => void;
  onRun: (evalID?: string) => void;
  onDelete: (evalID: string) => void;
  onSubmitAdd: (event: Event) => void;
  onImportBatch: (
    cases: readonly ParsedEvalCase[],
    onProgress: (done: number, total: number) => void,
  ) => Promise<{ created: number; failed: number; error?: string }>;
}) {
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
    if (!raw) return null;
    return parseEvalImportText(raw);
  });

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    setImportError("");
    try {
      const content = await file.text();
      setImportText(content);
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
      const outcome = await props.onImportBatch(parsed.cases, (done, total) => {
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
            disabled={props.generating || props.running}
            onClick={() => props.onGenerate()}
          >
            <Icon name="agent" />
            <span>
              {props.generating
                ? t("desktop.agentsEvalsGenerating")
                : t("desktop.agentsEvalsGenerate")}
            </span>
          </Button>
          <Button
            type="button"
            class="primary-button h-7.5 px-3 text-xs"
            disabled={props.running || props.evals.length === 0}
            onClick={() => props.onRun()}
          >
            <Icon name="play" />
            <span>
              {props.running ? t("desktop.agentsEvalsRunning") : t("desktop.agentsEvalsRunAll")}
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
            {/* Flat hairline rows matching Tests & Traces — zero nested cards */}
            <div class="divide-y divide-line-subtle border-b border-line-subtle">
              <For each={props.evals}>
                {(item) => (
                  <article class="grid gap-1.5 px-1.5 py-3 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]">
                    <div class="flex items-center justify-between gap-2">
                      <div class="flex min-w-0 flex-wrap items-center gap-2">
                        <span
                          class={`size-2 flex-none rounded-full ${
                            item.lastStatus === "pass"
                              ? "bg-[var(--color-success)]"
                              : item.lastStatus === "fail"
                                ? "bg-[var(--color-danger)]"
                                : "bg-ink-faint"
                          }`}
                          title={
                            item.lastStatus === "pass"
                              ? t("desktop.agentsEvalsPass")
                              : item.lastStatus === "fail"
                                ? t("desktop.agentsEvalsFail")
                                : t("desktop.agentsEvalsPending")
                          }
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
                            disabled={props.running}
                            onClick={() => props.onRun(item.id)}
                          >
                            {t("desktop.agentsEvalsRunOne")}
                          </button>
                          <button
                            type="button"
                            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                            aria-label={`Delete ${item.name}`}
                            onClick={() => props.onDelete(item.id)}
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

          <Show when={props.evals.length > 0 && !props.formOpen && !importOpen()}>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                onClick={() => {
                  setImportOpen(false);
                  props.onFormOpenChange(true);
                }}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsEvalsNewToggle")}</span>
              </button>
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                onClick={() => {
                  props.onFormOpenChange(false);
                  setImportError("");
                  setImportOpen(true);
                }}
              >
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
                    class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-0.5 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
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
                  <Show when={importProgress()}>
                    {(prog) =>
                      t("desktop.agentsEvalsImportProgress", {
                        done: prog().done,
                        total: prog().total,
                      })
                    }
                  </Show>
                  <Show when={!importProgress() && parsedImport()}>
                    {(res) => {
                      const current = () => res();
                      const count = () => {
                        const value = current();
                        return value.ok ? value.cases.length : 0;
                      };
                      const errText = () => {
                        const value = current();
                        return value.ok ? "" : value.error;
                      };
                      return (
                        <Show
                          when={current().ok}
                          fallback={<span class="text-danger">{errText()}</span>}
                        >
                          {formatPlural(count(), {
                            one: "desktop.agentsEvalsImportReadyOne",
                            other: "desktop.agentsEvalsImportReadyOther",
                          })}
                        </Show>
                      );
                    }}
                  </Show>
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

          <Show when={!importOpen() && (props.formOpen || props.evals.length === 0)}>
            <form
              class="grid gap-2 border-t border-line-subtle pt-3"
              onSubmit={(e) => props.onSubmitAdd(e)}
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-ink">
                  {t("desktop.agentsEvalsAddTitle")}
                </span>
                <div class="flex items-center gap-1.5">
                  <button
                    type="button"
                    class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-0.5 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                    onClick={() => {
                      props.onFormOpenChange(false);
                      setImportError("");
                      setImportOpen(true);
                    }}
                  >
                    <Icon name="attachment" />
                    <span>{t("desktop.agentsEvalsImportToggle")}</span>
                  </button>
                  <Show when={props.evals.length > 0}>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                      onClick={() => props.onFormOpenChange(false)}
                    >
                      ×
                    </button>
                  </Show>
                </div>
              </div>
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsNamePlaceholder")}
                value={props.evalName}
                onValueChange={(value) => props.onEvalNameChange(value)}
              />
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsPromptPlaceholder")}
                value={props.evalPrompt}
                onValueChange={(value) => props.onEvalPromptChange(value)}
              />
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsExpectedPlaceholder")}
                value={props.evalExpected}
                onValueChange={(value) => props.onEvalExpectedChange(value)}
              />
              <div class="flex justify-end">
                <Button
                  type="submit"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={
                    !props.evalName.trim() || !props.evalPrompt.trim() || !props.evalExpected.trim()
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
