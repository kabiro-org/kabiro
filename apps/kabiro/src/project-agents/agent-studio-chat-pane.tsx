import { For, Show } from "solid-js";
import {
  type ProjectAgentEvalView,
  type ProjectAgentRunStep,
  slugifyAgentName,
} from "#domain/project/agents";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import { markdownHTML } from "../editor/client";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Textarea } from "../ui/input";
import { insertDictatedText, VoiceInputButton } from "../ui/voice-input";
import { AgentOrb } from "./agent-orb";
import { formatDuration } from "./format";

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

export function AgentStudioChatPane(props: {
  agentName: string;
  hasModel: boolean;
  replayHintVisible: boolean;
  onDismissReplayHint: () => void;
  turns: readonly AgentStudioChatTurn[];
  starterEvals: readonly ProjectAgentEvalView[];
  chatInput: string;
  onChatInputChange: (value: string) => void;
  sending: boolean;
  onSend: (event?: Event) => void;
  onTryStarter: (prompt: string) => void;
  onOpenSettings?: (() => void) | undefined;
  scrollRef: (el: HTMLDivElement) => void;
}) {
  let chatTextarea: HTMLTextAreaElement | undefined;
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <Show when={!props.hasModel}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/60 px-5 py-2 text-xs text-ink">
          <span>{t("desktop.agentsNoModelWarning")}</span>
          <Show when={props.onOpenSettings}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent font-medium text-river-deep underline"
              onClick={() => props.onOpenSettings?.()}
            >
              {t("desktop.agentsOpenSettings")}
            </button>
          </Show>
        </div>
      </Show>

      <Show when={props.replayHintVisible}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-accent/55 px-5 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsTraceReplayBanner")}</span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
            aria-label="Dismiss replay notice"
            onClick={() => props.onDismissReplayHint()}
          >
            ×
          </button>
        </div>
      </Show>

      <div ref={props.scrollRef} class="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <Show
          when={props.turns.length > 0}
          fallback={
            <div class="mx-auto flex max-w-sm flex-col items-center gap-3.5 py-16 text-center">
              <AgentOrb seed={slugifyAgentName(props.agentName)} size={48} />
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
                        onClick={() => props.onTryStarter(sample.prompt)}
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
          <div class="mx-auto grid max-w-xl gap-3.5">
            <For each={props.turns}>
              {(turn) => (
                <div
                  class={`grid gap-1.5 ${turn.role === "user" ? "justify-items-end" : "justify-items-start"}`}
                >
                  <div
                    class={`max-w-[92%] rounded-lg px-3.5 py-2.5 text-sm leading-relaxed ${
                      turn.role === "user"
                        ? "bg-accent text-ink"
                        : "border border-line-subtle bg-window text-ink"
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
                            <Show when={!turn.content && !turn.error && props.sending}>
                              <span class="text-xs text-ink-muted">
                                {t("desktop.agentsChatSending")}
                              </span>
                            </Show>
                          </>
                        }
                      >
                        {(cmp) => (
                          <div class="grid gap-3 sm:grid-cols-2">
                            <div class="grid content-start gap-1.5 border-b border-line-subtle pb-2.5 sm:border-r sm:border-b-0 sm:pr-3 sm:pb-0">
                              <div class="flex items-center justify-between gap-2 text-[11px]">
                                <span class="font-semibold text-ink-muted">
                                  {t("desktop.agentsChatComparePublished")}
                                </span>
                                <span class="font-mono text-[10px] tabular-nums text-ink-faint">
                                  {formatDuration(cmp().published.durationMs)}
                                  {cmp().published.tokens !== null
                                    ? ` · ${cmp().published.tokens} tok`
                                    : ""}
                                </span>
                              </div>
                              <div
                                class={`${MARKDOWN_BODY_CLASS} text-xs`}
                                innerHTML={markdownHTML(cmp().published.outputText)}
                              />
                            </div>
                            <div class="grid content-start gap-1.5">
                              <div class="flex items-center justify-between gap-2 text-[11px]">
                                <span class="font-semibold text-river-deep">
                                  {t("desktop.agentsChatCompareDraft")}
                                </span>
                                <span class="font-mono text-[10px] tabular-nums text-ink-faint">
                                  {formatDuration(cmp().draft.durationMs)}
                                  {cmp().draft.tokens !== null
                                    ? ` · ${cmp().draft.tokens} tok`
                                    : ""}
                                </span>
                              </div>
                              <div
                                class={`${MARKDOWN_BODY_CLASS} text-xs`}
                                innerHTML={markdownHTML(cmp().draft.outputText)}
                              />
                            </div>
                          </div>
                        )}
                      </Show>
                    </Show>
                    <Show when={turn.error}>
                      {(err) => <p class="m-0 mt-1 text-xs text-[var(--color-danger)]">{err()}</p>}
                    </Show>
                  </div>

                  <Show
                    when={
                      turn.steps &&
                      turn.steps.filter((s) => s.kind !== "model" || (turn.steps?.length ?? 0) > 1)
                        .length > 0
                    }
                  >
                    <div class="grid w-full max-w-[92%] gap-1">
                      <For
                        each={(turn.steps ?? []).filter(
                          (s) => s.kind !== "model" || (turn.steps?.length ?? 0) > 1,
                        )}
                      >
                        {(step) => (
                          <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-subtle bg-window/80 px-2.5 py-1.5 font-mono text-[11px]">
                            <span class="flex items-center gap-1.5 font-semibold text-ink">
                              <span
                                class={`size-1.5 rounded-full ${
                                  step.status === "ok"
                                    ? "bg-[var(--color-success)]"
                                    : "bg-[var(--color-danger)]"
                                }`}
                              />
                              {step.name}
                            </span>
                            <Show when={step.outputPreview}>
                              {(out) => (
                                <span class="max-w-[260px] truncate text-ink-muted">{out()}</span>
                              )}
                            </Show>
                            <span class="text-ink-faint">{formatDuration(step.durationMs)}</span>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>

                  <Show when={turn.role === "assistant" && turn.durationMs !== undefined}>
                    <div class="flex items-center gap-2 font-mono text-[10px] text-ink-faint">
                      <span>{formatDuration(turn.durationMs ?? 0)}</span>
                      <Show when={turn.tokens !== undefined}>
                        <span>
                          ·{" "}
                          {t("desktop.agentsTracesTokensLabel", {
                            count: turn.tokens ?? 0,
                          })}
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

      <form class="border-t border-line-subtle bg-card px-4 py-3" onSubmit={(e) => props.onSend(e)}>
        <div class="flex items-end gap-2">
          <Textarea
            ref={chatTextarea}
            rows={2}
            class="max-h-32 min-h-[42px] flex-1 resize-none rounded-md border border-line-subtle bg-window px-3 py-2 text-sm text-ink focus:border-line-accent focus:outline-none"
            placeholder={t("desktop.agentsChatPlaceholder", { name: props.agentName })}
            value={props.chatInput}
            onValueChange={props.onChatInputChange}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                props.onSend();
              }
            }}
          />
          <VoiceInputButton
            compact
            disabled={props.sending}
            onTranscript={(transcript) => {
              if (chatTextarea) {
                insertDictatedText(chatTextarea, transcript);
                props.onChatInputChange(chatTextarea.value);
              }
            }}
          />
          <Button
            type="submit"
            class="primary-button h-[42px] px-4 text-xs"
            disabled={props.sending || !props.chatInput.trim()}
          >
            <Icon name="send" />
            <span>
              {props.sending ? t("desktop.agentsChatSending") : t("desktop.agentsChatSend")}
            </span>
          </Button>
        </div>
      </form>
    </div>
  );
}
