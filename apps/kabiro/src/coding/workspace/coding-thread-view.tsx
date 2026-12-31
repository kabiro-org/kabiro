import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { ContextItem } from "#domain/conversation";
import { ChangeAgentActivityGroup } from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import type { SlashQuickAction } from "../../agents/skills/chat-picker";
import {
  ChatScrollViewport,
  LoadOlderMessages,
  ChatWorkingBubble,
  setTextareaValue,
} from "../../app/desktop/chat-primitives";
import { normalizeContextEntries } from "../../app/desktop/companion-context";
import { contextItemKey } from "../../app/desktop/context-chip";
import {
  type ContextChipEntry,
  KabiroComposer,
  type PastedComposerImage,
} from "../../app/desktop/kabiro-composer";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { PersonalCodingChangeReceipt, PersonalCodingFormCard } from "./personal-coding-form-card";
import {
  buildPersonalThreadItems,
  type CodingReasoningLevel,
  type createPersonalCodingController,
  isCodingModeShortcut,
  type PersonalThreadItem,
  toggleCodingMode,
} from "./personal-coding-state";

const MODE_TRIGGER_CLASS =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:border-line-subtle hover:bg-chrome-hover hover:text-ink [&_svg]:size-3";

const REASONING_LEVELS: readonly {
  id: CodingReasoningLevel;
  labelKey:
    | "workspace.ideAgentReasoningLow"
    | "workspace.ideAgentReasoningMedium"
    | "workspace.ideAgentReasoningHigh";
}[] = [
  { id: "low", labelKey: "workspace.ideAgentReasoningLow" },
  { id: "medium", labelKey: "workspace.ideAgentReasoningMedium" },
  { id: "high", labelKey: "workspace.ideAgentReasoningHigh" },
];

const toFileContextItem = (path: string): ContextItem => ({
  kind: "file",
  id: path,
  label: path.split("/").pop() ?? path,
  subtitle: path,
});

const formatContextTokens = (tokens: number) =>
  tokens < 1000 ? "<1k" : `${Number((tokens / 1000).toFixed(1))}k`;
const contextTokenTint = (tokens: number) =>
  tokens >= 120_000 ? "text-warning" : "text-ink-muted";

function CodingEmptyState(props: {
  available: boolean;
  failed?: boolean | undefined;
  error?: string | undefined;
  hasDirtyFiles: boolean;
  onApplyStarter: (promptText: string, nextMode?: "build" | "plan") => void;
}) {
  const unavailableReason = () =>
    props.error || (props.failed ? t("workspace.ideStartFailed") : "");
  return (
    <div class="my-auto flex flex-col items-center gap-3 px-4 py-8 text-center">
      <div class="flex flex-col items-center gap-1.5">
        <p class="m-0 text-sm font-medium text-ink">{t("desktop.codingEmptyIdeTitle")}</p>
        <p
          class={`m-0 max-w-[260px] text-xs leading-normal ${!props.available && unavailableReason() ? "text-danger" : "text-ink-muted"}`}
        >
          {props.available
            ? t("desktop.codingEmptyIdeBody")
            : unavailableReason() || t("desktop.openingWorkspace")}
        </p>
      </div>
      <Show when={props.available}>
        <div class="flex max-w-[290px] flex-wrap items-center justify-center gap-1.5">
          <Show when={props.hasDirtyFiles}>
            <Button
              variant="pill"
              size="xs"
              class="h-6 min-h-6 px-2.5 text-2xs font-medium text-ink"
              onClick={() =>
                props.onApplyStarter(t("desktop.codingStarterReviewChangesPrompt"), "plan")
              }
            >
              {t("desktop.codingStarterReviewChanges")}
            </Button>
          </Show>
          <Button
            variant="pill"
            size="xs"
            class="h-6 min-h-6 px-2.5 text-2xs font-medium text-ink"
            onClick={() => props.onApplyStarter(t("desktop.codingStarterExplorePrompt"), "plan")}
          >
            {t("desktop.codingStarterExplore")}
          </Button>
          <Button
            variant="pill"
            size="xs"
            class="h-6 min-h-6 px-2.5 text-2xs font-medium text-ink"
            onClick={() => props.onApplyStarter("", "plan")}
          >
            {t("desktop.codingStarterPlan")}
          </Button>
        </div>
        <div class="flex max-w-[290px] flex-wrap items-center justify-center gap-x-3 gap-y-1.5 pt-1 text-2xs text-ink-faint">
          {(
            [
              ["@", t("desktop.codingEmptyHintFiles")],
              [formatShortcut("mod+l"), t("desktop.codingEmptyHintSelection")],
              ["Shift+Tab", t("desktop.codingEmptyHintMode")],
              ["/", t("desktop.codingEmptyHintCommands")],
            ] as const
          ).map(([kbd, label]) => (
            <span class="inline-flex items-center gap-1">
              <kbd class="rounded-xs border border-line-subtle bg-subpane px-1 py-px font-mono text-3xs leading-none text-ink-muted">
                {kbd}
              </kbd>
              <span>{label}</span>
            </span>
          ))}
        </div>
      </Show>
    </div>
  );
}

export function CodingThreadView(props: {
  coding: ReturnType<typeof createPersonalCodingController>;
  projectID: string | undefined;
  activeFile?: string | undefined;
  workspaceFiles?: readonly string[] | undefined;
  extraMentionItems?: readonly ContextItem[] | undefined;
  autoFocus?: boolean | undefined;
  draftRequest?:
    | {
        readonly seq: number;
        readonly text: string;
        readonly contextItem?: ContextItem | undefined;
      }
    | undefined;
  onConsumeDraftRequest?: ((seq: number) => void) | undefined;
  onBeforeSendPrompt?: (() => Promise<boolean> | undefined) | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: { openDiff?: boolean }) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onAgentTurnComplete?: (() => void) | undefined;
}) {
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [autoFocusedKey, setAutoFocusedKey] = createSignal("");
  const [flushing, setFlushing] = createSignal(false);
  const [flushError, setFlushError] = createSignal<string>(() => {
    props.coding.sessionKey();
    return "";
  });
  const [dismissedActiveFile, setDismissedActiveFile] = createSignal<string | undefined>(() => {
    props.activeFile;
    return undefined;
  });
  const pinnedContext = props.coding.pinnedContext;
  const setPinnedContext = props.coding.setPinnedContext;
  const [pastedImages, setPastedImages] = createSignal<PastedComposerImage[]>(() => {
    props.coding.sessionKey();
    return [];
  });

  createChangeEffect(
    () =>
      props.autoFocus && props.coding.isAvailable()
        ? ([props.coding.sessionKey(), textareaEl()] as const)
        : undefined,
    (entry) => {
      if (!entry) return;
      const [key, el] = entry;
      if (!el?.isConnected || el.disabled || autoFocusedKey() === key) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      setAutoFocusedKey(key);
      el.focus({ preventScroll: true });
    },
  );

  createChangeEffect(
    () => [props.draftRequest, textareaEl()] as const,
    ([req, el]) => {
      if (!req || !el?.isConnected) return;
      props.onConsumeDraftRequest?.(req.seq);
      if (req.contextItem) {
        const item = req.contextItem;
        setPinnedContext((prev) =>
          [...prev.filter((p) => contextItemKey(p) !== contextItemKey(item)), item].slice(-6),
        );
      }
      if (req.text) {
        props.coding.setDraft(req.text);
        setTextareaValue(el, req.text, { moveCaretToEnd: true });
      }
      if (!el.disabled) el.focus({ preventScroll: true });
    },
  );

  const view = props.coding.view;
  const messages = () => view()?.messages ?? [];
  const threadItems = createMemo(() => buildPersonalThreadItems(messages()));

  const passiveFileItem = createMemo<ContextItem | undefined>(() => {
    const cur = props.activeFile;
    return cur && cur !== dismissedActiveFile() ? toFileContextItem(cur) : undefined;
  });

  const composerContextEntries = createMemo<ContextChipEntry[]>(() => {
    const passive = passiveFileItem();
    return normalizeContextEntries([
      ...pinnedContext().map((item) => ({ item, passive: false })),
      ...(passive ? [{ item: passive, passive: true }] : []),
    ]);
  });

  const mentionItems = createMemo<ContextItem[]>(() => [
    ...(props.workspaceFiles ?? []).map(toFileContextItem),
    ...(props.extraMentionItems ?? []),
  ]);

  const slashActions = createMemo<SlashQuickAction[]>(() => [
    {
      id: "new",
      command: "new",
      label: t("desktop.workspaceNewSession"),
      description: t("desktop.slashActionNewCodingDesc"),
      run: () => void props.coding.newSession(),
    },
    {
      id: "compact",
      command: "compact",
      label: t("desktop.slashActionCompactLabel"),
      description: t("workspace.ideAgentCompactTip"),
      run: () => void props.coding.compactSession(),
    },
    ...((view()?.dirtyFiles.length ?? 0) > 0
      ? [
          {
            id: "ship",
            command: "ship",
            label: t("desktop.workspaceShipToReview"),
            description: t("desktop.slashActionShipDesc"),
            run: () => void props.coding.shipToReview(),
          },
        ]
      : []),
  ]);

  const workingLabel = () => {
    const msgs = messages();
    const last = msgs.at(-1);
    const activeTool =
      last?.role === "tool" &&
      (last.activity?.status === "running" || last.activity?.status === "pending");
    return (msgs.length > 0 || Boolean(view()?.pendingForm)) &&
      props.coding.isWorking() &&
      !activeTool
      ? t("desktop.workspaceWorking")
      : undefined;
  };

  function submitText(text: string) {
    const prevImages = pastedImages();
    if ((!text && !prevImages.length) || !props.coding.isAvailable() || flushing()) return;
    setFlushError("");
    const startSessionKey = props.coding.sessionKey();
    const delivery = props.coding.isWorking() ? "steer" : undefined;
    const mode = props.coding.mode();
    const reasoning = props.coding.reasoning();
    const contextItems = composerContextEntries().map((e) => e.item);
    const prevPinned = pinnedContext();
    const images = prevImages.map(({ dataUrl, name }) => ({
      dataUrl,
      ...(name ? { name } : {}),
    }));
    const restore = () => {
      if (props.coding.sessionKey() !== startSessionKey || (props.coding.draft() ?? "").trim())
        return;
      props.coding.setDraft(text);
      setPinnedContext(prevPinned);
      setPastedImages(prevImages);
    };
    props.coding.setDraft("");
    setPinnedContext([]);
    setPastedImages([]);
    setFlushing(true);
    void (async () => {
      let flushed = true;
      try {
        const res = await props.onBeforeSendPrompt?.();
        if (res === false) flushed = false;
      } catch {
        flushed = false;
      } finally {
        setFlushing(false);
      }
      if (props.coding.sessionKey() !== startSessionKey) {
        restore();
        return;
      }
      if (!flushed) {
        restore();
        setFlushError(t("workspace.ideFlushBeforeSendError"));
        return;
      }
      const sent = await props.coding.sendPrompt(
        {
          text,
          mode,
          reasoning,
          ...(contextItems.length ? { contextItems } : {}),
          ...(images.length ? { images } : {}),
          ...(delivery ? { delivery } : {}),
        },
        restore,
      );
      if (!sent) restore();
    })();
  }

  function applyStarterPrompt(promptText: string, nextMode?: "build" | "plan") {
    if (nextMode && props.coding.mode() !== nextMode) props.coding.setMode(nextMode);
    const el = textareaEl();
    if (promptText) {
      props.coding.setDraft(promptText);
      if (el?.isConnected) setTextareaValue(el, promptText, { moveCaretToEnd: true });
    }
    if (el?.isConnected && !el.disabled) el.focus({ preventScroll: true });
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ChatScrollViewport resetKey={props.coding.sessionKey()} ariaLive="polite">
        <LoadOlderMessages
          hasMore={props.coding.view()?.hasMoreMessages}
          onLoad={props.coding.loadOlderMessages}
        />
        <Show when={props.coding.ui.shippedResult}>
          {(shipped) => (
            <div class="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-soft px-3 py-1.5 text-xs text-success">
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

        <Show when={view()?.state === "failed" && props.coding.lastError()}>
          {(err) => (
            <div class="mb-2 flex items-start gap-2 rounded-sm border border-danger/35 bg-danger-surface px-3 py-2 text-xs text-danger">
              <span class="min-w-0 flex-1">{err()}</span>
            </div>
          )}
        </Show>

        <Show
          when={messages().length > 0 || view()?.pendingForm}
          fallback={
            <CodingEmptyState
              available={props.coding.isAvailable()}
              failed={view()?.state === "failed"}
              error={props.coding.lastError()}
              hasDirtyFiles={(view()?.dirtyFiles.length ?? 0) > 0}
              onApplyStarter={applyStarterPrompt}
            />
          }
        >
          <For each={threadItems()} keyed={(item) => item.id}>
            {(item) => (
              <Switch>
                <Match when={item().kind === "reasoning" ? item() : undefined}>
                  {(r) => (
                    <Collapsible class="my-0.5 rounded-sm border border-line-subtle/60 bg-subpane px-2.5 py-1 text-xs">
                      <CollapsibleTrigger class="flex h-5 min-h-0 w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left font-medium text-ink-muted hover:text-ink [&_svg]:size-3">
                        <Icon name="agent" />
                        <span>{t("workspace.ideAgentThinking")}</span>
                      </CollapsibleTrigger>
                      <CollapsiblePanel>
                        <pre class="mt-1.5 mb-0 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-2xs leading-[1.45] text-ink-muted">
                          {(r() as Extract<PersonalThreadItem, { kind: "reasoning" }>).text}
                        </pre>
                      </CollapsiblePanel>
                    </Collapsible>
                  )}
                </Match>
                <Match when={item().kind === "activity-group" ? item() : undefined}>
                  {(group) => (
                    <ChangeAgentActivityGroup
                      messages={
                        (group() as Extract<PersonalThreadItem, { kind: "activity-group" }>)
                          .messages
                      }
                      stopped={!props.coding.isWorking()}
                      onNavigate={(message, kind) => {
                        const target = message.activity?.navigation;
                        if (target?.path)
                          props.onOpenFile?.(
                            target.path,
                            undefined,
                            kind === "diff" ? { openDiff: true } : undefined,
                          );
                      }}
                    />
                  )}
                </Match>
                <Match when={item().kind === "message" ? item() : undefined}>
                  {(entry) => {
                    const cur = () => entry() as Extract<PersonalThreadItem, { kind: "message" }>;
                    const isUser = () => cur().message.role === "user";
                    return (
                      <div class="group/cmsg relative flex flex-col">
                        <ChatMessageBubble
                          sender={cur().message.role}
                          text={cur().message.text}
                          timestamp={cur().message.at}
                          streaming={
                            props.coding.isWorking() &&
                            !isUser() &&
                            threadItems().at(-1)?.id === cur().id
                          }
                          grouped={cur().grouped}
                          groupedAssistantMargin="mt-1"
                          copyScope={cur().message.id}
                          footer={
                            isUser() && props.coding.isAvailable() && !props.coding.isWorking() ? (
                              <div class="mt-0.5 flex justify-end px-1">
                                <button
                                  type="button"
                                  class="inline-flex min-h-0 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-2xs text-ink-faint opacity-0 transition-opacity group-hover/cmsg:opacity-100 focus-visible:opacity-100 hover:text-ink [&_svg]:size-3"
                                  aria-label={t("workspace.ideAgentRevertHere")}
                                  data-tip={t("workspace.ideAgentRevertHere")}
                                  onClick={() =>
                                    void props.coding
                                      .revertToMessage(cur().message.id)
                                      .then((ok) => ok && props.onAgentTurnComplete?.())
                                  }
                                >
                                  <Icon name="undo" />
                                  <span>{t("desktop.workspaceUndoLast")}</span>
                                </button>
                              </div>
                            ) : undefined
                          }
                        />
                      </div>
                    );
                  }}
                </Match>
              </Switch>
            )}
          </For>
          <Show when={view()?.pendingForm}>
            {(form) => {
              const base = () => ({ sessionId: form().sessionId, formID: form().id });
              return (
                <PersonalCodingFormCard
                  form={form()}
                  submitting={props.coding.busyAction() === "replying"}
                  onReply={(answer) =>
                    void props.coding.submitForm((id) =>
                      rpc.replyPersonalCodingForm({ id, input: { ...base(), answer } }),
                    )
                  }
                  onCancel={(message) =>
                    void props.coding.submitForm((id) =>
                      rpc.replyPersonalCodingForm({
                        id,
                        input: { ...base(), ...(message ? { message } : {}) },
                      }),
                    )
                  }
                />
              );
            }}
          </Show>
          <Show when={workingLabel()}>{(label) => <ChatWorkingBubble label={label()} />}</Show>
        </Show>
      </ChatScrollViewport>

      <Show when={(view()?.todos?.length ?? 0) > 0}>
        <Collapsible class="flex-none border-y border-line-subtle text-xs">
          <CollapsibleTrigger class="flex h-7 min-h-0 w-full items-center gap-1.5 border-0 bg-transparent px-3 text-left text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3">
            <Icon name="check" />
            <span class="tabular-nums">
              {t("workspace.ideAgentPlanProgress", {
                done: view()?.todos?.filter((todo) => todo.status === "completed").length ?? 0,
                total: view()?.todos?.length ?? 0,
              })}
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul class="m-0 grid max-h-40 list-none gap-1 overflow-y-auto px-3 pt-1 pb-2">
              <For each={view()?.todos ?? []} keyed={(todo) => todo.id}>
                {(todo) => (
                  <li class="flex items-start gap-2" title={todo().status}>
                    <Show
                      when={todo().status === "completed" || todo().status === "cancelled"}
                      fallback={
                        <span
                          class={`mt-1 size-1.5 flex-none rounded-full ${todo().status === "in_progress" ? "bg-warning" : "bg-ink-faint"}`}
                          aria-hidden="true"
                        />
                      }
                    >
                      <span
                        class={`flex-none [&_svg]:size-3 ${todo().status === "completed" ? "text-success" : "text-ink-faint"}`}
                        aria-hidden="true"
                      >
                        <Icon name={todo().status === "completed" ? "check" : "close"} />
                      </span>
                    </Show>
                    <span
                      class={
                        todo().status === "cancelled"
                          ? "text-ink-faint line-through"
                          : "text-ink-muted"
                      }
                    >
                      {todo().content}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </Show>

      <KabiroComposer
        surface="sidebar"
        ariaLabel={t("desktop.messageConversationAria")}
        placeholder={
          props.coding.isWorking()
            ? t("desktop.steerPlaceholder")
            : t(
                props.coding.mode() === "plan"
                  ? "desktop.codingPlanPlaceholder"
                  : "desktop.codingBuildPlaceholder",
                { space: t("desktop.ide") },
              )
        }
        draft={props.coding.draft() ?? ""}
        onDraftChange={props.coding.setDraft}
        disabled={!props.coding.isAvailable() || flushing()}
        busy={props.coding.isWorking()}
        busyMode="steer"
        contextItems={composerContextEntries()}
        onRemoveContext={(key) => {
          const passive = passiveFileItem();
          if (passive && contextItemKey(passive) === key) setDismissedActiveFile(passive.id);
          setPinnedContext((prev) => prev.filter((item) => contextItemKey(item) !== key));
        }}
        onPinContext={(item) =>
          setPinnedContext((prev) =>
            prev.some((p) => contextItemKey(p) === contextItemKey(item))
              ? prev
              : [...prev, item].slice(-6),
          )
        }
        mentionItems={mentionItems()}
        peopleMentions={false}
        images={{
          scopeKey: props.coding.sessionKey(),
          items: pastedImages(),
          onAdd: (img) => {
            let added = false;
            setPastedImages((prev) => {
              if (prev.length >= 4) return prev;
              const total = prev.reduce((sum, cur) => sum + cur.dataUrl.length, 0);
              if (total + img.dataUrl.length > 1_600_000) return prev;
              added = true;
              return [...prev, img];
            });
            return added;
          },
          onRemove: (id) => setPastedImages((prev) => prev.filter((img) => img.id !== id)),
        }}
        slashActions={slashActions()}
        skillPicker={{
          projectID: props.projectID,
          workType: "build",
          scope: props.coding.sessionKey(),
        }}
        allowEmptySubmit={pastedImages().length > 0}
        error={flushError() || props.coding.composerError() || undefined}
        topBanner={
          <Show
            when={
              !props.coding.isWorking() &&
              !view()?.pendingForm &&
              (view()?.dirtyFiles.length ?? 0) > 0
            }
          >
            <PersonalCodingChangeReceipt
              dirtyFiles={view()?.dirtyFiles ?? []}
              canUndoLast={Boolean(view()?.canUndoLast)}
              diffOpen={props.coding.ui.diffOpen}
              activeDiff={props.coding.ui.activeDiff}
              diffLoading={props.coding.ui.diffLoading}
              actionBusy={props.coding.busyAction() !== "idle"}
              shipping={props.coding.busyAction() === "shipping"}
              onToggleDiff={() => props.coding.patchUi({ diffOpen: !props.coding.ui.diffOpen })}
              onOpenFileDiff={(path) => {
                if (props.onOpenFile) props.onOpenFile(path, undefined, { openDiff: true });
                else void props.coding.openFileDiff(path);
              }}
              onUndoLast={() =>
                void props.coding.undoLast().then((ok) => ok && props.onAgentTurnComplete?.())
              }
              onDiscard={(path) =>
                void props.coding.discard(path).then((ok) => ok && props.onAgentTurnComplete?.())
              }
              onShipToReview={() => void props.coding.shipToReview()}
            />
          </Show>
        }
        modeControls={
          <div class="flex items-center gap-0.5">
            <Show when={(view()?.contextTokens ?? 0) > 0}>
              <button
                type="button"
                class={`h-7 min-h-0 cursor-pointer rounded-xs border border-line-subtle bg-transparent px-2 text-xs tabular-nums hover:bg-row-hover disabled:cursor-default disabled:opacity-45 ${contextTokenTint(view()?.contextTokens ?? 0)}`}
                data-tip={t("workspace.ideAgentContextTokensTip", {
                  count: (view()?.contextTokens ?? 0).toLocaleString(),
                })}
                aria-label={t("workspace.ideAgentContextTokensTip", {
                  count: (view()?.contextTokens ?? 0).toLocaleString(),
                })}
                disabled={props.coding.isWorking() || !props.coding.isAvailable()}
                onClick={() => void props.coding.compactSession()}
              >
                {formatContextTokens(view()?.contextTokens ?? 0)}
              </button>
            </Show>
            <Show when={props.coding.availableModels().length > 1}>
              <Menu>
                <MenuTrigger
                  type="button"
                  class={MODE_TRIGGER_CLASS}
                  aria-label={t("workspace.ideAgentModelAria")}
                  disabled={!props.coding.isAvailable()}
                >
                  <span class="max-w-[140px] truncate" title={props.coding.modelId()}>
                    {props.coding.modelId() ?? t("common.model")}
                  </span>
                  <Icon name="chevron" />
                </MenuTrigger>
                <MenuContent
                  side="top"
                  align="start"
                  sideOffset={6}
                  class="w-64"
                  aria-label={t("workspace.ideAgentModelAria")}
                >
                  <For each={props.coding.availableModels()} keyed={(id) => id}>
                    {(id) => (
                      <MenuItem
                        value={id()}
                        class="justify-between gap-2 py-1"
                        onSelect={() => {
                          props.coding.setModelId(id());
                          textareaEl()?.focus({ preventScroll: true });
                        }}
                      >
                        <span class="truncate text-xs text-ink" title={id()}>
                          {id()}
                        </span>
                        <Show when={props.coding.modelId() === id()}>
                          <Icon name="check" />
                        </Show>
                      </MenuItem>
                    )}
                  </For>
                </MenuContent>
              </Menu>
            </Show>
            <Menu>
              <MenuTrigger
                type="button"
                class={MODE_TRIGGER_CLASS}
                aria-label={t("desktop.codingMode")}
                data-tip={t("desktop.codingModeShiftTabTip")}
                data-tip-speed="quick"
                disabled={!props.coding.isAvailable()}
              >
                <span>
                  {t(props.coding.mode() === "plan" ? "desktop.codingModePlan" : "common.build")}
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
                        if (opt !== props.coding.mode()) props.coding.setMode(opt);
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
                      <Show when={props.coding.mode() === opt}>
                        <Icon name="check" />
                      </Show>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>

            <Menu>
              <MenuTrigger
                type="button"
                class={MODE_TRIGGER_CLASS}
                aria-label={t("workspace.ideAgentReasoningAria")}
                data-tip={t("workspace.ideAgentReasoningAria")}
                data-tip-speed="quick"
                disabled={!props.coding.isAvailable()}
              >
                <span>
                  {t(
                    REASONING_LEVELS.find((l) => l.id === props.coding.reasoning())?.labelKey ??
                      "workspace.ideAgentReasoningMedium",
                  )}
                </span>
                <Icon name="chevron" />
              </MenuTrigger>
              <MenuContent
                side="top"
                align="start"
                sideOffset={6}
                class="w-36"
                aria-label={t("workspace.ideAgentReasoningAria")}
              >
                <For each={REASONING_LEVELS} keyed={(l) => l.id}>
                  {(lvl) => (
                    <MenuItem
                      value={lvl().id}
                      class="justify-between py-1"
                      onSelect={() => {
                        props.coding.setReasoning(lvl().id);
                        textareaEl()?.focus({ preventScroll: true });
                      }}
                    >
                      <span class="text-xs text-ink">{t(lvl().labelKey)}</span>
                      <Show when={props.coding.reasoning() === lvl().id}>
                        <Icon name="check" />
                      </Show>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
          </div>
        }
        onSubmit={submitText}
        onStop={() => void props.coding.stop()}
        onKeyDownExtra={(e) => {
          if (!isCodingModeShortcut(e)) return false;
          e.preventDefault();
          props.coding.setMode(toggleCodingMode(props.coding.mode()));
          return true;
        }}
        onTextareaRef={setTextareaEl}
      />
    </div>
  );
}
