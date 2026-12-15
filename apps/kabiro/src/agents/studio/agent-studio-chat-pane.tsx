import { createSignal, For, Show } from "solid-js";
import type { ProjectAgentRunStep } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  resizeComposer,
} from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import {
  AgentVoiceOrb,
  insertDictatedText,
  VoiceInputButton,
} from "../../integrations/voice/client";
import { markdownHTML } from "../../planning/editor/client";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import { formatDuration, visibleRunSteps } from "./agent-detail-helpers";
import { useAgentDetailContext } from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { statusDotColor } from "./agent-studio-evals-pane";
import { McpAppFrame } from "./mcp-app-frame";

const DISMISS_BTN =
  "cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink";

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
        [t("desktop.agentsStepInputLabel"), props.step.inputPreview, "max-h-28"],
        [t("desktop.agentsStepOutputLabel"), formattedOutput(), "max-h-48"],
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

export function AgentStudioChatPane() {
  const ctx = useAgentDetailContext();
  let chatTextarea: HTMLTextAreaElement | undefined;
  const wb = () => ctx.wb;
  const agent = () => ctx.detail.agent;
  const hasModel = () => Boolean(ctx.detail.defaultModelId || agent().model);
  const modelMismatch = () => ctx.modelMismatch();
  const starterEvals = () => ctx.agentEvals();
  const sendIfReady = () => {
    if (!wb().sending() && wb().chatInput().trim()) {
      void wb().sendChat();
      if (chatTextarea) queueMicrotask(() => chatTextarea && resizeComposer(chatTextarea));
    }
  };
  const sendPrompt = (text: string) => {
    wb().setChatInput(text);
    void wb().sendChat();
  };

  return (
    <div class="relative flex min-h-0 flex-1 flex-col bg-[color-mix(in_srgb,var(--color-paper-cool)_54%,transparent)]">
      <Show when={wb().liveVoiceSession()} keyed>
        {(session) => (
          <AgentVoiceOrb
            agentName={agent().name}
            wsUrl={session.wsUrl}
            audio={session.audio}
            onAudioEvent={session.onAudioEvent}
            onTurnCommit={(turn) => wb().commitLiveVoiceTurn(turn)}
            onClose={() => wb().closeLiveVoice()}
          />
        )}
      </Show>
      <Show when={!hasModel() || Boolean(modelMismatch())}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/60 px-5 py-2 text-xs text-ink">
          <span>
            {!hasModel()
              ? t("desktop.agentsNoModelWarning")
              : t("desktop.agentsModelMismatchBanner", { model: modelMismatch() ?? "" })}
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
      <Show when={wb().replayHintVisible()}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/55 px-5 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsTraceReplayBanner")}</span>
          <button
            type="button"
            class={DISMISS_BTN}
            aria-label={t("common.close")}
            onClick={() => wb().setReplayHintVisible(false)}
          >
            ×
          </button>
        </div>
      </Show>

      <div ref={wb().setChatScrollRef} class="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <Show
          when={wb().turns.length > 0}
          fallback={
            <div class="mx-auto flex max-w-md flex-col items-center gap-3.5 py-16 text-center">
              <AgentOrb seed={agent().slug} size={44} />
              <div class="grid gap-1">
                <h2 class="m-0 font-sans text-sm font-semibold text-ink">
                  {t("desktop.agentsChatEmptyTitle", { name: agent().name })}
                </h2>
                <p class="m-0 text-xs leading-relaxed text-ink-muted">
                  {t("desktop.agentsChatEmptyBody")}
                </p>
              </div>
              <Show when={starterEvals().length > 0}>
                <div class="mt-1 flex flex-wrap justify-center gap-1.5">
                  <For each={starterEvals().slice(0, 3)}>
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
            <For each={wb().turns}>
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
              aria-label={t("desktop.agentsChatPlaceholder", { name: agent().name })}
              placeholder={t("desktop.agentsChatPlaceholder", { name: agent().name })}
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
              <span class="block truncate text-[11px] text-ink-faint">
                {t("desktop.agentsPlaygroundComposerHint")}
              </span>
            </div>
            <div class="composer-actions [grid-area:send] m-0 flex flex-none items-center gap-1.5 justify-self-end self-center">
              <Show
                when={wb().hasVoiceAdapter()}
                fallback={
                  <Show when={agent().capabilities.voice?.enabled}>
                    <span
                      title={t("desktop.agentsVoiceSetupHint")}
                      class="inline-flex h-7 items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 text-[11px] font-medium text-ink-muted"
                    >
                      <span class="size-1.5 rounded-full bg-ink-faint" aria-hidden="true" />
                      <span>{t("desktop.agentsVoiceLiveBadge")}</span>
                    </span>
                  </Show>
                }
              >
                <button
                  type="button"
                  disabled={
                    !wb().voiceReady() ||
                    wb().sending() ||
                    wb().startingLiveVoice() ||
                    Boolean(wb().liveVoiceSession())
                  }
                  title={
                    wb().voiceReady()
                      ? t("desktop.agentsVoiceDirectRealtimeLabel")
                      : t("desktop.agentsVoiceNeedsWorkspace")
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
                }}
              />
              <button
                type="submit"
                class={COMPOSER_PRIMARY_BUTTON_CLASS}
                disabled={wb().sending() || !wb().chatInput().trim()}
                aria-label={t(wb().sending() ? "desktop.agentsChatSending" : "common.send")}
                data-tip={t("desktop.sendMessage")}
                data-tip-kbd="Enter"
              >
                <Icon name="send" />
                <span class="sr-only">
                  {t(wb().sending() ? "desktop.agentsChatSending" : "common.send")}
                </span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
