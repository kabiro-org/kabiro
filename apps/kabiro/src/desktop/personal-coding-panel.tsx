import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { composerKeyDown, resizeComposer } from "../assistant-interaction";
import { plainErrorMessage } from "../command-error";
import { markdownHTML } from "../editor/client";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { serverCall } from "../server-functions/result";
import {
  diffPersonalCodingFile,
  discardPersonalCoding,
  getPersonalCodingView,
  resetPersonalCoding,
  sendPersonalCodingPrompt,
  shipPersonalCoding,
  stopPersonalCoding,
  undoPersonalCoding,
} from "../server-functions/workspaces";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import type { PersonalCodingSpace, PersonalCodingView } from "../workspace/contracts";
import { observeKabiroRead } from "../zero/reads";
import { StudioFocusChip } from "./studio-focus-chip";

const USER_BUBBLE_CLASS =
  "self-end max-w-[min(86%,38rem)] ml-auto px-3.5 py-2.5 rounded-[18px] rounded-br-[6px] bg-river-deep text-white text-sm leading-relaxed shadow-[0_1px_2px_rgba(0,0,0,0.08)]";

export type StudioQueuedPrompt = {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
};

export function PersonalCodingPanel(props: {
  projectID?: string | undefined;
  workspaceID: string;
  space?: PersonalCodingSpace | undefined;
  focus?: StudioFocus | undefined;
  onClearFocus?: (() => void) | undefined;
  queuedAutoPrompt?: StudioQueuedPrompt | undefined;
  onConsumeAutoPrompt?: (() => void) | undefined;
  onBackToOrchestrator?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onClose?: (() => void) | undefined;
  onToggleExpand?: (() => void) | undefined;
  split?: boolean | undefined;
}) {
  const space = (): PersonalCodingSpace => props.space ?? "ide";
  const [view, setView] = createSignal<PersonalCodingView | undefined>(undefined);
  const [selectedSessionId, setSelectedSessionId] = createSignal<string | undefined>(undefined);
  const [mode, setMode] = createSignal<"build" | "plan">("build");
  const [draft, setDraft] = createSignal("");
  const [sending, setSending] = createSignal(false);
  const [pendingWhileWaking, setPendingWhileWaking] = createSignal<StudioQueuedPrompt | null>(null);
  const [error, setError] = createSignal("");
  const [diffOpen, setDiffOpen] = createSignal(false);
  const [activeDiff, setActiveDiff] = createSignal<{ path: string; diff: string } | null>(null);
  const [diffLoading, setDiffLoading] = createSignal(false);
  const [shipping, setShipping] = createSignal(false);
  const [shippedResult, setShippedResult] = createSignal<{
    ticketId: string;
    branch: string;
  } | null>(null);
  const [actionBusy, setActionBusy] = createSignal(false);

  let threadRef: HTMLDivElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;
  let refreshInFlight = false;

  async function refresh() {
    if (refreshInFlight) return;
    refreshInFlight = true;
    try {
      const next = await serverCall(
        getPersonalCodingView({
          data: [
            props.workspaceID,
            {
              space: space(),
              ...(selectedSessionId() ? { sessionId: selectedSessionId() } : {}),
            },
          ],
        }),
      );
      setView(next);
      if (next.sessionId && !selectedSessionId()) {
        setSelectedSessionId(next.sessionId);
      }
      if (next.lastError) setError(next.lastError);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      refreshInFlight = false;
    }
  }

  // Reset selected session when workspace or space switches
  createEffect(
    () => `${props.workspaceID}:${space()}`,
    () => {
      setSelectedSessionId(undefined);
      setDiffOpen(false);
      setActiveDiff(null);
      setShippedResult(null);
      setError("");
      void refresh();
    },
  );

  // Pure Zero event-driven reactivity (zero setInterval polling!):
  // 1. `lifecycle` fires the exact millisecond the Personal Substrate Actor wakes up (`ready`).
  observeKabiroRead(
    () =>
      props.projectID && props.workspaceID
        ? { projectId: props.projectID, scope: "lifecycle", resourceId: props.projectID }
        : null,
    async () => {
      await refresh();
    },
  );
  // 2. `system` / `agents` fires whenever the server OpenCode SSE watcher mirrors tool/reply/idle updates or git edits.
  observeKabiroRead(
    () =>
      props.projectID && props.workspaceID
        ? {
            projectId: props.projectID,
            scope: space() === "agents" ? "agents" : "system",
            resourceId: props.projectID,
          }
        : null,
    async () => {
      await refresh();
    },
  );

  // Accept incoming Studio quick-add prompts (e.g. "+ Add component -> Redis")
  createEffect(
    () => props.queuedAutoPrompt,
    (incoming) => {
      if (!incoming) return;
      props.onConsumeAutoPrompt?.();
      setMode(incoming.mode);
      void dispatchOrQueue(incoming);
    },
  );

  // Auto-dispatch queued prompt the millisecond the pre-warming workspace becomes ready!
  createEffect(
    () => [view()?.available, pendingWhileWaking()] as const,
    ([available, queued]) => {
      if (!available || !queued || sending()) return;
      setPendingWhileWaking(null);
      void sendPromptNow(queued);
    },
  );

  const isWorking = createMemo(() => view()?.state === "working" || sending());
  const isAvailable = createMemo(() => Boolean(view()?.available));
  const messages = createMemo(() => view()?.messages ?? []);
  const dirtyFiles = createMemo(() => view()?.dirtyFiles ?? []);
  const sessions = createMemo(() => view()?.sessions ?? []);

  createEffect(
    () => messages().length,
    () => {
      queueMicrotask(() => {
        if (threadRef) threadRef.scrollTop = threadRef.scrollHeight;
      });
    },
  );

  async function sendPromptNow(item: StudioQueuedPrompt) {
    setSending(true);
    setError("");
    setShippedResult(null);
    try {
      const next = await serverCall(
        sendPersonalCodingPrompt({
          data: [
            props.workspaceID,
            {
              text: item.text,
              mode: item.mode,
              space: space(),
              ...(selectedSessionId() ? { sessionId: selectedSessionId() } : {}),
              ...(item.focus ? { studioFocus: item.focus } : {}),
            },
          ],
        }),
      );
      setView(next);
      if (next.sessionId) setSelectedSessionId(next.sessionId);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setSending(false);
    }
  }

  async function dispatchOrQueue(item: StudioQueuedPrompt) {
    if (!isAvailable()) {
      setPendingWhileWaking(item);
      return;
    }
    await sendPromptNow(item);
  }

  async function submit(event?: Event) {
    event?.preventDefault();
    const text = draft().trim();
    if (!text || sending()) return;
    setDraft("");
    if (textareaRef) {
      textareaRef.value = "";
      resizeComposer(textareaRef);
    }
    await dispatchOrQueue({
      text,
      mode: mode(),
      ...(props.focus ? { focus: props.focus } : {}),
    });
  }

  async function handleStop() {
    try {
      const next = await serverCall(
        stopPersonalCoding({
          data: [
            props.workspaceID,
            {
              space: space(),
              ...(selectedSessionId() ? { sessionId: selectedSessionId() } : {}),
            },
          ],
        }),
      );
      setView(next);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  async function handleNewSession() {
    setError("");
    setShippedResult(null);
    try {
      const next = await serverCall(
        resetPersonalCoding({ data: [props.workspaceID, { space: space() }] }),
      );
      setView(next);
      setSelectedSessionId(next.sessionId ?? undefined);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  async function handleUndoLast() {
    if (actionBusy()) return;
    setActionBusy(true);
    setError("");
    try {
      const next = await serverCall(
        undoPersonalCoding({
          data: [
            props.workspaceID,
            {
              space: space(),
              ...(selectedSessionId() ? { sessionId: selectedSessionId() } : {}),
            },
          ],
        }),
      );
      setView(next);
      setActiveDiff(null);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleDiscard(path?: string) {
    if (actionBusy()) return;
    setActionBusy(true);
    setError("");
    try {
      const next = await serverCall(
        discardPersonalCoding({
          data: [
            props.workspaceID,
            path,
            {
              space: space(),
              ...(selectedSessionId() ? { sessionId: selectedSessionId() } : {}),
            },
          ],
        }),
      );
      setView(next);
      if (!path || activeDiff()?.path === path) setActiveDiff(null);
      if ((next.dirtyFiles?.length ?? 0) === 0) setDiffOpen(false);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setActionBusy(false);
    }
  }

  async function openFileDiff(path: string) {
    if (activeDiff()?.path === path) {
      setActiveDiff(null);
      return;
    }
    setDiffLoading(true);
    try {
      const res = await serverCall(diffPersonalCodingFile({ data: [props.workspaceID, path] }));
      setActiveDiff(res);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setDiffLoading(false);
    }
  }

  async function handleShipToReview() {
    if (shipping() || dirtyFiles().length === 0) return;
    setShipping(true);
    setError("");
    try {
      const title = view()?.sessionTitle;
      const res = await serverCall(
        shipPersonalCoding({
          data: [
            props.workspaceID,
            {
              space: space(),
              ...(title ? { title } : {}),
            },
          ],
        }),
      );
      setShippedResult({ ticketId: res.ticketId, branch: res.branch });
      setDiffOpen(false);
      setActiveDiff(null);
      await refresh();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setShipping(false);
    }
  }

  const spaceLabel = () =>
    space() === "system"
      ? t("desktop.system")
      : space() === "agents"
        ? t("desktop.agents")
        : t("desktop.ide");

  return (
    <div class="chat-unified-shell flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      {/* Calm 44px Header matching Orchestrator */}
      <div class="desktop-pane-header chat-unified-header flex items-center justify-between gap-2 min-h-[44px] py-1.5 px-2.5 border-b border-line-subtle">
        <div class="flex items-center gap-1.5 min-w-0">
          <Show when={props.onBackToOrchestrator}>
            <button
              type="button"
              class="inline-grid place-items-center size-[28px] min-h-[28px] border border-transparent rounded-sm bg-transparent text-ink-muted cursor-pointer hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
              aria-label={t("desktop.backToOrchestrator")}
              title={t("desktop.backToOrchestrator")}
              onClick={() => props.onBackToOrchestrator?.()}
            >
              <span aria-hidden="true">←</span>
            </button>
          </Show>

          <Menu>
            <MenuTrigger class="inline-flex items-center gap-1.5 h-[30px] px-2 border border-transparent rounded-sm bg-transparent text-ink font-sans text-sm font-semibold leading-none cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:border-line-subtle [&_svg]:size-3.5">
              <span class="text-river-deep">
                <Icon
                  name={space() === "system" ? "system" : space() === "agents" ? "agents" : "ide"}
                />
              </span>
              <span class="truncate max-w-[130px]">{spaceLabel()}</span>
              <Icon name="chevron" />
            </MenuTrigger>
            <MenuContent align="start" class="w-60">
              <MenuItem value="new-session" onSelect={() => void handleNewSession()}>
                + {t("desktop.workspaceNewSession")}
              </MenuItem>
              <Show when={sessions().length > 0}>
                <div class="px-2 pt-2 pb-1 font-mono text-[10px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                  {t("desktop.workspaceSessions")}
                </div>
                <For each={sessions().slice(0, 10)}>
                  {(s) => (
                    <MenuItem
                      value={s.id}
                      onSelect={() => {
                        setSelectedSessionId(s.id);
                        void refresh();
                      }}
                    >
                      <span class="truncate">
                        {s.id === view()?.sessionId ? `✓ ${s.title}` : s.title}
                      </span>
                    </MenuItem>
                  )}
                </For>
              </Show>
            </MenuContent>
          </Menu>

          <span
            class={`size-1.5 flex-none rounded-full ${
              isWorking()
                ? "animate-pulse bg-river-deep"
                : isAvailable()
                  ? "bg-[var(--color-success)]"
                  : "animate-pulse bg-[var(--color-warning)]"
            }`}
            title={isAvailable() ? "Workspace ready" : t("desktop.workspaceWaking")}
          />
        </div>

        <div class="flex items-center gap-1 flex-none">
          <fieldset
            class="m-0 inline-flex rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] p-0.5 text-[11px]"
            aria-label="Coding mode"
          >
            <button
              type="button"
              class={`px-2 py-0.5 rounded-[4px] border-0 cursor-pointer font-medium transition-colors ${
                mode() === "build"
                  ? "bg-card text-ink shadow-xs"
                  : "bg-transparent text-ink-muted hover:text-ink"
              }`}
              onClick={() => setMode("build")}
            >
              Build
            </button>
            <button
              type="button"
              class={`px-2 py-0.5 rounded-[4px] border-0 cursor-pointer font-medium transition-colors ${
                mode() === "plan"
                  ? "bg-card text-ink shadow-xs"
                  : "bg-transparent text-ink-muted hover:text-ink"
              }`}
              onClick={() => setMode("plan")}
            >
              Plan
            </button>
          </fieldset>

          <Show when={props.onToggleExpand}>
            {(onToggleExpand) => (
              <button
                type="button"
                class="bare-icon window-utility-button"
                aria-label={props.split ? t("desktop.expandChatAria") : t("desktop.dockChatAria")}
                title={props.split ? t("desktop.expandToFullWidth") : t("desktop.dockAsSidePanel")}
                onClick={() => onToggleExpand()()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <Show
                    when={!props.split}
                    fallback={<path d="M15 4h5v5m0-5-6 6M9 20H4v-5m0 5 6-6" />}
                  >
                    <path d="M14 10h5V5m-5 5 6-6M10 14H5v5m5-5-6 6" />
                  </Show>
                </svg>
              </button>
            )}
          </Show>
          <Show when={props.onClose}>
            <button
              type="button"
              class="bare-icon window-utility-button"
              aria-label={t("desktop.closeAssistant")}
              title={t("desktop.closeAssistant")}
              onClick={() => props.onClose?.()}
            >
              <Icon name="close" />
            </button>
          </Show>
        </div>
      </div>

      {/* Transcript (renders 0ms from Postgres cache even while waking) */}
      <div ref={threadRef} class="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-3">
        <Show when={shippedResult()}>
          {(shipped) => (
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line-subtle bg-success-surface px-3 py-2 text-xs text-[var(--color-success)]">
              <span class="font-medium">
                {t("desktop.workspaceShippedReview")} ({shipped().branch})
              </span>
              <Show when={props.onOpenTicket}>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
                  onClick={() => props.onOpenTicket?.(shipped().ticketId)}
                >
                  {t("desktop.systemOpenTicket")} →
                </button>
              </Show>
            </div>
          )}
        </Show>

        <Show
          when={messages().length > 0 || pendingWhileWaking()}
          fallback={
            <div class="my-auto flex flex-col items-center justify-center gap-2 text-center px-4 py-8">
              <span class="inline-grid place-items-center size-10 rounded-full bg-accent text-river-deep [&_svg]:size-5">
                <Icon
                  name={space() === "system" ? "system" : space() === "agents" ? "agents" : "ide"}
                />
              </span>
              <h3 class="m-0 text-sm font-semibold text-ink">
                {space() === "system"
                  ? "Live System Coding"
                  : space() === "agents"
                    ? "Live Agents Coding"
                    : "Personal Coding"}
              </h3>
              <p class="m-0 max-w-xs text-xs text-ink-muted leading-relaxed">
                {space() === "system"
                  ? "Edit infra/index.ts, wire OTel, and run checks directly in your workspace. Ship to Review in one click."
                  : space() === "agents"
                    ? "Edit Mastra agents, tools, and workflows directly in your workspace and test them live."
                    : "Edit files, run checks, and iterate directly inside your workspace."}
              </p>
            </div>
          }
        >
          <For each={messages()}>
            {(msg) => (
              <Show
                when={msg.role === "user"}
                fallback={
                  <article class="flex flex-col gap-1.5 text-sm leading-relaxed text-ink">
                    <Show when={msg.tools.length > 0}>
                      <div class="flex flex-wrap gap-1">
                        <For each={msg.tools}>
                          {(tool) => (
                            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm bg-card-subtle border border-line-subtle font-mono text-[11px] text-ink-muted">
                              <span
                                class={
                                  tool.status === "error"
                                    ? "text-danger"
                                    : tool.status === "running" || tool.status === "pending"
                                      ? "text-river-deep"
                                      : "text-ink-faint"
                                }
                              >
                                •
                              </span>
                              <span>{tool.title || tool.name}</span>
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>
                    <Show when={msg.text}>
                      <div
                        class="prose-compact text-sm leading-relaxed text-ink [&_p]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-code [&_pre]:p-2.5 [&_code]:font-mono [&_code]:text-[12px]"
                        innerHTML={markdownHTML(msg.text)}
                      />
                    </Show>
                  </article>
                }
              >
                <article class={USER_BUBBLE_CLASS}>
                  <Show when={msg.studioFocus}>
                    {(focus) => <StudioFocusChip focus={focus()} inline />}
                  </Show>
                  <div class="whitespace-pre-wrap">{msg.text}</div>
                </article>
              </Show>
            )}
          </For>

          <Show when={pendingWhileWaking()}>
            {(queued) => (
              <div class="flex flex-col items-end gap-1">
                <article class={`${USER_BUBBLE_CLASS} opacity-80`}>
                  <Show when={queued().focus}>
                    {(focus) => <StudioFocusChip focus={focus()} inline />}
                  </Show>
                  <div class="whitespace-pre-wrap">{queued().text}</div>
                </article>
                <span class="font-mono text-[11px] text-ink-faint">
                  {t("desktop.workspaceWaking")}
                </span>
              </div>
            )}
          </Show>

          <Show when={isWorking()}>
            <div class="flex items-center gap-2 text-xs text-ink-muted">
              <span class="size-2 rounded-full bg-river-deep animate-pulse" />
              <span>Working in workspace…</span>
            </div>
          </Show>
        </Show>
      </div>

      {/* Footer: 1-Line Dirty-Tree Bar + Composer */}
      <div class="flex flex-col gap-2 px-3 pb-3 pt-1">
        <Show when={error()}>
          {(msg) => (
            <p class="m-0 px-3 py-2 rounded-[8px] border border-line-danger bg-danger-surface text-xs text-danger">
              {msg()}
            </p>
          )}
        </Show>

        {/* Compact 1-line Dirty-Tree Keep / Undo / Discard / Ship Bar */}
        <Show when={dirtyFiles().length > 0}>
          <div class="overflow-hidden rounded-[8px] border border-line-subtle bg-card/90 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
              <div class="flex items-center gap-2 font-mono text-[11px] text-ink-soft">
                <span class="size-1.5 rounded-full bg-river-deep" />
                <span>
                  {t("desktop.workspaceFilesChanged", { count: String(dirtyFiles().length) })}
                </span>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-river-deep hover:underline"
                  onClick={() => setDiffOpen((v) => !v)}
                >
                  {t("desktop.workspaceDiff")}
                </button>
              </div>
              <div class="flex items-center gap-2">
                <Show when={view()?.canUndoLast}>
                  <button
                    type="button"
                    disabled={actionBusy() || isWorking()}
                    class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-45"
                    onClick={() => void handleUndoLast()}
                  >
                    {t("desktop.workspaceUndoLast")}
                  </button>
                </Show>
                <button
                  type="button"
                  disabled={actionBusy() || isWorking()}
                  class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-faint hover:text-danger disabled:opacity-45"
                  onClick={() => void handleDiscard()}
                >
                  {t("desktop.workspaceDiscardAll")}
                </button>
                <button
                  type="button"
                  disabled={shipping() || isWorking()}
                  class="inline-flex h-6 cursor-pointer items-center rounded-[5px] border-0 bg-river-deep px-2 text-[11px] font-medium text-white shadow-none hover:opacity-90 disabled:opacity-45"
                  onClick={() => void handleShipToReview()}
                >
                  {shipping() ? t("desktop.workspaceShipping") : t("desktop.workspaceShipToReview")}
                </button>
              </div>
            </div>

            <Show when={diffOpen()}>
              <div class="grid max-h-56 gap-1 overflow-y-auto border-t border-line-subtle bg-window/65 p-2">
                <For each={dirtyFiles()}>
                  {(file) => (
                    <div class="grid gap-1">
                      <div class="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1 font-mono text-[11px] hover:bg-code/70">
                        <button
                          type="button"
                          class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-ink"
                          onClick={() => void openFileDiff(file.path)}
                        >
                          <span class="mr-1.5 text-ink-faint">
                            {file.status === "untracked" || file.status === "added"
                              ? "+"
                              : file.status === "deleted"
                                ? "-"
                                : "~"}
                          </span>
                          {file.path}
                        </button>
                        <button
                          type="button"
                          disabled={actionBusy()}
                          class="flex-none cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] text-ink-faint hover:text-danger"
                          onClick={() => void handleDiscard(file.path)}
                        >
                          Discard
                        </button>
                      </div>
                      <Show when={activeDiff()?.path === file.path}>
                        <pre class="m-0 max-h-40 overflow-auto rounded-[6px] bg-code p-2 font-mono text-[10.5px] leading-snug text-ink-soft">
                          {diffLoading() ? "Loading diff…" : activeDiff()?.diff || "No diff"}
                        </pre>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>

        {/* Glass Composer with Focus Chip */}
        <form
          class="flex flex-col rounded-[14px] border border-line-subtle bg-card shadow-control focus-within:border-line-accent"
          onSubmit={(e) => void submit(e)}
        >
          <Show when={props.focus}>
            {(focus) => (
              <div class="flex items-center gap-1.5 px-3 pt-2.5 pb-0">
                <StudioFocusChip focus={focus()} onClear={props.onClearFocus} />
              </div>
            )}
          </Show>
          <textarea
            ref={textareaRef}
            name="message"
            rows={1}
            class="w-full resize-none border-0 bg-transparent px-3 pt-2.5 pb-1 text-sm text-ink placeholder:text-ink-faint focus:outline-none max-h-40"
            placeholder={
              mode() === "plan"
                ? `Plan ${spaceLabel().toLowerCase()} changes…`
                : `Edit ${spaceLabel().toLowerCase()} live…`
            }
            value={draft()}
            onInput={(e) => {
              setDraft(e.currentTarget.value);
              resizeComposer(e.currentTarget);
            }}
            onKeyDown={(e) => composerKeyDown(e)}
          />
          <div class="flex items-center justify-between px-2.5 pb-2 pt-1">
            <span class="font-mono text-[10.5px] text-ink-faint">
              {!isAvailable()
                ? t("desktop.workspaceWaking")
                : view()?.branch
                  ? `${mode() === "plan" ? "Plan" : "Build"} · ${view()?.branch}`
                  : mode() === "plan"
                    ? "Plan · Read-only"
                    : "Build · Live workspace"}
            </span>
            <Show
              when={isWorking()}
              fallback={
                <button
                  type="submit"
                  class="inline-grid place-items-center size-7 rounded-full border-0 bg-river-deep text-white cursor-pointer disabled:opacity-35 [&_svg]:size-3.5"
                  disabled={!draft().trim()}
                  aria-label="Send"
                >
                  <Icon name="send" />
                </button>
              }
            >
              <button
                type="button"
                class="inline-flex items-center gap-1 h-7 px-2.5 rounded-full border border-line-strong bg-card text-xs font-medium text-ink cursor-pointer hover:bg-chrome-hover"
                onClick={() => void handleStop()}
              >
                <Icon name="stop" />
                <span>Stop</span>
              </button>
            </Show>
          </div>
        </form>
      </div>
    </div>
  );
}
