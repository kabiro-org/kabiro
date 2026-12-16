import { For, Show } from "solid-js";
import type { ProjectAgentRunStep } from "#domain/project-agents";
import {
  ChatEmptyState,
  ChatScrollViewport,
  ChatWorkingBubble,
  dictateIntoTextarea,
  resizeComposer,
  UnifiedChatComposer,
} from "../../app/desktop/chat-primitives";
import { t } from "../../app/i18n/client";
import { COMPOSER_INPUT_SHELL_BASE_CLASS } from "../../app/ui/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { AgentVoiceOrb } from "../../integrations/voice/client";
import { markdownHTML } from "../../planning/editor/client";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import { ChatMessageBubble } from "../conversations/conversation-message-parts";
import { formatDuration, visibleRunSteps } from "./agent-detail-helpers";
import { useAgentDetailContext } from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { statusDotColor } from "./agent-studio-evals-pane";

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

function ToolStepInspectorCard(props: { step: ProjectAgentRunStep }) {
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
    <Collapsible class="group/step overflow-hidden rounded-md border border-line-subtle bg-window/80">
      <CollapsibleTrigger class="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 font-mono text-[11px] text-ink hover:text-river-deep [&>span>svg]:size-3 [&>span>svg]:flex-none [&>span>svg]:text-ink-faint [&>span>svg]:-rotate-90 group-data-[open]/step:[&>span>svg]:rotate-0">
        <span class="flex min-w-0 flex-1 items-center gap-1.5 text-left font-semibold">
          <Icon name="chevron" />
          <span class={`size-1.5 flex-none rounded-full ${statusDotColor(props.step.status)}`} />
          <span class="truncate">{props.step.name}</span>
        </span>
        <span class="flex-none text-ink-faint">{formatDuration(props.step.durationMs)}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel class="grid gap-2 border-t border-line-subtle bg-card/60 px-3 py-2 font-mono text-[11px]">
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
      </CollapsiblePanel>
    </Collapsible>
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

      <ChatScrollViewport
        resetKey={wb().threadId() || agent().slug}
        itemCount={wb().turns.length}
        class="px-5 py-5"
      >
        <Show
          when={wb().turns.length > 0}
          fallback={
            <ChatEmptyState
              visual={<AgentOrb seed={agent().slug} size={44} />}
              title={t("desktop.agentsChatEmptyTitle", { name: agent().name })}
              body={t("desktop.agentsChatEmptyBody")}
              footer={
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
              }
            />
          }
        >
          <div class="mx-auto flex w-full max-w-2xl flex-col gap-0.5">
            <For each={wb().turns}>
              {(turn) => (
                <>
                  <Show
                    when={
                      turn.role === "assistant" &&
                      !turn.content &&
                      !turn.error &&
                      !turn.comparison &&
                      wb().sending()
                    }
                    fallback={
                      <ChatMessageBubble
                        sender={turn.role}
                        text={turn.content}
                        copyScope={turn.id}
                        streaming={
                          wb().sending() &&
                          turn.role === "assistant" &&
                          wb().turns.at(-1)?.id === turn.id
                        }
                        error={turn.error}
                        contentOverride={
                          turn.comparison ? (
                            <div class="grid gap-3 sm:grid-cols-2">
                              <ComparisonPane
                                title={t("desktop.agentsChatComparePublished")}
                                titleClass="text-ink-muted"
                                data={turn.comparison.published}
                                divider
                              />
                              <ComparisonPane
                                title={t("desktop.agentsChatCompareDraft")}
                                titleClass="text-river-deep"
                                data={turn.comparison.draft}
                              />
                            </div>
                          ) : undefined
                        }
                      />
                    }
                  >
                    <ChatWorkingBubble label={t("desktop.agentsChatSending")} />
                  </Show>
                  <Show when={visibleRunSteps(turn.steps).length > 0}>
                    <div class="mt-1 grid w-full max-w-[92%] gap-1.5 self-start">
                      <For each={visibleRunSteps(turn.steps)}>
                        {(step) => <ToolStepInspectorCard step={step} />}
                      </For>
                    </div>
                  </Show>
                  <Show when={turn.role === "assistant" && turn.durationMs !== undefined}>
                    <div class="mt-0.5 flex items-center gap-2 self-start font-mono text-[10px] text-ink-faint">
                      <span>{formatDuration(turn.durationMs ?? 0)}</span>
                      <Show when={turn.tokens !== undefined}>
                        <span>
                          · {t("desktop.agentsTracesTokensLabel", { count: turn.tokens ?? 0 })}
                        </span>
                      </Show>
                    </div>
                  </Show>
                </>
              )}
            </For>
          </div>
        </Show>
      </ChatScrollViewport>

      <div class="flex-none px-4 pt-1 pb-3.5">
        <div class={`${COMPOSER_INPUT_SHELL_BASE_CLASS} mx-auto w-full max-w-2xl`}>
          <UnifiedChatComposer
            formClass="playground-composer"
            textareaClass="text-sm"
            textareaRef={(el) => {
              chatTextarea = el;
            }}
            ariaLabel={t("desktop.agentsChatPlaceholder", { name: agent().name })}
            placeholder={t("desktop.agentsChatPlaceholder", { name: agent().name })}
            value={wb().chatInput()}
            onValueChange={(value) => wb().setChatInput(value)}
            onSubmit={(e) => {
              e.preventDefault();
              sendIfReady();
            }}
            toolbarStart={
              <div class="min-w-0 self-center [grid-area:attachments]">
                <span class="block truncate text-[11px] text-ink-faint">
                  {t("desktop.agentsPlaygroundComposerHint")}
                </span>
              </div>
            }
            voiceDisabled={wb().sending()}
            onTranscript={(transcript) =>
              dictateIntoTextarea(chatTextarea, transcript, {
                fallback: wb().chatInput(),
                onValue: (v) => wb().setChatInput(v),
              })
            }
            extraActions={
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
                    !wb().voiceReady() || wb().sending() || Boolean(wb().liveVoiceSession())
                  }
                  title={
                    wb().voiceReady()
                      ? t("desktop.agentsVoiceDirectRealtimeLabel")
                      : t("desktop.agentsVoiceNeedsWorkspace")
                  }
                  class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-pill border border-river-deep/45 bg-accent px-2.5 text-[11px] font-semibold text-river-deep transition-colors hover:border-river-deep hover:bg-accent/85 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => wb().startLiveVoice()}
                >
                  <span class="size-2 rounded-full bg-river-deep" aria-hidden="true" />
                  <span>{t("desktop.agentsVoiceLiveBadge")}</span>
                </button>
              </Show>
            }
            submit={{
              ariaLabel: t(wb().sending() ? "desktop.agentsChatSending" : "common.send"),
              tip: t("desktop.sendMessage"),
              tipKbd: "Enter",
              disabled: wb().sending() || !wb().chatInput().trim(),
            }}
          />
        </div>
      </div>
    </div>
  );
}
