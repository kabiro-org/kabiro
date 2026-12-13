import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import {
  type ProjectAgentEvalView,
  type ProjectAgentRunStep,
  slugifyAgentName,
} from "#domain/project-agents";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  resizeComposer,
} from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { markdownHTML } from "../../planning/editor/client";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import {
  formatDuration,
  formatScorePct,
  parseEvalImportText,
  visibleRunSteps,
} from "./agent-detail-helpers";
import type { useAgentWorkbenchState } from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { AgentVoiceOrb } from "./agent-voice-orb";
import { McpAppFrame } from "./mcp-app-frame";

const EVAL_ACTION_BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5";
const WAVEFORM_BARS = [
  "h-1.5",
  "h-3 [animation-delay:120ms]",
  "h-2 [animation-delay:240ms]",
  "h-3 [animation-delay:360ms]",
  "h-1.5 [animation-delay:480ms]",
] as const;

function evalStatusIndicator(status: string) {
  if (status === "pass")
    return { dot: "bg-[var(--color-success)]", label: t("desktop.agentsEvalsPass") };
  if (status === "fail")
    return { dot: "bg-[var(--color-danger)]", label: t("desktop.agentsEvalsFail") };
  return { dot: "bg-ink-faint", label: t("desktop.agentsEvalsPending") };
}

export function EvalStatusTitle(props: { item: ProjectAgentEvalView; showInlineScore?: boolean }) {
  const indicator = () => evalStatusIndicator(props.item.lastStatus);
  return (
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <span class={`size-2 flex-none rounded-full ${indicator().dot}`} title={indicator().label} />
      <strong class="truncate text-xs font-semibold text-ink">{props.item.name}</strong>
      <Show when={props.showInlineScore && props.item.lastScore !== null}>
        <span class="font-mono text-[11px] tabular-nums text-ink-muted">
          {formatScorePct(props.item.lastScore)}
        </span>
      </Show>
    </div>
  );
}

export function AgentStudioEvalsPane(props: {
  evals: readonly ProjectAgentEvalView[];
  canManage: boolean;
  wb: ReturnType<typeof useAgentWorkbenchState>;
  onGenerateWithOrchestrator: () => void;
}) {
  const wb = () => props.wb;
  const [evalFormOpen, setEvalFormOpen] = createSignal(false);
  const [evalName, setEvalName] = createSignal("");
  const [evalPrompt, setEvalPrompt] = createSignal("");
  const [evalExpected, setEvalExpected] = createSignal("");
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
  const importProgressText = () => {
    const prog = importProgress();
    return prog
      ? t("desktop.agentsEvalsImportProgress", { done: prog.done, total: prog.total })
      : null;
  };

  function openImportPanel() {
    setEvalFormOpen(false);
    setImportError("");
    setImportOpen(true);
  }

  async function submitNewEval(event: Event) {
    event.preventDefault();
    const name = evalName().trim();
    const prompt = evalPrompt().trim();
    const expected = evalExpected().trim();
    if (!name || !prompt || !expected) return;
    if (await wb().createEval({ name, prompt, expected })) {
      setEvalName("");
      setEvalPrompt("");
      setEvalExpected("");
      setEvalFormOpen(false);
    }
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
      const outcome = await wb().importEvalBatch(parsed.cases, (done, total) =>
        setImportProgress({ done, total }),
      );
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
            disabled={wb().runningEvals()}
            onClick={props.onGenerateWithOrchestrator}
          >
            <Icon name="agent" />
            <span>{t("desktop.agentsEvalsGenerate")}</span>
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
                      <EvalStatusTitle item={item} showInlineScore />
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

          <Show when={props.evals.length > 0 && !evalFormOpen() && !importOpen()}>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class={EVAL_ACTION_BTN}
                onClick={() => {
                  setImportOpen(false);
                  setEvalFormOpen(true);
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
                  disabled={importing() || !parsedImport()?.ok}
                >
                  {(importing() && importProgressText()) || t("common.import")}
                </Button>
              </div>
            </form>
          </Show>

          <Show when={!importOpen() && (evalFormOpen() || props.evals.length === 0)}>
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
                  <Show when={props.evals.length > 0}>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
                      onClick={() => setEvalFormOpen(false)}
                    >
                      ×
                    </button>
                  </Show>
                </div>
              </div>
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsNamePlaceholder")}
                value={evalName()}
                onValueChange={setEvalName}
              />
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsPromptPlaceholder")}
                value={evalPrompt()}
                onValueChange={setEvalPrompt}
              />
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsEvalsExpectedPlaceholder")}
                value={evalExpected()}
                onValueChange={setEvalExpected}
              />
              <div class="flex justify-end">
                <Button
                  type="submit"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={!evalName().trim() || !evalPrompt().trim() || !evalExpected().trim()}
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

export type AgentStudioChatTurn = {
  id: string;
  role: "user" | "assistant";
  content: string;
  durationMs?: number | undefined;
  tokens?: number | undefined;
  steps?: ProjectAgentRunStep[] | undefined;
  error?: string | undefined;
  comparison?:
    | {
        published: { outputText: string; durationMs: number; tokens: number | null };
        draft: { outputText: string; durationMs: number; tokens: number | null };
      }
    | undefined;
};

function ComparisonPane(props: {
  title: string;
  titleClass: string;
  data: { outputText: string; durationMs: number; tokens: number | null };
  divider?: boolean;
}) {
  return (
    <div
      class={`grid content-start gap-1.5 ${props.divider ? "border-b border-line-subtle pb-2.5 sm:border-r sm:border-b-0 sm:pr-3 sm:pb-0" : ""}`}
    >
      <div class="flex items-center justify-between gap-2 text-[11px]">
        <span class={`font-semibold ${props.titleClass}`}>{props.title}</span>
        <span class="font-mono text-[10px] tabular-nums text-ink-faint">
          {formatDuration(props.data.durationMs)}
          {props.data.tokens !== null ? ` · ${props.data.tokens} tok` : ""}
        </span>
      </div>
      <div
        class={`${MARKDOWN_BODY_CLASS} text-xs`}
        innerHTML={markdownHTML(props.data.outputText)}
      />
    </div>
  );
}

const PLAYGROUND_INPUT_SHELL_CLASS = [
  "agent-input-shell pointer-events-auto mx-auto flex w-full max-w-2xl flex-col shrink-0",
  "border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)]",
  "transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
  "has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0",
  "has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)]",
].join(" ");

function ToolStepInspectorCard(props: {
  step: ProjectAgentRunStep;
  onSendMessage: (text: string) => void;
}) {
  const hasUi = () => Boolean(props.step.uiHtml);
  const [expanded, setExpanded] = createSignal(false);
  const [showJson, setShowJson] = createSignal(false);

  const formattedOutput = () => {
    if (!props.step.structuredContent) return props.step.outputPreview ?? "";
    try {
      return JSON.stringify(props.step.structuredContent, null, 2);
    } catch {
      return props.step.outputPreview ?? "";
    }
  };
  const sections = () =>
    (
      [
        ["Input", props.step.inputPreview, "max-h-28"],
        ["Output", formattedOutput(), "max-h-48"],
      ] as const
    ).filter(([, body]) => Boolean(body));

  return (
    <div class="grid gap-1.5">
      <div class="overflow-hidden rounded-md border border-line-subtle bg-window/80">
        <div class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 font-mono text-[11px]">
          <button
            type="button"
            class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left font-semibold text-ink hover:text-river-deep"
            onClick={() => setExpanded((v) => !v)}
          >
            <span class="text-[10px] text-ink-faint">{expanded() ? "▾" : "▸"}</span>
            <span
              class={`size-1.5 flex-none rounded-full ${props.step.status === "ok" ? "bg-[var(--color-success)]" : "bg-[var(--color-danger)]"}`}
            />
            <span class="truncate">{props.step.name}</span>
            <Show when={hasUi()}>
              <span class="flex-none rounded-pill bg-accent px-1.5 py-0.5 text-[9.5px] font-medium text-river-deep">
                MCP App
              </span>
            </Show>
          </button>
          <div class="flex flex-none items-center gap-2">
            <Show when={hasUi()}>
              <button
                type="button"
                class="cursor-pointer rounded-xs border border-line-subtle bg-card px-1.5 py-0.5 font-mono text-[10px] text-ink-muted hover:text-ink"
                onClick={() => {
                  setShowJson((v) => !v);
                  if (!expanded()) setExpanded(true);
                }}
              >
                {showJson() ? "UI" : "JSON"}
              </button>
            </Show>
            <span class="text-ink-faint">{formatDuration(props.step.durationMs)}</span>
          </div>
        </div>
        <Show when={expanded()}>
          <div class="grid gap-2 border-t border-line-subtle bg-card/60 px-3 py-2 font-mono text-[11px]">
            <For each={sections()}>
              {([label, body, maxH]) => (
                <div class="grid gap-0.5">
                  <span class="text-[10px] font-semibold text-ink-faint uppercase">{label}</span>
                  <pre
                    class={`m-0 ${maxH} overflow-auto whitespace-pre-wrap break-all rounded-xs bg-window p-2 text-[11px] text-ink-soft`}
                  >
                    {body}
                  </pre>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
      <Show when={!showJson() ? props.step.uiHtml : undefined}>
        {(html) => (
          <McpAppFrame
            toolName={props.step.name}
            resourceUri={props.step.uiResourceUri}
            html={html()}
            inputPreview={props.step.inputPreview}
            structuredContent={props.step.structuredContent}
            onSendMessage={props.onSendMessage}
          />
        )}
      </Show>
    </div>
  );
}

export function AgentStudioChatPane(props: {
  agentName: string;
  hasModel: boolean;
  modelMismatch?: string | undefined;
  starterEvals: readonly ProjectAgentEvalView[];
  wb: ReturnType<typeof useAgentWorkbenchState>;
  onOpenSettings?: (() => void) | undefined;
}) {
  let chatTextarea: HTMLTextAreaElement | undefined;
  const wb = () => props.wb;
  const sendIfReady = () => {
    if (!wb().sending() && wb().chatInput().trim()) void wb().sendChat();
  };
  const sendPrompt = (text: string) => {
    wb().setChatInput(text);
    void wb().sendChat();
  };

  createEffect(
    () => wb().chatInput(),
    () => {
      if (chatTextarea) resizeComposer(chatTextarea);
    },
  );

  return (
    <div class="relative flex min-h-0 flex-1 flex-col bg-[color-mix(in_srgb,var(--color-paper-cool)_54%,transparent)]">
      <Show when={wb().liveVoiceSession()} keyed>
        {(session) => (
          <AgentVoiceOrb
            agentName={props.agentName}
            wsUrl={session.wsUrl}
            audio={session.audio}
            onAudioEvent={session.onAudioEvent}
            onTurnCommit={(turn) => wb().commitLiveVoiceTurn(turn)}
            onClose={() => wb().closeLiveVoice()}
          />
        )}
      </Show>
      <Show when={!props.hasModel || Boolean(props.modelMismatch)}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/60 px-5 py-2 text-xs text-ink">
          <span>
            {!props.hasModel
              ? t("desktop.agentsNoModelWarning")
              : t("desktop.agentsModelMismatchBanner", { model: props.modelMismatch ?? "" })}
          </span>
          <Show when={props.onOpenSettings}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent font-medium text-river-deep underline"
              onClick={() => props.onOpenSettings?.()}
            >
              {t("desktop.shortcutOpenSettings")}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={wb().replayHintVisible()}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/55 px-5 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsTraceReplayBanner")}</span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
            aria-label="Dismiss replay notice"
            onClick={() => wb().setReplayHintVisible(false)}
          >
            ×
          </button>
        </div>
      </Show>

      <div ref={wb().setChatScrollRef} class="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <Show
          when={wb().turns().length > 0}
          fallback={
            <div class="mx-auto flex max-w-md flex-col items-center gap-3.5 py-16 text-center">
              <AgentOrb seed={slugifyAgentName(props.agentName || "agent")} size={44} />
              <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-accent/55 bg-accent/55 px-2.5 py-0.5 text-[11px] font-medium text-river-deep">
                <span class="size-1.5 rounded-full bg-river-deep" />
                <span>{t("desktop.agentsPlaygroundSandboxBadge")}</span>
              </span>
              <div class="grid gap-1">
                <h2 class="m-0 font-sans text-sm font-semibold text-ink">
                  {t("desktop.agentsChatEmptyTitle", { name: props.agentName })}
                </h2>
                <p class="m-0 text-xs leading-relaxed text-ink-muted">
                  {t("desktop.agentsChatEmptyBody")}
                </p>
              </div>
              <Show when={props.starterEvals.length > 0}>
                <div class="mt-1 flex flex-wrap justify-center gap-1.5">
                  <For each={props.starterEvals.slice(0, 3)}>
                    {(sample) => (
                      <button
                        type="button"
                        class="max-w-[260px] cursor-pointer truncate rounded-pill border border-line-subtle bg-card px-3 py-1.5 text-xs text-ink-soft transition-colors hover:border-line-accent hover:text-ink"
                        onClick={() => sendPrompt(sample.prompt)}
                      >
                        {sample.prompt}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          }
        >
          <div class="mx-auto grid max-w-2xl gap-2.5">
            <For each={wb().turns()}>
              {(turn) => (
                <div
                  class={`grid gap-1 ${turn.role === "user" ? "justify-items-end" : "justify-items-start"}`}
                >
                  <div
                    class={`max-w-[90%] px-3 py-2 text-sm leading-relaxed ${
                      turn.role === "user"
                        ? "rounded-[14px_14px_4px_14px] border border-line-default bg-[color-mix(in_srgb,var(--color-ink)_7%,var(--material-card))] text-ink"
                        : "rounded-[14px_14px_14px_4px] border border-line-subtle bg-window/90 text-ink"
                    }`}
                  >
                    <Show
                      when={turn.role === "assistant"}
                      fallback={<p class="m-0 whitespace-pre-wrap">{turn.content}</p>}
                    >
                      <Show
                        when={turn.comparison}
                        fallback={
                          <>
                            <Show when={turn.content}>
                              <div
                                class={MARKDOWN_BODY_CLASS}
                                innerHTML={markdownHTML(turn.content)}
                              />
                            </Show>
                            <Show when={!turn.content && !turn.error && wb().sending()}>
                              <span class="text-xs text-ink-muted">
                                {t("desktop.agentsChatSending")}
                              </span>
                            </Show>
                          </>
                        }
                      >
                        {(cmp) => (
                          <div class="grid gap-3 sm:grid-cols-2">
                            <ComparisonPane
                              title={t("desktop.agentsChatComparePublished")}
                              titleClass="text-ink-muted"
                              data={cmp().published}
                              divider
                            />
                            <ComparisonPane
                              title={t("desktop.agentsChatCompareDraft")}
                              titleClass="text-river-deep"
                              data={cmp().draft}
                            />
                          </div>
                        )}
                      </Show>
                    </Show>
                    <Show when={turn.error}>
                      {(err) => <p class="m-0 mt-1 text-xs text-[var(--color-danger)]">{err()}</p>}
                    </Show>
                  </div>

                  <Show when={visibleRunSteps(turn.steps).length > 0}>
                    <div class="grid w-full max-w-[92%] gap-1.5">
                      <For each={visibleRunSteps(turn.steps)}>
                        {(step) => <ToolStepInspectorCard step={step} onSendMessage={sendPrompt} />}
                      </For>
                    </div>
                  </Show>

                  <Show when={turn.role === "assistant" && turn.durationMs !== undefined}>
                    <div class="flex items-center gap-2 font-mono text-[10px] text-ink-faint">
                      <span>{formatDuration(turn.durationMs ?? 0)}</span>
                      <Show when={turn.tokens !== undefined}>
                        <span>
                          · {t("desktop.agentsTracesTokensLabel", { count: turn.tokens ?? 0 })}
                        </span>
                      </Show>
                      <Show when={wb().voiceActive() && turn.content}>
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] font-medium text-ink-muted hover:text-river-deep"
                          onClick={() => void wb().speakTurnText(turn.content)}
                        >
                          · {t("desktop.agentsVoiceReplay")}
                        </button>
                      </Show>
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>

      <div class="flex-none px-4 pt-1 pb-3.5">
        <div class={PLAYGROUND_INPUT_SHELL_CLASS}>
          <form
            class={`agent-composer playground-composer ${COMPOSER_FORM_CLASS}`}
            onSubmit={(e) => {
              e.preventDefault();
              sendIfReady();
            }}
          >
            <Textarea
              ref={chatTextarea}
              rows={1}
              name="message"
              class={`${COMPOSER_TEXTAREA_CLASS} text-sm`}
              aria-label={t("desktop.agentsChatPlaceholder", { name: props.agentName })}
              placeholder={t("desktop.agentsChatPlaceholder", { name: props.agentName })}
              value={wb().chatInput()}
              onValueChange={(value) => {
                wb().setChatInput(value);
                if (chatTextarea) resizeComposer(chatTextarea);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  sendIfReady();
                }
              }}
            />
            <div class="min-w-0 self-center [grid-area:attachments]">
              <Show
                when={wb().voicePlaybackSource() !== "idle"}
                fallback={
                  <span class="block truncate text-[11px] text-ink-faint">
                    {t("desktop.agentsPlaygroundComposerHint")}
                  </span>
                }
              >
                <span class="inline-flex items-center gap-2 rounded-pill border border-river-deep/40 bg-accent py-0.5 pr-2.5 pl-1 text-[11px] font-medium text-river-deep">
                  <span
                    class="relative inline-grid size-5 flex-none animate-pulse place-items-center rounded-full bg-[radial-gradient(circle_at_30%_30%,#ffffff,var(--color-river-deep)_55%,#111_100%)] shadow-[0_0_12px_color-mix(in_srgb,var(--color-river-deep)_55%,transparent)]"
                    aria-hidden="true"
                  />
                  <span class="inline-flex h-3 items-center gap-0.5" aria-hidden="true">
                    <For each={WAVEFORM_BARS}>
                      {(bar) => (
                        <span class={`w-0.5 animate-pulse rounded-full bg-current ${bar}`} />
                      )}
                    </For>
                  </span>
                  <span>{t("desktop.agentsVoiceSourceBrowser")}</span>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent p-0 text-[10.5px] font-semibold text-river-deep underline"
                    onClick={() => wb().stopVoicePlayback()}
                  >
                    Stop
                  </button>
                </span>
              </Show>
            </div>
            <div class="composer-actions [grid-area:send] m-0 flex flex-none items-center gap-1.5 justify-self-end self-center">
              <Show when={wb().realtimeVoiceActive()}>
                <button
                  type="button"
                  disabled={
                    wb().sending() || wb().startingLiveVoice() || Boolean(wb().liveVoiceSession())
                  }
                  class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-pill border border-river-deep/45 bg-accent px-2.5 text-[11px] font-semibold text-river-deep transition-colors hover:border-river-deep hover:bg-accent/85 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => void wb().startLiveVoice()}
                >
                  <span class="size-2 rounded-full bg-river-deep" aria-hidden="true" />
                  <span>{t("desktop.agentsVoiceLiveBadge")}</span>
                </button>
              </Show>
              <VoiceInputButton
                compact
                disabled={wb().sending()}
                onTranscript={(transcript) => {
                  if (!chatTextarea) return;
                  insertDictatedText(chatTextarea, transcript);
                  wb().setChatInput(chatTextarea.value);
                  resizeComposer(chatTextarea);
                  if (wb().voiceActive() && !wb().realtimeVoiceActive() && wb().voiceAutoSend()) {
                    sendIfReady();
                  }
                }}
              />
              <button
                type="submit"
                class={COMPOSER_PRIMARY_BUTTON_CLASS}
                disabled={wb().sending() || !wb().chatInput().trim()}
                aria-label={wb().sending() ? t("desktop.agentsChatSending") : t("common.send")}
                data-tip={t("desktop.sendMessage")}
                data-tip-kbd="Enter"
              >
                <Icon name="send" />
                <span class="sr-only">
                  {wb().sending() ? t("desktop.agentsChatSending") : t("common.send")}
                </span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
