import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, onCleanup, Show, untrack } from "solid-js";
import type { ContextItem } from "#domain/conversation";
import type { SkillRole } from "#domain/skills-and-mcp";
import { ChatSkillPicker, type SlashQuickAction } from "../../agents/skills/chat-picker";
import { VOICE_TRIGGER_BTN_CLASS, VoiceComposerBar } from "../../integrations/voice/voice-input";
import { useVoiceDictation } from "../../integrations/voice/voice-recorder";
import {
  attachmentCount,
  attachmentText,
  replaceAttachmentText,
} from "../../planning/attachments/composer";
import { t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import {
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  resizeComposer,
} from "../ui/client";
import { Icon, type IconName } from "../ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import {
  ChatInput,
  dictateIntoTextarea,
  STOP_PILL_CLASS,
  setTextareaValue,
} from "./chat-primitives";
import { ContextChip, contextItemIcon, contextItemKey } from "./context-chip";

type Opt<T> = T | undefined;
export type ContextChipEntry = { readonly item: ContextItem; readonly passive?: Opt<boolean> };
export type PastedComposerImage = {
  readonly id: string;
  readonly dataUrl: string;
  readonly name?: Opt<string>;
};
export type QueuedComposerMessage = {
  readonly id: string;
  readonly text: string;
  readonly contextItems?: Opt<readonly ContextItem[]>;
};

const STEER_SUBMIT_CLASS =
  "composer-submit primary-button glass-lift inline-flex h-[var(--control-height)] min-h-[var(--control-height)] flex-none cursor-pointer items-center justify-center gap-1 rounded-pill px-3 font-sans text-xs font-medium text-ink-inverse disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3.5";
const QUEUE_ACTION_BTN =
  "inline-grid size-5 min-h-5 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 hover:bg-row-hover [&_svg]:size-3";

const extractAtQuery = (text: string, caret: number) => {
  const m = /(?:^|\s)@([^\s@]{0,80})$/.exec(text.slice(0, caret));
  return m?.[1] !== undefined
    ? { start: caret - m[1].length - 1, end: caret, query: m[1] }
    : undefined;
};

function abortFileReaders(readers: Set<FileReader>) {
  for (const reader of readers) {
    try {
      reader.abort();
    } catch {}
  }
  readers.clear();
}

function readPastedImages(
  files: readonly File[],
  existing: readonly PastedComposerImage[],
  activeReaders: Set<FileReader>,
  isCurrent: () => boolean,
  onAdd: (img: PastedComposerImage) => boolean,
  onError: (msg: string) => void,
) {
  let [count, totalChars] = [
    existing.length,
    existing.reduce((sum, img) => sum + img.dataUrl.length, 0),
  ];
  for (const file of files) {
    if (count >= 4) return void onError(t("desktop.composerImageTooLargeError"));
    if (!/^image\/(?:png|jpeg|webp|gif)$/.test(file.type)) {
      onError(t("desktop.composerImageTypeError"));
      continue;
    }
    if (file.size > 300_000) {
      onError(t("desktop.composerImageTooLargeError"));
      continue;
    }
    count += 1;
    const reader = new FileReader();
    activeReaders.add(reader);
    const finish = () => activeReaders.delete(reader);
    reader.onerror = finish;
    reader.onabort = finish;
    reader.onload = () => {
      finish();
      if (!isCurrent()) return;
      if (
        typeof reader.result !== "string" ||
        reader.result.length > 420_000 ||
        totalChars + reader.result.length > 1_600_000
      )
        return void onError(t("desktop.composerImageTooLargeError"));
      totalChars += reader.result.length;
      const name = file.name.trim().slice(0, 120);
      const added = onAdd({
        id: crypto.randomUUID(),
        dataUrl: reader.result,
        ...(name ? { name } : {}),
      });
      if (added === false) onError(t("desktop.composerImageTooLargeError"));
    };
    reader.readAsDataURL(file);
  }
}

export function KabiroComposer(p: {
  surface: "island" | "sidebar";
  formClass?: Opt<string>;
  name?: Opt<string>;
  ariaLabel: string;
  placeholder: string;
  draft: string;
  onDraftChange: (value: string) => void;
  disabled?: Opt<boolean>;
  busy?: Opt<boolean>;
  busyMode?: Opt<"queue" | "steer">;
  queue?: Opt<{
    readonly items: readonly QueuedComposerMessage[];
    readonly editingId?: Opt<string>;
    readonly onEditingChange?: Opt<(id: Opt<string>) => void>;
    readonly onRemove?: Opt<(id: string) => void>;
    readonly onUpdate?: Opt<(id: string, text: string) => void>;
    readonly onSendNow?: Opt<(id: string) => void>;
  }>;
  contextItems?: Opt<readonly ContextChipEntry[]>;
  restoreContext?: Opt<{ readonly item: ContextItem; readonly onRestore: () => void }>;
  onRemoveContext?: Opt<(key: string) => void>;
  onPinContext?: Opt<(item: ContextItem) => void>;
  mentionItems?: Opt<readonly ContextItem[]>;
  peopleMentions?: Opt<boolean>;
  attachments?: Opt<{ readonly scopeKey: string; readonly privacy?: "send" | "personal" }>;
  images?: Opt<{
    readonly scopeKey?: Opt<string>;
    readonly items: readonly PastedComposerImage[];
    readonly onAdd?: Opt<(img: PastedComposerImage) => boolean>;
    readonly onRemove?: Opt<(id: string) => void>;
  }>;
  slashActions?: Opt<readonly SlashQuickAction[]>;
  skillPicker?: Opt<{
    readonly projectID: Opt<string>;
    readonly workType: SkillRole;
    readonly scope: string;
    readonly changeID?: Opt<string>;
  }>;
  replyBanner?: Opt<{ readonly label: string; readonly onSkip: () => void }>;
  topBanner?: Opt<JSX.Element>;
  error?: Opt<string>;
  leadingSlot?: Opt<JSX.Element>;
  modeControls?: Opt<JSX.Element>;
  allowEmptySubmit?: Opt<boolean>;
  primaryAction?: Opt<{
    icon?: Opt<"send" | "play">;
    label?: Opt<string>;
    ariaLabel?: Opt<string>;
    tip?: Opt<string>;
    title?: Opt<string>;
    disabled?: Opt<boolean>;
  }>;
  onSubmit: (trimmedText: string) => void;
  onStop?: Opt<() => void>;
  stopDisabled?: Opt<boolean>;
  stopAriaLabel?: Opt<string>;
  onKeyDownExtra?: Opt<(e: KeyboardEvent) => boolean>;
  onTextareaRef?: Opt<(el: HTMLTextAreaElement) => void>;
}) {
  const mentionListId = createUniqueId();
  const mentionAria = () => {
    const open = mentionMatches().length > 0;
    return {
      controls: open ? mentionListId : undefined,
      expanded: open || undefined,
      activeDescendant: open ? `${mentionListId}-opt-${atIndex()}` : undefined,
    };
  };
  const [composerEl, setComposerEl] = createSignal<HTMLDivElement | undefined>();
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [interim, setInterim] = createSignal("");
  const [pasteError, setPasteError] = createSignal("");
  const activeReaders = new Set<FileReader>();
  let composerDisposed = false;
  createChangeEffect(
    () => p.images?.scopeKey,
    () => {
      abortFileReaders(activeReaders);
      setPasteError("");
    },
  );
  onCleanup(() => {
    composerDisposed = true;
    abortFileReaders(activeReaders);
  });
  const [atQuery, setAtQuery] = createSignal<{ start: number; end: number; query: string }>();
  const [atIndex, setAtIndex] = createSignal(0);
  const [editBuffer, setEditBuffer] = createSignal("");

  const editingQueued = () =>
    p.queue?.editingId ? p.queue.items.find((m) => m.id === p.queue?.editingId) : undefined;
  const activeDraft = () => (editingQueued() ? editBuffer() : p.draft);
  const setActiveDraft = (next: string) =>
    editingQueued() ? setEditBuffer(next) : p.onDraftChange(next);

  const canDirectSendVoice = () =>
    !editingQueued() && !p.primaryAction?.disabled && !p.disabled && browserOnline();

  const voice = useVoiceDictation({
    disabled: () => p.disabled,
    enterToFinish: () => true,
    canDirectSend: canDirectSendVoice,
    scopeEl: composerEl,
    onInterim: setInterim,
    onTranscript: (tr, action) => {
      setInterim("");
      dictateIntoTextarea(textareaEl(), tr, {
        fallback: untrack(activeDraft),
        onValue: setActiveDraft,
      });
      if (action === "send" && canDirectSendVoice()) {
        const text = untrack(activeDraft).trim();
        if (text) {
          setPasteError("");
          setAtQuery(undefined);
          p.onSubmit(text);
        }
      }
    },
  });
  const voiceActive = () => voice.phase() !== "idle";

  onCleanup(() => {
    if (untrack(() => p.queue?.editingId)) p.queue?.onEditingChange?.(undefined);
  });

  const syncDom = (next: string, focusEnd: boolean) => {
    const el = textareaEl();
    if (!el) return;
    setTextareaValue(el, p.attachments ? attachmentText(next, el) : next, {
      moveCaretToEnd: focusEnd,
    });
    if (focusEnd && !el.disabled) el.focus({ preventScroll: true });
  };
  const beginEditQueued = (msg: QueuedComposerMessage) => {
    setEditBuffer(msg.text);
    p.queue?.onEditingChange?.(msg.id);
    syncDom(msg.text, true);
  };
  const finishEditQueued = (commit: boolean) => {
    const [current, edited] = [editingQueued(), untrack(editBuffer).trim()];
    p.queue?.onEditingChange?.(undefined);
    setEditBuffer("");
    if (commit && current) p.queue?.onUpdate?.(current.id, edited);
    syncDom(
      untrack(() => p.draft),
      false,
    );
  };

  const mentionMatches = createMemo(() => {
    const [q, list] = [atQuery(), p.mentionItems];
    if (!q || !list?.length) return [];
    const needle = q.query.toLocaleLowerCase();
    return (
      needle
        ? list.filter((i) =>
            `${i.label} ${i.subtitle ?? ""} ${i.id}`.toLocaleLowerCase().includes(needle),
          )
        : list
    ).slice(0, 8);
  });

  const hasBubbles = () => (p.contextItems?.length ?? 0) > 0 || (p.images?.items.length ?? 0) > 0;
  const isSidebar = () => p.surface === "sidebar";
  const canSubmit = () =>
    editingQueued()
      ? !p.disabled
      : !p.primaryAction?.disabled &&
        !p.disabled &&
        browserOnline() &&
        Boolean(p.draft.trim() || p.allowEmptySubmit);

  const pickMention = (item: ContextItem) => {
    const m = atQuery();
    if (!m) return;
    const el = textareaEl();
    const cur = el ? el.value : activeDraft();
    const next = `${cur.slice(0, m.start)}${cur.slice(m.end)}`.replace(/^\s+/, "");
    if (el) {
      setTextareaValue(el, next);
      const pos = Math.min(m.start, next.length);
      el.setSelectionRange(pos, pos);
      el.focus({ preventScroll: true });
      setActiveDraft(p.attachments ? replaceAttachmentText(activeDraft(), el) : next);
    } else setActiveDraft(next);
    p.onPinContext?.(item);
    setAtQuery(undefined);
    setAtIndex(0);
  };

  const handleMentionKey = (e: KeyboardEvent, matches: readonly ContextItem[]): boolean => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setAtIndex((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const pick = matches[atIndex()];
      if (pick) pickMention(pick);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setAtQuery(undefined);
      return true;
    }
    return false;
  };

  function handleKeyDown(e: KeyboardEvent) {
    const matches = mentionMatches();
    if (atQuery() && matches.length > 0 && handleMentionKey(e, matches)) return;
    if (editingQueued() && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return finishEditQueued(false);
    }
    if (p.onKeyDownExtra?.(e)) return;
    if (
      !e.defaultPrevented &&
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.isComposing &&
      e.keyCode !== 229
    ) {
      e.preventDefault();
      if (canSubmit()) (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }

  const handleSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    if (!editingQueued() && !canSubmit()) return;
    setPasteError("");
    setInterim("");
    setAtQuery(undefined);
    if (editingQueued()) finishEditQueued(true);
    else p.onSubmit(p.draft.trim());
  };
  const submitMeta = () => {
    if (editingQueued()) {
      const tip = t("desktop.composerSaveQueuedAria");
      return { label: t("desktop.composerSaveShort"), aria: tip, tip };
    }
    const steer = (p.busyMode ?? "queue") === "steer";
    return {
      label:
        p.primaryAction?.label ??
        (p.busy ? t(steer ? "desktop.steerShort" : "desktop.composerQueueShort") : undefined),
      aria:
        p.primaryAction?.ariaLabel ??
        (p.busy
          ? t(steer ? "desktop.steerMessageAria" : "desktop.composerQueueAria")
          : t("common.send")),
      tip:
        p.primaryAction?.tip ??
        (p.busy
          ? t(steer ? "desktop.steerMessageTip" : "desktop.composerQueueTip")
          : t("desktop.sendMessage")),
    };
  };

  const queueBtn = (icon: IconName, label: string, cls: string, onClick: () => void) => (
    <button
      type="button"
      class={`${QUEUE_ACTION_BTN} ${cls}`}
      aria-label={label}
      data-tip={label}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  );

  const renderContextBubbles = (cls: string) => (
    <Show when={hasBubbles()}>
      <div class={cls}>
        <For each={p.contextItems ?? []} keyed={(c) => contextItemKey(c.item)}>
          {(entry) => (
            <ContextChip
              item={entry().item}
              passive={entry().passive}
              onClear={
                p.onRemoveContext
                  ? () => p.onRemoveContext?.(contextItemKey(entry().item))
                  : undefined
              }
            />
          )}
        </For>
        <For each={p.images?.items ?? []} keyed={(img) => img.id}>
          {(img) => (
            <span class="inline-flex items-center gap-1 rounded-pill border border-line-subtle bg-subpane p-0.5 pr-1.5 text-2xs text-ink-muted">
              <img
                src={img().dataUrl}
                alt={img().name ?? "image"}
                class="size-5 rounded-pill object-cover"
              />
              <span class="max-w-[90px] truncate">{img().name ?? "image"}</span>
              <Show when={Boolean(p.images?.onRemove)}>
                <button
                  type="button"
                  class="inline-grid size-4 min-h-4 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-2.5"
                  aria-label={t("common.remove")}
                  onClick={() => p.images?.onRemove?.(img().id)}
                >
                  <Icon name="close" />
                </button>
              </Show>
            </span>
          )}
        </For>
      </div>
    </Show>
  );

  return (
    <div
      ref={setComposerEl}
      class={
        isSidebar()
          ? "kabiro-composer relative flex shrink-0 flex-col mx-2 mb-2"
          : "kabiro-composer relative flex w-full flex-col"
      }
      data-surface={p.surface}
    >
      <Show when={mentionMatches().length > 0}>
        <div
          id={mentionListId}
          class="glass-menu absolute inset-x-2 bottom-full z-30 mb-1.5 grid max-h-56 overflow-y-auto rounded-md border border-glass-border-strong shadow-float"
          role="listbox"
          aria-label={t("desktop.composerMentionAria")}
        >
          <For each={mentionMatches()} keyed={contextItemKey}>
            {(item, idx) => (
              <button
                id={`${mentionListId}-opt-${idx()}`}
                type="button"
                role="option"
                aria-selected={idx() === atIndex() ? "true" : "false"}
                data-selected={idx() === atIndex() ? "true" : "false"}
                class="flex w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-xs text-ink transition-colors hover:bg-row-hover data-[selected=true]:bg-accent data-[selected=true]:text-river-deep [&_svg]:size-3.5 [&_svg]:flex-none"
                onMouseDown={(e) => {
                  e.preventDefault();
                }}
                onClick={() => pickMention(item())}
              >
                <Icon name={contextItemIcon(item().kind)} />
                <span class="min-w-0 flex-1 truncate font-medium">{item().label}</span>
                {item().subtitle && (
                  <span class="max-w-[120px] flex-none truncate font-mono text-2xs text-ink-faint">
                    {item().subtitle}
                  </span>
                )}
              </button>
            )}
          </For>
        </div>
      </Show>

      <div
        class={
          isSidebar()
            ? [
                "flex min-w-0 flex-col overflow-hidden rounded-md border bg-input transition-[border-color,box-shadow] duration-[var(--duration-fast)] ease-standard focus-within:border-line-accent focus-within:shadow-[var(--shadow-selection-ring)]",
                voiceActive()
                  ? "border-line-accent shadow-[var(--shadow-selection-ring)]"
                  : "border-line-default",
              ]
            : "flex min-w-0 flex-col overflow-hidden rounded-[inherit]"
        }
        data-voice-active={voiceActive() ? "true" : undefined}
      >
        {renderContextBubbles(
          isSidebar()
            ? "flex items-center gap-1 overflow-x-auto flex-nowrap px-2 pt-1.5 pb-0 [scrollbar-width:none]"
            : "kabiro-island-context-bubbles flex items-center gap-1 overflow-x-auto flex-nowrap px-3 pt-1.5 pb-0 [scrollbar-width:none]",
        )}
        <Show when={p.topBanner}>
          {(banner) => <div class="flex w-full flex-col [&:not(:has(>*))]:hidden">{banner()}</div>}
        </Show>

        <Show when={(p.queue?.items.length ?? 0) > 0}>
          <section
            class="flex max-h-28 flex-col divide-y divide-line-subtle/60 overflow-y-auto border-b border-line-subtle/70 bg-subpane/70 px-2.5 py-1"
            aria-label={t("desktop.composerQueuedAria")}
          >
            <For each={p.queue?.items ?? []} keyed={(m) => m.id}>
              {(msg, index) => {
                const [visible, files, isEditing] = [
                  () => attachmentText(msg().text).trim(),
                  () => attachmentCount(msg().text),
                  () => p.queue?.editingId === msg().id,
                ];
                return (
                  <div
                    class={[
                      "flex items-start gap-1.5 py-1 text-xs",
                      isEditing() ? "-mx-1.5 rounded-xs bg-accent/45 px-1.5" : "",
                    ]}
                  >
                    <span class="mt-0.5 flex-none rounded-pill bg-accent px-1.5 py-0.5 font-mono text-2xs leading-none font-semibold text-river-deep">
                      {index() === 0 ? t("desktop.composerQueuedBadge") : `#${index() + 1}`}
                    </span>
                    <button
                      type="button"
                      class="min-w-0 min-h-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-xs leading-snug text-ink hover:text-river-deep"
                      data-tip={t("desktop.composerEditQueuedTip")}
                      onClick={() => p.queue?.onUpdate && beginEditQueued(msg())}
                    >
                      <span class="line-clamp-2 whitespace-pre-wrap break-words">
                        {visible() ||
                          t(
                            files() === 1
                              ? "common.attachmentFileOne"
                              : "common.attachmentFileOther",
                            { count: files() },
                          )}
                      </span>
                      {files() > 0 && (
                        <span class="ml-1 inline-flex items-center gap-0.5 rounded-pill bg-chrome-hover px-1.5 py-0.5 align-middle font-mono text-2xs leading-none text-ink-muted [&_svg]:size-2.5">
                          <Icon name="attachment" />
                          {files()}
                        </span>
                      )}
                    </button>
                    <Show when={Boolean(p.queue?.onUpdate)}>
                      {queueBtn(
                        "pencil",
                        t("desktop.composerEditQueuedTip"),
                        isEditing() ? "text-river-deep" : "text-ink-muted hover:text-ink",
                        () => (isEditing() ? finishEditQueued(false) : beginEditQueued(msg())),
                      )}
                    </Show>
                    <Show when={Boolean(p.queue?.onSendNow)}>
                      {queueBtn(
                        "send",
                        t("desktop.composerSendNowAria"),
                        "text-ink-muted hover:text-river-deep",
                        () => {
                          if (isEditing()) finishEditQueued(false);
                          p.queue?.onSendNow?.(msg().id);
                        },
                      )}
                    </Show>
                    {queueBtn(
                      "close",
                      t("common.remove"),
                      "text-ink-faint hover:text-danger",
                      () => {
                        if (isEditing()) finishEditQueued(false);
                        p.queue?.onRemove?.(msg().id);
                      },
                    )}
                  </div>
                );
              }}
            </For>
          </section>
        </Show>

        <Show when={editingQueued()}>
          <div class="flex items-center justify-between gap-2 border-b border-line-subtle/60 bg-accent/35 px-2.5 py-1 text-xs text-river-deep">
            <span class="flex min-w-0 items-center gap-1.5 truncate font-medium [&_svg]:size-3">
              <Icon name="pencil" />
              <span class="truncate">{t("desktop.composerEditingQueued")}</span>
            </span>
            <button
              type="button"
              class="min-h-6 flex-none cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
              onClick={() => finishEditQueued(false)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </Show>

        <Show when={p.replyBanner}>
          {(reply) => (
            <div class="flex items-center justify-between gap-2 border-b border-line-subtle/60 bg-subpane/70 px-2.5 py-1 text-xs text-ink-muted">
              <span class="min-w-0 truncate">
                <strong class="font-medium text-ink">{reply().label}</strong>
              </span>
              <button
                type="button"
                class="min-h-6 flex-none cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
                onClick={() => reply().onSkip()}
              >
                {t("common.skip")}
              </button>
            </div>
          )}
        </Show>

        <Show when={p.error || pasteError() || voice.notice()}>
          {(err) => (
            <p
              role="alert"
              class="m-0 border-b border-line-subtle bg-danger-surface/70 px-2.5 py-1 text-xs text-danger"
            >
              {err()}
            </p>
          )}
        </Show>
        <Show when={interim()}>
          {(live) => (
            <p
              aria-live="polite"
              class="m-0 border-b border-line-subtle/60 bg-subpane/50 px-2.5 py-1 text-xs text-ink-muted"
            >
              {live()}
            </p>
          )}
        </Show>

        <form
          class={[
            "agent-composer relative flex flex-col",
            isSidebar() ? "gap-1 px-2.5 py-1.5" : "px-2.5 py-1.5",
            p.formClass,
          ]}
          aria-label={p.ariaLabel}
          onSubmit={handleSubmit}
          onReset={() =>
            queueMicrotask(() => {
              const el = textareaEl();
              if (el) resizeComposer(el);
            })
          }
          onPaste={(e) => {
            if (!p.images?.onAdd || p.attachments) return;
            const files = [...(e.clipboardData?.files ?? [])];
            if (files.some((f) => f.type.startsWith("image/"))) {
              e.preventDefault();
              setPasteError("");
              const pasteScope = p.images.scopeKey;
              readPastedImages(
                files,
                p.images.items,
                activeReaders,
                () => !composerDisposed && p.images?.scopeKey === pasteScope,
                p.images.onAdd,
                setPasteError,
              );
            }
          }}
        >
          <Show when={voiceActive()}>
            <VoiceComposerBar
              phase={voice.phase()}
              levels={voice.levels()}
              elapsedMs={voice.elapsedMs()}
              maxSeconds={voice.maxSeconds()}
              canSend={canDirectSendVoice()}
              onCancel={voice.cancel}
              onInsert={() => voice.finish("insert")}
              onSend={() => voice.finish("send")}
            />
          </Show>
          <div
            class={[
              voiceActive()
                ? "hidden"
                : "grid min-w-0 items-center [&_.attachment-composer]:contents [&_.attachment-insert]:contents [&_.attachment-files]:[grid-area:files] [&_.attachment-files]:mb-1 [&_.attachment-text-entry]:[grid-area:input] [&_.attachment-text-entry]:min-w-0 [&_.attachment-toolbar]:[grid-area:attach] [&_.attachment-toolbar]:w-auto [&_.attachment-toolbar]:basis-auto [&_.attachment-toolbar]:flex-nowrap [&_.attachment-insert>.inline-error]:col-span-full [&>textarea]:[grid-area:input]",
              !voiceActive() &&
                (isSidebar()
                  ? "grid-cols-[auto_auto_minmax(0,1fr)_auto] gap-x-1 gap-y-1 [grid-template-areas:'files_files_files_files'_'input_input_input_input'_'lead_attach_spacer_send']"
                  : "grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-1.5 gap-y-0 [grid-template-areas:'files_files_files_files'_'lead_input_attach_send']"),
            ]}
          >
            <div class="[grid-area:lead] flex min-w-0 items-center gap-1 empty:hidden">
              {p.leadingSlot}
              <Show when={isSidebar()}>{p.modeControls}</Show>
            </div>
            <ChatInput
              name={p.name ?? "message"}
              replaceClass
              class={`${COMPOSER_TEXTAREA_CLASS} [grid-area:input]`}
              ariaLabel={p.ariaLabel}
              ariaControls={mentionAria().controls}
              ariaExpanded={mentionAria().expanded}
              ariaActiveDescendant={mentionAria().activeDescendant}
              placeholder={p.placeholder}
              disabled={p.disabled}
              value={activeDraft()}
              mentions={p.peopleMentions}
              attachments={p.attachments}
              onValueChange={(next) => {
                setActiveDraft(next);
                const el = textareaEl();
                if (p.peopleMentions || !p.mentionItems?.length || !el) {
                  if (atQuery()) setAtQuery(undefined);
                } else {
                  setAtQuery(extractAtQuery(el.value, el.selectionStart ?? el.value.length));
                  setAtIndex(0);
                }
              }}
              onKeyDown={handleKeyDown}
              ref={(el) => {
                setTextareaEl(el);
                p.onTextareaRef?.(el);
              }}
            />
            <Show when={p.skillPicker || (p.slashActions?.length ?? 0) > 0}>
              <ChatSkillPicker
                projectID={p.skillPicker?.projectID}
                workType={p.skillPicker?.workType ?? "planning"}
                changeID={p.skillPicker?.changeID}
                scope={p.skillPicker?.scope ?? "composer"}
                actions={p.slashActions}
                textarea={textareaEl}
                disabled={Boolean(p.disabled)}
              />
            </Show>
            <div class="[grid-area:send] flex flex-none items-center gap-1 justify-self-end">
              <Show when={p.restoreContext}>
                {(restore) => (
                  <button
                    type="button"
                    class="composer-restore-context inline-flex h-6 min-h-0 cursor-pointer items-center gap-1 rounded-pill border border-dashed border-line-default/80 bg-transparent px-1.5 text-2xs font-medium text-ink-faint transition-colors hover:border-line-accent hover:bg-chrome-hover hover:text-ink [&_svg]:size-3"
                    aria-label={t("desktop.restoreContextTip", { label: restore().item.label })}
                    data-tip={t("desktop.restoreContextTip", { label: restore().item.label })}
                    onClick={() => restore().onRestore()}
                  >
                    <Icon name="plus" />
                    <Icon name={contextItemIcon(restore().item.kind)} />
                  </button>
                )}
              </Show>
              <Show when={voice.supported()}>
                <button
                  type="button"
                  class={VOICE_TRIGGER_BTN_CLASS}
                  aria-label={t("voice.ariaInput")}
                  data-tip={voice.triggerTitle()}
                  disabled={Boolean(p.disabled)}
                  onClick={voice.start}
                >
                  <Icon name="mic" />
                </button>
              </Show>
              <Show when={p.busy && p.onStop}>
                <button
                  type="button"
                  class={STOP_PILL_CLASS}
                  aria-label={p.stopAriaLabel ?? t("common.stop")}
                  data-tip={p.stopAriaLabel ?? t("common.stop")}
                  disabled={p.stopDisabled}
                  onClick={() => p.onStop?.()}
                >
                  <Icon name="stop" />
                  <span class="sr-only">{t("common.stop")}</span>
                </button>
              </Show>
              <button
                type="submit"
                class={submitMeta().label ? STEER_SUBMIT_CLASS : COMPOSER_PRIMARY_BUTTON_CLASS}
                aria-label={submitMeta().aria}
                data-tip={submitMeta().tip}
                data-tip-kbd={p.busy ? undefined : "Enter"}
                title={p.primaryAction?.title}
                disabled={!canSubmit()}
              >
                <Icon name={editingQueued() ? "check" : (p.primaryAction?.icon ?? "send")} />
                <Show
                  when={submitMeta().label}
                  fallback={<span class="sr-only">{t("common.send")}</span>}
                >
                  {(lbl) => <span>{lbl()}</span>}
                </Show>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
