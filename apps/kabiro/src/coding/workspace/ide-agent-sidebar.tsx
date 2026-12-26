import type { JSX } from "@solidjs/web";
import { type Accessor, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { ChangeAgentActivityGroup } from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { t } from "../../app/i18n/client";
import { browserOnline } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import {
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  composerKeyDown,
  resizeComposer,
} from "../../app/ui/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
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
import type { PersonalCodingSessionSummary, PersonalCodingTool } from "./contracts";
import { PersonalCodingChangeReceipt, PersonalCodingFormCard } from "./personal-coding-form-card";
import {
  buildPersonalThreadItems,
  type CodingReasoningLevel,
  createPersonalCodingController,
  isCodingModeShortcut,
  type PastedCodingImage,
  type PersonalThreadItem,
  toggleCodingMode,
} from "./personal-coding-state";

const STOP_BTN_CLASS =
  "agent-control glass-lift inline-flex items-center justify-center gap-1 min-w-[var(--control-height)] h-[var(--control-height)] flex-none rounded-pill border border-line-default bg-chrome [background-image:var(--glass-sheen)] shadow-control px-2 text-xs text-ink cursor-pointer transition-colors hover:border-line-danger hover:bg-danger-surface hover:text-danger [&>svg]:size-3.5";

const MODE_TRIGGER_CLASS =
  "inline-flex h-7 min-h-7 flex-none cursor-pointer items-center gap-1 rounded-xs border border-transparent bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:border-line-subtle hover:bg-chrome-hover hover:text-ink [&_svg]:size-3";

const STEER_SUBMIT_CLASS =
  "composer-submit primary-button glass-lift inline-flex h-[var(--control-height)] min-h-[var(--control-height)] flex-none cursor-pointer items-center justify-center gap-1 rounded-pill px-3 font-sans text-xs font-medium text-ink-inverse disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-3.5";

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

const formatTokenCount = (n: number): string =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);

const extractAtMention = (text: string, caret: number) => {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)@([^\s@]{0,80})$/.exec(before);
  if (!match) return undefined;
  const query = match[1] ?? "";
  return { start: caret - query.length - 1, end: caret, query };
};

function readImageFiles(files: readonly File[], onAdd: (img: PastedCodingImage) => void) {
  for (const file of files) {
    if (!/^image\/(?:png|jpeg|webp|gif)$/.test(file.type) || file.size > 320_000) continue;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string" || reader.result.length > 500_000) return;
      onAdd({
        id: crypto.randomUUID(),
        dataUrl: reader.result,
        ...(file.name ? { name: file.name } : {}),
      });
    };
    reader.readAsDataURL(file);
  }
}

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

function CodingThinkingBlock(props: { reasoning: string }) {
  return (
    <Collapsible class="my-0.5 rounded-sm border border-line-subtle/60 bg-chrome/40 px-2.5 py-1 text-xs">
      <CollapsibleTrigger class="flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left font-medium text-ink-muted hover:text-ink [&_svg]:size-3">
        <Icon name="agent" />
        <span>{t("workspace.ideAgentThinking")}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <pre class="mt-1.5 mb-0 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-[1.45] text-ink-muted">
          {props.reasoning}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function CodingToolOutputs(props: {
  tools: readonly PersonalCodingTool[];
  onOpenFile?: ((path: string) => void) | undefined;
}) {
  const richTools = createMemo(() =>
    props.tools
      .filter((tool) => Boolean(tool.output || tool.diff || tool.error))
      .map((tool, index) => ({ key: `${tool.name}:${tool.filePath ?? ""}:${index}`, tool })),
  );
  return (
    <Show when={richTools().length > 0}>
      <div class="my-0.5 grid gap-1">
        <For each={richTools()} keyed={(entry) => entry.key}>
          {(entry) => {
            const tool = () => entry().tool;
            return (
              <Collapsible class="rounded-sm border border-line-subtle/65 bg-chrome/45 px-2.5 py-1 text-xs">
                <CollapsibleTrigger class="flex w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent p-0 text-left font-mono text-[11px] text-ink-muted hover:text-ink">
                  <span class="min-w-0 truncate">
                    {tool().name}
                    <Show when={tool().filePath}>{(p) => ` · ${p()}`}</Show>
                  </span>
                  <Show when={tool().error}>
                    <span class="flex-none text-danger">{t("common.chatActivityFailed")}</span>
                  </Show>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <Show when={tool().filePath && props.onOpenFile}>
                    <button
                      type="button"
                      class="mt-1 cursor-pointer border-0 bg-transparent p-0 font-mono text-[11px] text-river-deep hover:underline"
                      onClick={() => {
                        const path = tool().filePath;
                        if (path) props.onOpenFile?.(path);
                      }}
                    >
                      {tool().filePath}
                    </button>
                  </Show>
                  <Show when={tool().error}>
                    {(err) => (
                      <pre class="mt-1 mb-0 max-h-40 overflow-auto whitespace-pre-wrap rounded-xs bg-danger-surface/60 p-1.5 font-mono text-[11px] text-danger">
                        {err()}
                      </pre>
                    )}
                  </Show>
                  <Show when={tool().diff || tool().output}>
                    {(body) => (
                      <pre class="mt-1 mb-0 max-h-48 overflow-auto whitespace-pre-wrap rounded-xs bg-subpane/80 p-1.5 font-mono text-[11px] leading-[1.4] text-ink-muted">
                        {body()}
                      </pre>
                    )}
                  </Show>
                </CollapsiblePanel>
              </Collapsible>
            );
          }}
        </For>
      </div>
    </Show>
  );
}

function CodingSessionHeader(props: {
  title: string;
  branch: string | null | undefined;
  contextTokens: number | null | undefined;
  activeSessionId: string | null | undefined;
  sessions: readonly PersonalCodingSessionSummary[];
  available: boolean;
  working: boolean;
  dockPosition?: "left" | "right" | undefined;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onRenameSession: (id: string, title: string) => void;
  onDeleteSession: (id: string) => void;
  onCompact: () => void;
  onToggleDockPosition?: (() => void) | undefined;
}) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [renamingId, setRenamingId] = createSignal<string | undefined>();
  const [renameDraft, setRenameDraft] = createSignal("");

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    return q
      ? props.sessions.filter((s) => (s.title || "").toLowerCase().includes(q))
      : props.sessions;
  });

  const commitRename = (id: string) => {
    const next = renameDraft().trim();
    setRenamingId(undefined);
    if (next) props.onRenameSession(id, next);
  };

  return (
    <header class="flex h-9 flex-none items-center justify-between gap-1 border-b border-line-subtle px-2">
      <Popover
        open={open()}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setQuery("");
            setRenamingId(undefined);
          }
        }}
      >
        <PopoverTrigger
          class={`${HEADER_SWITCHER_TRIGGER_CLASS} min-w-0 flex-1 justify-between text-xs font-medium`}
          aria-label={t("desktop.groupIdeSessions")}
        >
          <span class="flex min-w-0 flex-1 flex-col text-left">
            <span class="min-w-0 truncate leading-tight">{props.title}</span>
            <Show when={props.branch}>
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
          class="floating-menu glass-menu grid w-[min(20rem,calc(100vw-24px))] gap-1.5 shadow-float"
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
              disabled={!props.available}
              onClick={() => {
                setOpen(false);
                props.onNewSession();
              }}
            >
              <Icon name="plus" />
              <span>{t("desktop.islandNewSession")}</span>
            </Button>
          </div>
          <Show when={props.sessions.length > 4}>
            <div class="px-1">
              <Input
                value={query()}
                onValueChange={setQuery}
                placeholder={t("workspace.ideAgentFilterSessions")}
                aria-label={t("workspace.ideAgentFilterSessions")}
                class="h-7 text-xs"
              />
            </div>
          </Show>
          <div class="grid max-h-[min(45vh,280px)] gap-0.5 overflow-y-auto">
            <Show
              when={filtered().length > 0}
              fallback={
                <p class="m-0 px-2 py-2 text-xs text-ink-muted">
                  {t("desktop.islandNoActiveSessions")}
                </p>
              }
            >
              <For each={filtered()} keyed={(s) => s.id}>
                {(s) => (
                  <div
                    class="group/csess flex items-center gap-1 rounded-menu-item px-1 transition-colors hover:bg-row-hover data-[active=true]:bg-accent"
                    data-active={props.activeSessionId === s().id ? "true" : "false"}
                  >
                    <Show
                      when={renamingId() === s().id}
                      fallback={
                        <>
                          <button
                            type="button"
                            class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent px-1.5 py-1.5 text-left text-xs text-ink"
                            onClick={() => {
                              setOpen(false);
                              props.onSelectSession(s().id);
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
                          <Button
                            variant="icon"
                            size="xs"
                            class="size-6 min-h-0 min-w-0 flex-none rounded-pill text-ink-faint opacity-0 transition-opacity group-hover/csess:opacity-100 focus-visible:opacity-100 hover:text-ink"
                            aria-label={t("workspace.ideAgentRenameSession")}
                            onClick={(e) => {
                              e.stopPropagation();
                              setRenameDraft(s().title || "");
                              setRenamingId(s().id);
                            }}
                          >
                            <Icon name="pencil" />
                          </Button>
                          <Button
                            variant="icon"
                            size="xs"
                            class="size-6 min-h-0 min-w-0 flex-none rounded-pill text-ink-faint opacity-0 transition-opacity group-hover/csess:opacity-100 focus-visible:opacity-100 hover:text-danger"
                            aria-label={t("workspace.ideAgentDeleteSession")}
                            onClick={(e) => {
                              e.stopPropagation();
                              props.onDeleteSession(s().id);
                            }}
                          >
                            <Icon name="trash" />
                          </Button>
                        </>
                      }
                    >
                      <form
                        class="flex flex-1 items-center gap-1 py-0.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          commitRename(s().id);
                        }}
                      >
                        <Input
                          value={renameDraft()}
                          onValueChange={setRenameDraft}
                          class="h-6 flex-1 text-xs"
                          aria-label={t("workspace.ideAgentRenameSession")}
                          ref={(el) =>
                            queueMicrotask(() => {
                              el.focus();
                              el.select();
                            })
                          }
                          onBlur={() => commitRename(s().id)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setRenamingId(undefined);
                          }}
                        />
                      </form>
                    </Show>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </PopoverContent>
      </Popover>

      <div class="flex flex-none items-center gap-0.5">
        <Show when={(props.contextTokens ?? 0) > 0}>
          <button
            type="button"
            class="cursor-pointer rounded-pill border border-line-subtle/75 bg-chrome/60 px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted transition-colors hover:border-line-accent hover:text-ink disabled:opacity-45"
            data-tip={t("workspace.ideAgentCompactTip")}
            disabled={!props.available || props.working}
            onClick={() => props.onCompact()}
          >
            {formatTokenCount(props.contextTokens ?? 0)}
          </button>
        </Show>
        <Show when={props.onToggleDockPosition}>
          {(toggleDock) => (
            <Button
              variant="icon"
              size="xs"
              class="size-7 min-h-0 min-w-0 flex-none rounded-pill text-ink-muted hover:text-ink"
              aria-label={t(
                props.dockPosition === "right"
                  ? "workspace.ideAgentDockLeft"
                  : "workspace.ideAgentDockRight",
              )}
              data-tip={t(
                props.dockPosition === "right"
                  ? "workspace.ideAgentDockLeft"
                  : "workspace.ideAgentDockRight",
              )}
              onClick={() => toggleDock()()}
            >
              <Icon name="columns" />
            </Button>
          )}
        </Show>
        <Button
          variant="icon"
          size="xs"
          class="size-7 min-h-0 min-w-0 flex-none rounded-pill text-ink-muted hover:text-ink"
          aria-label={t("desktop.workspaceNewSession")}
          data-tip={t("desktop.workspaceNewSession")}
          disabled={!props.available}
          onClick={() => props.onNewSession()}
        >
          <Icon name="plus" />
        </Button>
      </div>
    </header>
  );
}

export function IDEAgentSidebar(props: {
  projectID: Accessor<string | undefined>;
  workspaceID: Accessor<string | undefined>;
  canDevelop: Accessor<boolean>;
  active: Accessor<boolean>;
  activeFile?: Accessor<string | undefined> | undefined;
  workspaceFiles?: Accessor<readonly string[]> | undefined;
  dockPosition?: Accessor<"left" | "right"> | undefined;
  onToggleDockPosition?: (() => void) | undefined;
  draftRequest?: Accessor<{ seq: number; text: string } | undefined> | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: { openDiff?: boolean }) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onWakeWorkspace?: (() => void) | undefined;
  onAgentTurnComplete?: (() => void) | undefined;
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
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [interim, setInterim] = createSignal("");
  const [dismissedActiveFile, setDismissedActiveFile] = createSignal<string | undefined>();
  const [pinnedFiles, setPinnedFiles] = createSignal<string[]>([]);
  const [pastedImages, setPastedImages] = createSignal<PastedCodingImage[]>([]);
  const [atQuery, setAtQuery] = createSignal<{ start: number; end: number; query: string }>();
  const [atIndex, setAtIndex] = createSignal(0);

  createChangeEffect(
    () => props.activeFile?.(),
    () => setDismissedActiveFile(undefined),
    { defer: true },
  );

  // Auto-reload clean open Monaco tabs & Git status when a coding turn finishes
  let wasWorking = false;
  createChangeEffect(
    () => coding.isWorking(),
    (working) => {
      if (wasWorking && !working) props.onAgentTurnComplete?.();
      wasWorking = working;
    },
    { defer: true },
  );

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
  const activeFileContext = createMemo(() => {
    const cur = props.activeFile?.();
    return cur && cur !== dismissedActiveFile() ? cur : undefined;
  });
  const allContextFiles = createMemo(() => {
    const active = activeFileContext();
    const list = pinnedFiles();
    return active && !list.includes(active) ? [active, ...list] : list;
  });
  const mentionMatches = createMemo(() => {
    const m = atQuery();
    if (!m) return [];
    const q = m.query.toLowerCase();
    const files = props.workspaceFiles?.() ?? [];
    return (q ? files.filter((f) => f.toLowerCase().includes(q)) : files).slice(0, 8);
  });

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

  function insertMention(path: string) {
    const m = atQuery();
    const el = textareaEl();
    if (!m) return;
    const cur = coding.draft() ?? "";
    const next = `${cur.slice(0, m.start)}@${path} ${cur.slice(m.end)}`;
    coding.setDraft(next);
    setPinnedFiles((prev) => (prev.includes(path) ? prev : [...prev, path].slice(-6)));
    setAtQuery(undefined);
    setAtIndex(0);
    if (el) {
      el.value = next;
      const pos = m.start + path.length + 2;
      el.setSelectionRange(pos, pos);
      resizeComposer(el);
      el.focus({ preventScroll: true });
    }
  }

  function updateAtMention(next: string, el: HTMLTextAreaElement | undefined) {
    const caret = el?.selectionStart ?? next.length;
    const hit = extractAtMention(next, caret);
    setAtQuery(hit);
    setAtIndex(0);
  }

  function submitCodingPrompt(delivery?: "steer" | "queue") {
    const text = (coding.draft() ?? "").trim();
    if (!text || !coding.isAvailable() || !browserOnline()) return;
    if (text === "/compact") {
      coding.setDraft("");
      void coding.compactSession();
      return;
    }
    if (!delivery && coding.isWorking()) delivery = "steer";
    const mode = coding.mode();
    const reasoning = coding.reasoning();
    const files = allContextFiles();
    const prevPinned = pinnedFiles();
    const prevImages = pastedImages();
    const images = prevImages.map(({ dataUrl, name }) => ({
      dataUrl,
      ...(name ? { name } : {}),
    }));
    coding.setDraft("");
    setInterim("");
    setAtQuery(undefined);
    setPinnedFiles([]);
    setPastedImages([]);
    const el = textareaEl();
    if (el) {
      el.value = "";
      resizeComposer(el);
    }
    void coding.sendPrompt(
      {
        text,
        mode,
        reasoning,
        ...(files.length ? { files } : {}),
        ...(images.length ? { images } : {}),
        ...(delivery ? { delivery } : {}),
      },
      () => {
        coding.setDraft(text);
        setPinnedFiles(prevPinned);
        setPastedImages(prevImages);
        if (el) {
          el.value = text;
          resizeComposer(el);
        }
      },
    );
  }

  function handleComposerKeyDown(e: KeyboardEvent) {
    const matches = mentionMatches();
    if (atQuery() && matches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAtIndex((i) => (i + 1) % matches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAtIndex((i) => (i - 1 + matches.length) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const pick = matches[atIndex()];
        if (pick) insertMention(pick);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setAtQuery(undefined);
        return;
      }
    }
    if (isCodingModeShortcut(e)) {
      e.preventDefault();
      coding.setMode(toggleCodingMode(coding.mode()));
      return;
    }
    composerKeyDown(e);
  }

  return (
    <section
      class="ide-agent-sidebar personal-coding-panel flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-label={t("workspace.ideTabAgent")}
    >
      <CodingSessionHeader
        title={activeSessionTitle()}
        branch={view()?.branch}
        contextTokens={view()?.contextTokens}
        activeSessionId={view()?.sessionId}
        sessions={coding.sessions()}
        available={coding.isAvailable()}
        working={coding.isWorking()}
        dockPosition={props.dockPosition?.()}
        onSelectSession={(id) => coding.selectSession(id)}
        onNewSession={() => void coding.newSession()}
        onRenameSession={(id, title) => void coding.renameSession(id, title)}
        onDeleteSession={(id) => void coding.deleteSession(id)}
        onCompact={() => void coding.compactSession()}
        onToggleDockPosition={props.onToggleDockPosition}
      />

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
                when={item().kind === "reasoning" ? item() : undefined}
                fallback={
                  <Show
                    when={item().kind === "activity-group" ? item() : undefined}
                    fallback={(() => {
                      const cur = () => item() as Extract<PersonalThreadItem, { kind: "message" }>;
                      const isUser = () => cur().message.role === "user";
                      return (
                        <div class="group/cmsg relative flex flex-col">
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
                            footer={
                              isUser() && coding.isAvailable() && !coding.isWorking() ? (
                                <div class="mt-0.5 flex justify-end px-1">
                                  <button
                                    type="button"
                                    class="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[11px] text-ink-faint opacity-0 transition-opacity group-hover/cmsg:opacity-100 focus-visible:opacity-100 hover:text-ink [&_svg]:size-3"
                                    aria-label={t("workspace.ideAgentRevertHere")}
                                    data-tip={t("workspace.ideAgentRevertHere")}
                                    onClick={() =>
                                      void coding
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
                    })()}
                  >
                    {(group) => {
                      const grp = () =>
                        group() as Extract<PersonalThreadItem, { kind: "activity-group" }>;
                      return (
                        <>
                          <ChangeAgentActivityGroup
                            messages={grp().messages}
                            stopped={!coding.isWorking()}
                            onNavigate={(message) => {
                              const target = message.activity?.navigation;
                              if (target?.path) props.onOpenFile?.(target.path);
                            }}
                          />
                          <Show when={grp().richTools.length > 0}>
                            <CodingToolOutputs
                              tools={grp().richTools}
                              onOpenFile={(path) => props.onOpenFile?.(path)}
                            />
                          </Show>
                        </>
                      );
                    }}
                  </Show>
                }
              >
                {(r) => (
                  <CodingThinkingBlock
                    reasoning={(r() as Extract<PersonalThreadItem, { kind: "reasoning" }>).text}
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

      {/* Change Receipt + Context Chips + Composer */}
      <div class="relative flex flex-none flex-col border-t border-line-subtle bg-subpane/60">
        {/* @file Autocomplete Popover */}
        <Show when={mentionMatches().length > 0}>
          <div
            class="glass-menu absolute inset-x-2 bottom-full z-30 mb-1.5 grid max-h-48 overflow-y-auto rounded-md border border-glass-border-strong p-1 shadow-float"
            role="listbox"
          >
            <For each={mentionMatches()} keyed={(p) => p}>
              {(path, idx) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={idx() === atIndex() ? "true" : "false"}
                  class="flex w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1 text-left font-mono text-xs text-ink transition-colors hover:bg-row-hover data-[selected=true]:bg-accent data-[selected=true]:text-river-deep"
                  data-selected={idx() === atIndex() ? "true" : "false"}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(path());
                  }}
                >
                  <Icon name="file" />
                  <span class="min-w-0 truncate">{path()}</span>
                </button>
              )}
            </For>
          </div>
        </Show>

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
            onUndoLast={() =>
              void coding.undoLast().then((ok) => ok && props.onAgentTurnComplete?.())
            }
            onDiscard={(path) =>
              void coding.discard(path).then((ok) => ok && props.onAgentTurnComplete?.())
            }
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

        {/* Active File Context + Pinned @files + Pasted Images */}
        <Show when={allContextFiles().length > 0 || pastedImages().length > 0}>
          <div class="flex flex-wrap items-center gap-1.5 border-b border-line-subtle/60 px-2.5 py-1.5">
            <For each={allContextFiles()} keyed={(f) => f}>
              {(file) => (
                <span class="inline-flex max-w-full items-center gap-1 rounded-pill border border-line-subtle bg-chrome/70 py-0.5 pr-1 pl-2 font-mono text-[11px] text-ink-muted [&_svg]:size-3">
                  <Icon name="file" />
                  <span class="max-w-[160px] truncate">{file().split("/").pop() ?? file()}</span>
                  <button
                    type="button"
                    class="inline-grid size-4 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-2.5"
                    aria-label={t("common.remove")}
                    onClick={() => {
                      if (file() === props.activeFile?.()) setDismissedActiveFile(file());
                      setPinnedFiles((prev) => prev.filter((p) => p !== file()));
                    }}
                  >
                    <Icon name="close" />
                  </button>
                </span>
              )}
            </For>
            <For each={pastedImages()} keyed={(img) => img.id}>
              {(img) => (
                <span class="inline-flex items-center gap-1 rounded-sm border border-line-subtle bg-chrome/70 p-0.5 pr-1.5 text-[11px] text-ink-muted">
                  <img
                    src={img().dataUrl}
                    alt={img().name ?? "image"}
                    class="size-5 rounded-xs object-cover"
                  />
                  <span class="max-w-[80px] truncate">{img().name ?? "image"}</span>
                  <button
                    type="button"
                    class="inline-grid size-4 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-2.5"
                    aria-label={t("common.remove")}
                    onClick={() =>
                      setPastedImages((prev) => prev.filter((item) => item.id !== img().id))
                    }
                  >
                    <Icon name="close" />
                  </button>
                </span>
              )}
            </For>
          </div>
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
              updateAtMention(next, el);
            }}
            onPaste={(e) => {
              const files = [...(e.clipboardData?.files ?? [])];
              if (files.some((f) => f.type.startsWith("image/"))) {
                e.preventDefault();
                readImageFiles(files, (img) =>
                  setPastedImages((prev) => [...prev, img].slice(0, 4)),
                );
              }
            }}
            onKeyDown={handleComposerKeyDown}
            ref={setTextareaEl}
          />
          <ChatSkillPicker
            projectID={props.projectID()}
            workType="build"
            scope={coding.sessionKey()}
            textarea={textareaEl}
            disabled={!coding.isAvailable()}
          />
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-0.5">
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

              {/* Reasoning Effort Picker (Low / Medium / High) */}
              <Menu>
                <MenuTrigger
                  type="button"
                  class={MODE_TRIGGER_CLASS}
                  aria-label={t("workspace.ideAgentReasoningAria")}
                  data-tip={t("workspace.ideAgentReasoningAria")}
                  data-tip-speed="quick"
                  disabled={!coding.isAvailable()}
                >
                  <span>
                    {t(
                      REASONING_LEVELS.find((l) => l.id === coding.reasoning())?.labelKey ??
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
                          coding.setReasoning(lvl().id);
                          textareaEl()?.focus({ preventScroll: true });
                        }}
                      >
                        <span class="text-xs text-ink">{t(lvl().labelKey)}</span>
                        <Show when={coding.reasoning() === lvl().id}>
                          <Icon name="check" />
                        </Show>
                      </MenuItem>
                    )}
                  </For>
                </MenuContent>
              </Menu>
            </div>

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
                  } else coding.setDraft(`${untrack(coding.draft) ?? ""} ${tr}`.trim());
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
