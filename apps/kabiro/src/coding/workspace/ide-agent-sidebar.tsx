import type { JSX } from "@solidjs/web";
import { type Accessor, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { ChangeAgentActivityGroup } from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import { t } from "../../app/i18n/client";
import { browserOnline } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import {
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  composerKeyDown,
  resizeComposer,
} from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../../app/ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/voice-input";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { PersonalCodingChangeReceipt, PersonalCodingFormCard } from "./personal-coding-form-card";
import {
  buildPersonalThreadItems,
  createPersonalCodingController,
  isCodingModeShortcut,
  type PersonalThreadItem,
  toggleCodingMode,
} from "./personal-coding-state";

const STOP_BTN_CLASS =
  "agent-control glass-lift inline-flex items-center justify-center gap-1 min-w-[var(--control-height)] h-[var(--control-height)] flex-none rounded-pill border border-line-default bg-chrome [background-image:var(--glass-sheen)] shadow-control px-2 text-xs text-ink cursor-pointer transition-colors hover:border-line-danger hover:bg-danger-surface hover:text-danger [&>svg]:size-3.5";

const MODE_TRIGGER_CLASS =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:border-line-subtle hover:bg-chrome-hover hover:text-ink [&_svg]:size-3";

const STEER_SUBMIT_CLASS =
  "composer-submit primary-button glass-lift inline-flex h-[var(--control-height)] min-h-[var(--control-height)] flex-none cursor-pointer items-center justify-center gap-1 rounded-pill px-3 font-sans text-xs font-medium text-ink-inverse disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3.5";

function CodingScrollArea(props: { resetKey: string; children: JSX.Element }) {
  let disposeRef: (() => void) | undefined;
  onCleanup(() => disposeRef?.());
  return (
    <Show when={props.resetKey || "default"} keyed>
      {(_key) => (
        <div
          class="agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-1 overflow-auto overflow-x-hidden overscroll-y-contain px-3 pt-2.5 pb-4 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]"
          ref={(el) => {
            disposeRef?.();
            let following = true;
            let rafID: number | undefined;
            const distance = () => el.scrollHeight - el.clientHeight - el.scrollTop;
            const stick = () => {
              el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
            };
            const schedule = () => {
              if (rafID !== undefined) return;
              rafID = requestAnimationFrame(() => {
                rafID = undefined;
                if (following) stick();
              });
            };
            const onWheel = (e: WheelEvent) => {
              if (e.deltaY < 0 && el.scrollHeight > el.clientHeight) following = false;
            };
            const onScroll = () => {
              if (distance() <= 36) following = true;
            };
            const ro = new ResizeObserver(schedule);
            ro.observe(el);
            if (el.firstElementChild) ro.observe(el.firstElementChild);
            el.addEventListener("wheel", onWheel, { passive: true });
            el.addEventListener("scroll", onScroll, { passive: true });
            stick();
            disposeRef = () => {
              if (rafID !== undefined) cancelAnimationFrame(rafID);
              ro.disconnect();
              el.removeEventListener("wheel", onWheel);
              el.removeEventListener("scroll", onScroll);
            };
          }}
        >
          <div class="flex min-w-0 flex-1 flex-col gap-1">{props.children}</div>
        </div>
      )}
    </Show>
  );
}

export function IDEAgentSidebar(props: {
  projectID: Accessor<string | undefined>;
  workspaceID: Accessor<string | undefined>;
  canDevelop: Accessor<boolean>;
  active: Accessor<boolean>;
  draftRequest?: Accessor<{ seq: number; text: string } | undefined> | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: { openDiff?: boolean }) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onWakeWorkspace?: (() => void) | undefined;
}) {
  const coding = createPersonalCodingController(
    {
      projectID: props.projectID,
      workspaceID: props.workspaceID,
      enabled: props.canDevelop,
      onWakeWorkspace: props.onWakeWorkspace,
    },
    props.active,
  );
  const [sessionsOpen, setSessionsOpen] = createSignal(false);
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [interim, setInterim] = createSignal("");

  let handledDraftSeq = 0;
  createChangeEffect(
    () => [props.draftRequest?.(), textareaEl(), props.active()] as const,
    ([req, el, active]) => {
      if (!req || !active || req.seq === handledDraftSeq) return;
      handledDraftSeq = req.seq;
      coding.setDraft(req.text);
      if (el) {
        el.value = req.text;
        resizeComposer(el);
        el.focus({ preventScroll: true });
      }
    },
  );

  const view = coding.view;
  const messages = () => view()?.messages ?? [];
  const threadItems = createMemo(() => buildPersonalThreadItems(messages()));
  const activeSessionTitle = createMemo(() => {
    const curId = view()?.sessionId;
    const match = coding.sessions().find((s) => s.id === curId);
    return match?.title?.trim() || t("desktop.workspaceNewSession");
  });

  const workingLabel = () => {
    const msgs = messages();
    const last = msgs.at(-1);
    const activeTool =
      last?.role === "assistant" &&
      last.tools.some((tool) => tool.status === "running" || tool.status === "pending");
    return (msgs.length > 0 || Boolean(view()?.pendingForm)) && coding.isWorking() && !activeTool
      ? t("desktop.workspaceWorking")
      : undefined;
  };

  function submitCodingPrompt(delivery?: "steer" | "queue") {
    const text = (coding.draft() ?? "").trim();
    if (!text || !coding.isAvailable() || !browserOnline()) return;
    if (!delivery && coding.isWorking()) delivery = "steer";
    const mode = coding.mode();
    coding.setDraft("");
    setInterim("");
    const el = textareaEl();
    if (el) {
      el.value = "";
      resizeComposer(el);
    }
    void coding.sendPrompt({ text, mode, ...(delivery ? { delivery } : {}) }, () => {
      coding.setDraft(text);
      if (el) {
        el.value = text;
        resizeComposer(el);
      }
    });
  }

  return (
    <section
      class="ide-agent-sidebar personal-coding-panel flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-label={t("workspace.ideTabAgent")}
    >
      {/* Compact Session Header */}
      <header class="flex h-9 flex-none items-center justify-between gap-1.5 border-b border-line-subtle px-2">
        <Popover open={sessionsOpen()} onOpenChange={setSessionsOpen}>
          <PopoverTrigger
            class={`${HEADER_SWITCHER_TRIGGER_CLASS} min-w-0 flex-1 justify-between text-xs font-medium`}
            aria-label={t("desktop.groupIdeSessions")}
          >
            <span class="flex min-w-0 flex-1 flex-col text-left">
              <span class="min-w-0 truncate leading-tight">{activeSessionTitle()}</span>
              <Show when={view()?.branch}>
                {(branch) => (
                  <span class="truncate font-mono text-[10.5px] leading-tight text-ink-muted">
                    {branch()}
                  </span>
                )}
              </Show>
            </span>
            <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
              <Icon name="chevron" />
            </span>
          </PopoverTrigger>
          <PopoverContent
            class="floating-menu glass-menu grid w-[min(19rem,calc(100vw-24px))] gap-1 shadow-float"
            side="bottom"
            align="start"
            sideOffset={6}
          >
            <div class="flex items-center justify-between gap-2 border-b border-line-subtle px-2 pb-1.5">
              <span class="font-mono text-xs font-semibold uppercase tracking-[0.04em] text-ink-faint">
                {t("desktop.groupIdeSessions")}
              </span>
              <Button
                variant="ghost"
                size="xs"
                class="h-6 min-h-6 px-1.5 text-xs text-river-deep"
                disabled={!coding.isAvailable()}
                onClick={() => {
                  setSessionsOpen(false);
                  void coding.newSession();
                }}
              >
                <Icon name="plus" />
                <span>{t("desktop.islandNewSession")}</span>
              </Button>
            </div>
            <div class="grid max-h-[min(45vh,280px)] gap-0.5 overflow-y-auto">
              <Show
                when={coding.sessions().length > 0}
                fallback={
                  <p class="m-0 px-2 py-2 text-xs text-ink-muted">
                    {t("desktop.islandNoActiveSessions")}
                  </p>
                }
              >
                <For each={coding.sessions()} keyed={(s) => s.id}>
                  {(s) => (
                    <button
                      type="button"
                      class="flex w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-xs text-ink transition-colors hover:bg-row-hover data-[active=true]:bg-accent"
                      data-active={view()?.sessionId === s().id ? "true" : "false"}
                      onClick={() => {
                        setSessionsOpen(false);
                        coding.selectSession(s().id);
                      }}
                    >
                      <span
                        class={[
                          "size-1.5 flex-none rounded-full",
                          s().state === "working"
                            ? "bg-river-deep animate-pulse"
                            : s().state === "failed"
                              ? "bg-danger"
                              : "bg-line-strong",
                        ]}
                        aria-hidden="true"
                      />
                      <span class="min-w-0 flex-1 truncate">
                        {s().title || t("desktop.islandUntitledSession")}
                      </span>
                    </button>
                  )}
                </For>
              </Show>
            </div>
          </PopoverContent>
        </Popover>
        <Button
          variant="icon"
          size="xs"
          class="size-7 min-h-0 min-w-0 flex-none rounded-pill text-ink-muted hover:text-ink"
          aria-label={t("desktop.workspaceNewSession")}
          data-tip={t("desktop.workspaceNewSession")}
          disabled={!coding.isAvailable()}
          onClick={() => void coding.newSession()}
        >
          <Icon name="plus" />
        </Button>
      </header>

      {/* Scrollable Coding Thread */}
      <CodingScrollArea resetKey={coding.sessionKey()}>
        <Show when={coding.ui.shippedResult}>
          {(shipped) => (
            <div class="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-soft px-3 py-1.5 text-xs text-[var(--color-success)]">
              <span>
                {t("desktop.workspaceShippedReview")} ({shipped().branch})
              </span>
              <Show when={props.onOpenTicket}>
                {(openTicket) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    class="h-6 px-2 text-xs"
                    onClick={() => openTicket()(shipped().ticketId)}
                  >
                    {t("desktop.openTicket")}
                  </Button>
                )}
              </Show>
            </div>
          )}
        </Show>

        <Show when={view()?.state === "failed" && coding.lastError()}>
          {(err) => (
            <div class="mb-2 flex items-start gap-2 rounded-sm border border-[var(--color-danger)]/35 bg-danger-surface px-3 py-2 text-xs text-[var(--color-danger)]">
              <span class="min-w-0 flex-1">{err()}</span>
            </div>
          )}
        </Show>

        <Show
          when={messages().length > 0 || view()?.pendingForm}
          fallback={
            <div class="my-auto flex flex-col items-center gap-2 px-4 py-8 text-center">
              <p class="m-0 text-sm font-medium text-ink">{t("desktop.codingEmptyIdeTitle")}</p>
              <p class="m-0 max-w-[260px] text-xs leading-[1.5] text-ink-muted">
                {coding.isAvailable()
                  ? t("desktop.codingEmptyIdeBody")
                  : t("desktop.openingWorkspace")}
              </p>
            </div>
          }
        >
          <For each={threadItems()} keyed={(item) => item.id}>
            {(item) => (
              <Show
                when={item().kind === "activity-group" ? item() : undefined}
                fallback={(() => {
                  const cur = () => item() as Extract<PersonalThreadItem, { kind: "message" }>;
                  return (
                    <ChatMessageBubble
                      sender={cur().message.role}
                      text={cur().message.text}
                      timestamp={cur().message.createdAt}
                      streaming={
                        coding.isWorking() &&
                        cur().message.role === "assistant" &&
                        threadItems().at(-1)?.id === cur().id
                      }
                      grouped={cur().grouped}
                      groupedAssistantMargin="mt-1"
                      copyScope={cur().message.id}
                    />
                  );
                })()}
              >
                {(group) => (
                  <ChangeAgentActivityGroup
                    messages={
                      (group() as Extract<PersonalThreadItem, { kind: "activity-group" }>).messages
                    }
                    stopped={!coding.isWorking()}
                    onNavigate={(message) => {
                      const target = message.activity?.navigation;
                      if (target?.path) props.onOpenFile?.(target.path);
                    }}
                  />
                )}
              </Show>
            )}
          </For>
          <Show when={view()?.pendingForm}>
            {(form) => {
              const base = () => ({ sessionId: form().sessionId, formID: form().id });
              return (
                <PersonalCodingFormCard
                  form={form()}
                  submitting={coding.busyAction() === "replying"}
                  onReply={(answer) =>
                    void coding.submitForm((id) =>
                      rpc.replyPersonalCodingForm({ id, input: { ...base(), answer } }),
                    )
                  }
                  onCancel={(message) =>
                    void coding.submitForm((id) =>
                      rpc.cancelPersonalCodingForm({
                        id,
                        input: { ...base(), ...(message ? { message } : {}) },
                      }),
                    )
                  }
                />
              );
            }}
          </Show>
          <Show when={workingLabel()}>
            {(label) => (
              <div
                class="agent-message assistant is-working-bubble mt-2 flex min-h-7 items-center px-1 text-xs select-none"
                role="status"
                aria-busy="true"
              >
                <span class="chat-working-label text-shimmer font-medium">{label()}</span>
              </div>
            )}
          </Show>
        </Show>
      </CodingScrollArea>

      {/* Change Receipt + Composer */}
      <div class="flex flex-none flex-col border-t border-line-subtle bg-subpane/60">
        <Show
          when={!coding.isWorking() && !view()?.pendingForm && (view()?.dirtyFiles.length ?? 0) > 0}
        >
          <PersonalCodingChangeReceipt
            dirtyFiles={view()?.dirtyFiles ?? []}
            canUndoLast={Boolean(view()?.canUndoLast)}
            diffOpen={coding.ui.diffOpen}
            activeDiff={coding.ui.activeDiff}
            diffLoading={coding.ui.diffLoading}
            actionBusy={coding.busyAction() !== "idle"}
            shipping={coding.busyAction() === "shipping"}
            onToggleDiff={() => coding.patchUi({ diffOpen: !coding.ui.diffOpen })}
            onOpenFileDiff={(path) => {
              if (props.onOpenFile) props.onOpenFile(path, undefined, { openDiff: true });
              else void coding.openFileDiff(path);
            }}
            onUndoLast={() => void coding.undoLast()}
            onDiscard={(path) => void coding.discard(path)}
            onShipToReview={() => void coding.shipToReview()}
          />
        </Show>

        <Show when={coding.composerError()}>
          {(err) => (
            <p class="m-0 border-b border-line-subtle bg-danger-surface/70 px-3 py-1.5 text-xs text-danger">
              {err()}
            </p>
          )}
        </Show>

        <Show when={interim()}>
          {(live) => (
            <p class="m-0 border-b border-line-subtle px-3 py-1 text-xs text-ink-muted">{live()}</p>
          )}
        </Show>

        <form
          class="personal-coding-composer flex flex-col gap-1.5 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            submitCodingPrompt();
          }}
        >
          <Textarea
            name="message"
            class={`${COMPOSER_TEXTAREA_CLASS} min-h-8 text-sm`}
            aria-label={t("desktop.messageConversationAria")}
            placeholder={
              coding.isWorking()
                ? t("desktop.steerPlaceholder")
                : t(
                    coding.mode() === "plan"
                      ? "desktop.codingPlanPlaceholder"
                      : "desktop.codingBuildPlaceholder",
                    { space: t("desktop.ide") },
                  )
            }
            disabled={!coding.isAvailable() || !browserOnline()}
            value={coding.draft() ?? ""}
            onValueChange={(next) => {
              coding.setDraft(next);
              const el = textareaEl();
              if (el) resizeComposer(el);
            }}
            onKeyDown={(e) => {
              if (isCodingModeShortcut(e)) {
                e.preventDefault();
                coding.setMode(toggleCodingMode(coding.mode()));
                return;
              }
              composerKeyDown(e);
            }}
            ref={setTextareaEl}
          />
          <div class="flex items-center justify-between gap-1.5">
            <Menu>
              <MenuTrigger
                type="button"
                class={MODE_TRIGGER_CLASS}
                aria-label={t("desktop.codingMode")}
                data-tip={t("desktop.codingModeShiftTabTip")}
                data-tip-speed="quick"
                disabled={!coding.isAvailable()}
              >
                <span>
                  {t(coding.mode() === "plan" ? "desktop.codingModePlan" : "common.build")}
                </span>
                <Icon name="chevron" />
              </MenuTrigger>
              <MenuContent
                side="top"
                align="start"
                sideOffset={6}
                class="w-56"
                aria-label={t("desktop.codingMode")}
              >
                <For each={["build", "plan"] as const}>
                  {(opt) => (
                    <MenuItem
                      value={opt}
                      class="items-start justify-between gap-2 py-1.5"
                      onSelect={() => {
                        if (opt !== coding.mode()) coding.setMode(opt);
                        textareaEl()?.focus({ preventScroll: true });
                      }}
                    >
                      <span class="flex flex-col gap-0.5 text-left">
                        <span class="text-xs font-semibold text-ink">
                          {t(opt === "plan" ? "desktop.codingModePlan" : "common.build")}
                        </span>
                        <span class="text-xs text-ink-muted">
                          {t(
                            opt === "plan"
                              ? "desktop.codingModePlanHint"
                              : "desktop.codingModeBuildHint",
                          )}
                        </span>
                      </span>
                      <Show when={coding.mode() === opt}>
                        <Icon name="check" />
                      </Show>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>

            <div class="flex items-center gap-1.5">
              <VoiceInputButton
                compact
                disabled={!coding.isAvailable()}
                contextHint={t("voice.contextHintDefault")}
                onTranscript={(tr) => {
                  setInterim("");
                  const el = textareaEl();
                  if (el) {
                    insertDictatedText(el, tr);
                    coding.setDraft(el.value);
                    resizeComposer(el);
                  } else coding.setDraft(`${coding.draft() ?? ""} ${tr}`.trim());
                }}
                onInterim={setInterim}
              />
              <Show when={coding.isWorking()}>
                <button
                  type="button"
                  class={STOP_BTN_CLASS}
                  aria-label={t("common.stop")}
                  data-tip={t("common.stop")}
                  onClick={() => void coding.stop()}
                >
                  <Icon name="stop" />
                  <span class="sr-only">{t("common.stop")}</span>
                </button>
              </Show>
              <button
                type="submit"
                class={coding.isWorking() ? STEER_SUBMIT_CLASS : COMPOSER_PRIMARY_BUTTON_CLASS}
                aria-label={t(coding.isWorking() ? "desktop.steerMessageAria" : "common.send")}
                data-tip={coding.isWorking() ? t("desktop.steerMessageTip") : undefined}
                disabled={
                  !(coding.draft() ?? "").trim() || !coding.isAvailable() || !browserOnline()
                }
              >
                <Icon name="send" />
                <Show when={coding.isWorking()}>
                  <span>{t("desktop.steerShort")}</span>
                </Show>
                <Show when={!coding.isWorking()}>
                  <span class="sr-only">{t("common.send")}</span>
                </Show>
              </button>
            </div>
          </div>
        </form>
      </div>
    </section>
  );
}
