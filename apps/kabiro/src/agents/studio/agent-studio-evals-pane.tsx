import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createStore, For, Show } from "solid-js";
import {
  type ProjectAgentEvalView,
  type ProjectAgentRunStep,
  slugifyAgentName,
} from "#domain/project-agents";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  resizeComposer,
} from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  AgentVoiceOrb,
  insertDictatedText,
  VoiceInputButton,
} from "../../integrations/voice/client";
import { markdownHTML } from "../../planning/editor/client";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import {
  formatDuration,
  formatScorePct,
  parseEvalImportText,
  visibleRunSteps,
} from "./agent-detail-helpers";
import { useAgentDetailContext } from "./agent-detail-workbench-state";
import { AgentOrb, resolveAgentOrbPalette } from "./agent-orb";
import {
  STUDIO_INLINE_BTN,
  STUDIO_LIST_DIVIDER,
  STUDIO_ROW_HOVER,
  statusDotColor,
} from "./agents-workspace-catalog";
import { McpAppFrame } from "./mcp-app-frame";

const EVAL_ACTION_BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5";
const DISMISS_BTN =
  "cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink";
const WAVEFORM_BARS = [
  "h-1.5",
  "h-3 [animation-delay:120ms]",
  "h-2 [animation-delay:240ms]",
  "h-3 [animation-delay:360ms]",
  "h-1.5 [animation-delay:480ms]",
] as const;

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

export function EvalStatusTitle(props: { item: ProjectAgentEvalView; showInlineScore?: boolean }) {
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
      <Show when={props.showInlineScore && props.item.lastScore !== null}>
        <span class="font-mono text-[11px] tabular-nums text-ink-muted">
          {formatScorePct(props.item.lastScore)}
        </span>
      </Show>
    </div>
  );
}

function EvalFormPanel(props: {
  title: string;
  headerActions: JSX.Element;
  onSubmit: (e: Event) => void;
  children: JSX.Element;
}) {
  return (
    <form class="grid gap-2 border-t border-line-subtle pt-3" onSubmit={props.onSubmit}>
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-semibold text-ink">{props.title}</span>
        <div class="flex items-center gap-1.5">{props.headerActions}</div>
      </div>
      {props.children}
    </form>
  );
}

const EVAL_INPUT_FIELDS = [
  ["name", "desktop.agentsEvalsNamePlaceholder"],
  ["prompt", "desktop.agentsEvalsPromptPlaceholder"],
  ["expected", "desktop.agentsEvalsExpectedPlaceholder"],
] as const;

export function AgentStudioEvalsPane() {
  const ctx = useAgentDetailContext();
  const evals = () => ctx.agentEvals();
  const [form, setForm] = createStore({
    mode: "idle" as "idle" | "new" | "import",
    name: "",
    prompt: "",
    expected: "",
    importText: "",
    importing: false,
    importProgress: null as { done: number; total: number } | null,
    importError: "",
  });
  let importFileInput: HTMLInputElement | undefined;
  const patchForm = (u: Partial<typeof form>) => setForm((s) => void Object.assign(s, u));
  const parsedImport = createMemo(() => {
    const raw = form.importText.trim();
    return raw ? parseEvalImportText(raw) : null;
  });
  const importProgressText = () =>
    form.importProgress ? t("desktop.agentsEvalsImportProgress", form.importProgress) : null;

  async function submitNewEval(event: Event) {
    event.preventDefault();
    const [name, prompt, expected] = [form.name.trim(), form.prompt.trim(), form.expected.trim()];
    if (!name || !prompt || !expected) return;
    if (await ctx.wb.createEval({ name, prompt, expected })) {
      patchForm({ name: "", prompt: "", expected: "", mode: "idle" });
    }
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    patchForm({ importError: "" });
    try {
      patchForm({ importText: await file.text() });
    } catch {
      patchForm({ importError: "Failed to read file." });
    } finally {
      if (importFileInput) importFileInput.value = "";
    }
  }

  async function submitBatchImport(event: Event) {
    event.preventDefault();
    if (form.importing) return;
    const parsed = parseEvalImportText(form.importText);
    if (!parsed.ok) return patchForm({ importError: parsed.error });
    patchForm({
      importing: true,
      importError: "",
      importProgress: { done: 0, total: parsed.cases.length },
    });
    try {
      const outcome = await ctx.wb.importEvalBatch(parsed.cases, (done, total) =>
        patchForm({ importProgress: { done, total } }),
      );
      if (outcome.failed > 0) {
        const prefix = `${outcome.created}/${parsed.cases.length} imported`;
        patchForm({ importError: outcome.error ? `${prefix}: ${outcome.error}` : `${prefix}.` });
      } else patchForm({ importText: "", mode: "idle" });
    } finally {
      patchForm({ importing: false, importProgress: null });
    }
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/50 px-5 py-2.5">
        <span class="text-xs text-ink-muted">
          {evals().filter((e) => e.lastStatus === "pass").length}/{evals().length}{" "}
          {t("desktop.agentsEvalsPass")}
        </span>
        <div class="flex items-center gap-2">
          <Button
            type="button"
            class="quiet-button h-7.5 px-2.5 text-xs"
            disabled={ctx.wb.state.runningEvals}
            onClick={ctx.onGenerateEvals}
          >
            <Icon name="agent" />
            <span>{t("desktop.agentsEvalsGenerate")}</span>
          </Button>
          <Button
            type="button"
            class="primary-button h-7.5 px-3 text-xs"
            disabled={ctx.wb.state.runningEvals || evals().length === 0}
            onClick={() => void ctx.wb.runEvals()}
          >
            <Icon name="play" />
            <span>
              {t(
                ctx.wb.state.runningEvals
                  ? "desktop.agentsEvalsRunning"
                  : "desktop.agentsEvalsRunAll",
              )}
            </span>
          </Button>
        </div>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div class="grid gap-4">
          <Show
            when={evals().length > 0}
            fallback={
              <p class="m-0 py-6 text-center text-xs text-ink-muted">
                {t("desktop.agentsEvalsEmpty")}
              </p>
            }
          >
            <div class={STUDIO_LIST_DIVIDER}>
              <For each={evals()}>
                {(item) => (
                  <article class={`grid gap-1.5 px-1.5 py-3 ${STUDIO_ROW_HOVER}`}>
                    <div class="flex items-center justify-between gap-2">
                      <EvalStatusTitle item={item} showInlineScore />
                      <Show when={Boolean(ctx.detail.agent)}>
                        <div class="flex flex-none items-center gap-1">
                          <button
                            type="button"
                            class={STUDIO_INLINE_BTN}
                            disabled={ctx.wb.state.runningEvals}
                            onClick={() => void ctx.wb.runEvals(item.id)}
                          >
                            {t("desktop.agentsEvalsRunOne")}
                          </button>
                          <button
                            type="button"
                            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                            aria-label={`Delete ${item.name}`}
                            onClick={() => void ctx.wb.removeEval(item.id)}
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

          <Show when={evals().length > 0 && form.mode === "idle"}>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class={EVAL_ACTION_BTN}
                onClick={() => patchForm({ mode: "new" })}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsEvalsNewToggle")}</span>
              </button>
              <button
                type="button"
                class={EVAL_ACTION_BTN}
                onClick={() => patchForm({ importError: "", mode: "import" })}
              >
                <Icon name="attachment" />
                <span>{t("desktop.agentsEvalsImportToggle")}</span>
              </button>
            </div>
          </Show>

          <Show when={form.mode === "import"}>
            <EvalFormPanel
              title={t("desktop.agentsEvalsImportTitle")}
              onSubmit={(e) => void submitBatchImport(e)}
              headerActions={
                <>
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
                    disabled={form.importing}
                    onClick={() => importFileInput?.click()}
                  >
                    <Icon name="attachment" />
                    <span>{t("desktop.agentsEvalsImportFile")}</span>
                  </button>
                  <button
                    type="button"
                    class={DISMISS_BTN}
                    aria-label="Close import"
                    disabled={form.importing}
                    onClick={() => patchForm({ mode: "idle" })}
                  >
                    ×
                  </button>
                </>
              }
            >
              <Textarea
                rows={5}
                class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2.5 font-mono text-xs leading-relaxed text-ink focus:border-line-accent focus:outline-none"
                placeholder={t("desktop.agentsEvalsImportPlaceholder")}
                value={form.importText}
                disabled={form.importing}
                onValueChange={(importText) => patchForm({ importText, importError: "" })}
              />
              <Show when={form.importError}>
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
                  disabled={form.importing || !parsedImport()?.ok}
                >
                  {(form.importing && importProgressText()) || t("common.import")}
                </Button>
              </div>
            </EvalFormPanel>
          </Show>

          <Show when={form.mode !== "import" && (form.mode === "new" || evals().length === 0)}>
            <EvalFormPanel
              title={t("desktop.agentsEvalsAddTitle")}
              onSubmit={(e) => void submitNewEval(e)}
              headerActions={
                <>
                  <button
                    type="button"
                    class={EVAL_ACTION_BTN}
                    onClick={() => patchForm({ importError: "", mode: "import" })}
                  >
                    <Icon name="attachment" />
                    <span>{t("desktop.agentsEvalsImportToggle")}</span>
                  </button>
                  <Show when={evals().length > 0}>
                    <button
                      type="button"
                      class={DISMISS_BTN}
                      onClick={() => patchForm({ mode: "idle" })}
                    >
                      ×
                    </button>
                  </Show>
                </>
              }
            >
              <For each={EVAL_INPUT_FIELDS}>
                {([field, placeholderKey]) => (
                  <Input
                    class="h-8 text-xs"
                    placeholder={t(placeholderKey)}
                    value={form[field]}
                    onValueChange={(value) => patchForm({ [field]: value })}
                  />
                )}
              </For>
              <div class="flex justify-end">
                <Button
                  type="submit"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={!form.name.trim() || !form.prompt.trim() || !form.expected.trim()}
                >
                  {t("desktop.agentsEvalsAddButton")}
                </Button>
              </div>
            </EvalFormPanel>
          </Show>
        </div>
      </div>
    </div>
  );
}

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

function ToolStepInspectorCard(props: {
  step: ProjectAgentRunStep;
  onSendMessage: (text: string) => void;
}) {
  const hasUi = () => Boolean(props.step.uiHtml);
  const [expanded, setExpanded] = createSignal(false);
  const [showJson, setShowJson] = createSignal(false);
  const formattedOutput = createMemo(() => {
    if (!props.step.structuredContent) return props.step.outputPreview ?? "";
    try {
      return JSON.stringify(props.step.structuredContent, null, 2);
    } catch {
      return props.step.outputPreview ?? "";
    }
  });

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
            <span class={`size-1.5 flex-none rounded-full ${statusDotColor(props.step.status)}`} />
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
            <Show when={props.step.inputPreview}>
              {(input) => (
                <div class="grid gap-0.5">
                  <span class="text-[10px] font-semibold text-ink-faint uppercase">Input</span>
                  <pre class="m-0 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-xs bg-window p-2 text-[11px] text-ink-soft">
                    {input()}
                  </pre>
                </div>
              )}
            </Show>
            <Show when={formattedOutput()}>
              {(output) => (
                <div class="grid gap-0.5">
                  <span class="text-[10px] font-semibold text-ink-faint uppercase">Output</span>
                  <pre class="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-xs bg-window p-2 text-[11px] text-ink-soft">
                    {output()}
                  </pre>
                </div>
              )}
            </Show>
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

export function AgentStudioChatPane() {
  const ctx = useAgentDetailContext();
  let chatTextarea: HTMLTextAreaElement | undefined;
  const agentName = () => ctx.draft.state.name || t("desktop.agentsUntitled");
  const hasModel = () => Boolean(ctx.detail.snapshot.defaultModelId || ctx.draft.state.modelId);
  const syncTextareaHeight = () =>
    queueMicrotask(() => chatTextarea && resizeComposer(chatTextarea));
  const sendIfReady = () => {
    if (!ctx.wb.state.sending && ctx.wb.state.chatInput.trim()) {
      void ctx.wb.sendChat();
      syncTextareaHeight();
    }
  };
  const sendPrompt = (text: string) => {
    ctx.wb.patch({ chatInput: text });
    void ctx.wb.sendChat(undefined, text);
    syncTextareaHeight();
  };

  return (
    <div class="relative flex min-h-0 flex-1 flex-col bg-[color-mix(in_srgb,var(--color-paper-cool)_54%,transparent)]">
      <Show when={ctx.wb.liveVoiceSession()} keyed>
        {(session) => (
          <AgentVoiceOrb
            agentName={agentName()}
            palette={resolveAgentOrbPalette(slugifyAgentName(agentName() || "agent"))}
            wsUrl={session.wsUrl}
            audio={session.audio}
            onAudioEvent={session.onAudioEvent}
            onTurnCommit={(turn) => ctx.wb.commitLiveVoiceTurn(turn)}
            onClose={() => ctx.wb.closeLiveVoice()}
          />
        )}
      </Show>
      <Show when={!hasModel() || Boolean(ctx.modelMismatch())}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/60 px-5 py-2 text-xs text-ink">
          <span>
            {!hasModel()
              ? t("desktop.agentsNoModelWarning")
              : t("desktop.agentsModelMismatchBanner", { model: ctx.modelMismatch() ?? "" })}
          </span>
          <Show when={ctx.detail.onOpenSettings}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent font-medium text-river-deep underline"
              onClick={() => ctx.detail.onOpenSettings?.()}
            >
              {t("desktop.shortcutOpenSettings")}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={ctx.wb.state.replayHintVisible}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/55 px-5 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsTraceReplayBanner")}</span>
          <button
            type="button"
            class={DISMISS_BTN}
            aria-label="Dismiss replay notice"
            onClick={() => ctx.wb.patch({ replayHintVisible: false })}
          >
            ×
          </button>
        </div>
      </Show>

      <div ref={ctx.wb.setChatScrollRef} class="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <Show
          when={ctx.wb.state.turns.length > 0}
          fallback={
            <div class="mx-auto flex max-w-md flex-col items-center gap-3.5 py-16 text-center">
              <AgentOrb seed={slugifyAgentName(agentName() || "agent")} size={44} />
              <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-accent/55 bg-accent/55 px-2.5 py-0.5 text-[11px] font-medium text-river-deep">
                <span class="size-1.5 rounded-full bg-river-deep" />
                <span>{t("desktop.agentsPlaygroundSandboxBadge")}</span>
              </span>
              <div class="grid gap-1">
                <h2 class="m-0 font-sans text-sm font-semibold text-ink">
                  {t("desktop.agentsChatEmptyTitle", { name: agentName() })}
                </h2>
                <p class="m-0 text-xs leading-relaxed text-ink-muted">
                  {t("desktop.agentsChatEmptyBody")}
                </p>
              </div>
              <Show when={ctx.agentEvals().length > 0}>
                <div class="mt-1 flex flex-wrap justify-center gap-1.5">
                  <For each={ctx.agentEvals().slice(0, 3)}>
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
            <For each={ctx.wb.state.turns}>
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
                            <Show when={!turn.content && !turn.error && ctx.wb.state.sending}>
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
                      <Show when={ctx.wb.voiceActive() && turn.content}>
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] font-medium text-ink-muted hover:text-river-deep"
                          onClick={() => void ctx.wb.speakTurnText(turn.content)}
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
        <div class={`${COMPOSER_INPUT_SHELL_BASE_CLASS} mx-auto w-full max-w-2xl`}>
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
              aria-label={t("desktop.agentsChatPlaceholder", { name: agentName() })}
              placeholder={t("desktop.agentsChatPlaceholder", { name: agentName() })}
              value={ctx.wb.state.chatInput}
              onValueChange={(chatInput) => {
                ctx.wb.patch({ chatInput });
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
                when={ctx.wb.state.voicePlaybackSource !== "idle"}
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
                    onClick={() => ctx.wb.stopVoicePlayback()}
                  >
                    Stop
                  </button>
                </span>
              </Show>
            </div>
            <div class="composer-actions [grid-area:send] m-0 flex flex-none items-center gap-1.5 justify-self-end self-center">
              <Show when={ctx.wb.realtimeVoiceActive()}>
                <button
                  type="button"
                  disabled={
                    ctx.wb.state.sending ||
                    ctx.wb.state.startingLiveVoice ||
                    Boolean(ctx.wb.liveVoiceSession())
                  }
                  class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-pill border border-river-deep/45 bg-accent px-2.5 text-[11px] font-semibold text-river-deep transition-colors hover:border-river-deep hover:bg-accent/85 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => void ctx.wb.startLiveVoice()}
                >
                  <span class="size-2 rounded-full bg-river-deep" aria-hidden="true" />
                  <span>{t("desktop.agentsVoiceLiveBadge")}</span>
                </button>
              </Show>
              <VoiceInputButton
                compact
                disabled={ctx.wb.state.sending}
                onTranscript={(transcript) => {
                  if (!chatTextarea) return;
                  insertDictatedText(chatTextarea, transcript);
                  ctx.wb.patch({ chatInput: chatTextarea.value });
                  resizeComposer(chatTextarea);
                  if (
                    ctx.wb.voiceActive() &&
                    !ctx.wb.realtimeVoiceActive() &&
                    ctx.wb.state.voiceAutoSend
                  ) {
                    const spoken = chatTextarea.value;
                    if (!ctx.wb.state.sending && spoken.trim()) {
                      void ctx.wb.sendChat(undefined, spoken);
                      syncTextareaHeight();
                    }
                  }
                }}
              />
              <button
                type="submit"
                class={COMPOSER_PRIMARY_BUTTON_CLASS}
                disabled={ctx.wb.state.sending || !ctx.wb.state.chatInput.trim()}
                aria-label={t(ctx.wb.state.sending ? "desktop.agentsChatSending" : "common.send")}
                data-tip={t("desktop.sendMessage")}
                data-tip-kbd="Enter"
              >
                <Icon name="send" />
                <span class="sr-only">
                  {t(ctx.wb.state.sending ? "desktop.agentsChatSending" : "common.send")}
                </span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
