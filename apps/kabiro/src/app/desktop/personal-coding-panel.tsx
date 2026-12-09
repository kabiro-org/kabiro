import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingMessage,
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
  PersonalCodingView,
} from "../../coding/workspace/contracts";
import { markdownHTML } from "../../planning/editor/client";
import {
  diffPersonalCodingFile,
  discardPersonalCoding,
  getPersonalCodingView,
  resetPersonalCoding,
  sendPersonalCodingPrompt,
  shipPersonalCoding,
  stopPersonalCoding,
  undoPersonalCoding,
} from "../../platform/server-functions/personal-coding";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { observeKabiroRead, useKabiroReadStatus } from "../realtime/reads";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { composerKeyDown, resizeComposer } from "./assistant-interaction";
import type { ComposerRequest } from "./kabiro-view-models";
import { StudioFocusChip } from "./studio-focus-chip";
import { WindowExpandCloseControls } from "./window-header";

export type StudioQueuedPrompt = {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
};

type PersonalCodingPanelProps = {
  projectID?: string | undefined;
  workspaceID: string;
  space?: PersonalCodingSpace | undefined;
  focus?: StudioFocus | undefined;
  onClearFocus?: (() => void) | undefined;
  queuedAutoPrompt?: StudioQueuedPrompt | undefined;
  onConsumeAutoPrompt?: (() => void) | undefined;
  composerRequest?: ComposerRequest | undefined;
  onConsumeComposerRequest?: ((nonce: number) => void) | undefined;
  onBackToOrchestrator?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onClose?: (() => void) | undefined;
  onToggleExpand?: (() => void) | undefined;
  split?: boolean | undefined;
};

function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

function buildReadScope(projectID: string | undefined, workspaceID: string) {
  return projectID && workspaceID
    ? { projectId: projectID, scope: "personal-coding" as const, resourceId: workspaceID }
    : null;
}

export function PersonalCodingPanel(props: PersonalCodingPanelProps) {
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

  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let threadRef: HTMLDivElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;
  let refreshInFlight = false;
  let refreshDirty = false;
  let refreshGeneration = 0;

  const sessionOptions = () => {
    const sessionId = selectedSessionId();
    return {
      space: space(),
      ...(sessionId ? { sessionId } : {}),
    };
  };

  async function runGuarded(
    task: () => Promise<void>,
    options?: {
      busy?: { get: () => boolean; set: (value: boolean) => void };
      clearError?: boolean;
    },
  ) {
    if (options?.busy?.get()) return;
    options?.busy?.set(true);
    if (options?.clearError) setError("");
    try {
      await task();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      options?.busy?.set(false);
    }
  }

  async function refresh() {
    if (refreshInFlight) {
      refreshDirty = true;
      return;
    }
    refreshInFlight = true;
    try {
      do {
        refreshDirty = false;
        const workspaceID = props.workspaceID;
        const currentSpace = space();
        const generation = refreshGeneration;
        const next = await serverCall(
          getPersonalCodingView({ data: [workspaceID, sessionOptions()] }),
        );
        if (
          generation !== refreshGeneration ||
          props.workspaceID !== workspaceID ||
          space() !== currentSpace
        ) {
          continue;
        }
        setView(next);
        if (next.sessionId && !selectedSessionId()) setSelectedSessionId(next.sessionId);
        if (next.lastError) setError(next.lastError);
      } while (refreshDirty);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      refreshInFlight = false;
    }
  }

  const sendPromptNow = (item: StudioQueuedPrompt) =>
    runGuarded(
      async () => {
        setShippedResult(null);
        const next = await serverCall(
          sendPersonalCodingPrompt({
            data: [
              props.workspaceID,
              {
                text: item.text,
                mode: item.mode,
                ...sessionOptions(),
                ...(item.focus ? { studioFocus: item.focus } : {}),
              },
            ],
          }),
        );
        setView(next);
        if (next.sessionId) setSelectedSessionId(next.sessionId);
      },
      { busy: { get: sending, set: setSending }, clearError: true },
    );

  const stop = () =>
    runGuarded(async () => {
      setView(
        await serverCall(stopPersonalCoding({ data: [props.workspaceID, sessionOptions()] })),
      );
    });

  const newSession = () =>
    runGuarded(
      async () => {
        setShippedResult(null);
        const next = await serverCall(
          resetPersonalCoding({ data: [props.workspaceID, { space: space() }] }),
        );
        setView(next);
        setSelectedSessionId(next.sessionId ?? undefined);
      },
      { clearError: true },
    );

  const undoLast = () =>
    runGuarded(
      async () => {
        const next = await serverCall(
          undoPersonalCoding({ data: [props.workspaceID, sessionOptions()] }),
        );
        setView(next);
        setActiveDiff(null);
      },
      { busy: { get: actionBusy, set: setActionBusy }, clearError: true },
    );

  const discard = (path?: string) =>
    runGuarded(
      async () => {
        const next = await serverCall(
          discardPersonalCoding({ data: [props.workspaceID, path, sessionOptions()] }),
        );
        setView(next);
        if (!path || activeDiff()?.path === path) setActiveDiff(null);
        if ((next.dirtyFiles?.length ?? 0) === 0) setDiffOpen(false);
      },
      { busy: { get: actionBusy, set: setActionBusy }, clearError: true },
    );

  async function openFileDiff(path: string) {
    if (activeDiff()?.path === path) {
      setActiveDiff(null);
      return;
    }
    await runGuarded(
      async () => {
        setActiveDiff(
          await serverCall(diffPersonalCodingFile({ data: [props.workspaceID, path] })),
        );
      },
      { busy: { get: () => false, set: setDiffLoading } },
    );
  }

  const shipToReview = () => {
    if ((view()?.dirtyFiles.length ?? 0) === 0) return Promise.resolve();
    return runGuarded(
      async () => {
        const title = view()?.sessionTitle;
        const res = await serverCall(
          shipPersonalCoding({
            data: [props.workspaceID, { space: space(), ...(title ? { title } : {}) }],
          }),
        );
        setShippedResult({ ticketId: res.ticketId, branch: res.branch });
        setDiffOpen(false);
        setActiveDiff(null);
        await refresh();
      },
      { busy: { get: shipping, set: setShipping }, clearError: true },
    );
  };

  const hasReadProvider = Boolean(useKabiroReadStatus());
  let lastObservedWorkspaceID: string | undefined;

  createEffect(
    () => [props.workspaceID, space()] as const,
    ([workspaceID]) => {
      refreshGeneration++;
      setSelectedSessionId(undefined);
      setDiffOpen(false);
      setActiveDiff(null);
      setShippedResult(null);
      setError("");
      const workspaceChanged = lastObservedWorkspaceID !== workspaceID;
      lastObservedWorkspaceID = workspaceID;
      if (!hasReadProvider || !props.projectID || !workspaceChanged) void refresh();
    },
  );

  // Scoped personal-coding SSE reactivity (never re-fetches on unrelated project lifecycle events).
  observeKabiroRead(() => buildReadScope(props.projectID, props.workspaceID), refresh);

  const isWorking = createMemo(() => view()?.state === "working" || sending());
  const isAvailable = createMemo(() => Boolean(view()?.available));
  const messages = createMemo(() => view()?.messages ?? []);
  const dirtyFiles = createMemo(() => view()?.dirtyFiles ?? []);
  const sessions = createMemo(() => view()?.sessions ?? []);

  const dispatchOrQueue = (item: StudioQueuedPrompt) =>
    isAvailable() ? sendPromptNow(item) : Promise.resolve(void setPendingWhileWaking(item));

  createEffect(
    () => props.queuedAutoPrompt,
    (incoming) => {
      if (!incoming) return;
      props.onConsumeAutoPrompt?.();
      setMode(incoming.mode);
      void dispatchOrQueue(incoming);
    },
  );
  createEffect(
    () => [view()?.available, pendingWhileWaking()] as const,
    ([available, queued]) => {
      if (!available || !queued || sending()) return;
      setPendingWhileWaking(null);
      void sendPromptNow(queued);
    },
  );
  createEffect(
    () => [props.composerRequest, textareaElement()] as const,
    ([request, textarea]) => {
      if (!request || !textarea) return;
      const nextText = request.text;
      if (nextText && (request.replace || !untrack(draft).trim())) {
        setDraft(nextText);
        queueMicrotask(() => {
          resizeComposer(textarea);
          if (request.replace) {
            textarea.setSelectionRange(nextText.length, nextText.length);
          }
        });
      }
      if (request.focus && !textarea.disabled) {
        textarea.focus({ preventScroll: true });
      }
      props.onConsumeComposerRequest?.(request.nonce);
    },
  );
  createEffect(
    () => messages().length,
    () => {
      queueMicrotask(() => {
        if (threadRef) threadRef.scrollTop = threadRef.scrollHeight;
      });
    },
  );

  async function submit(event?: Event) {
    event?.preventDefault();
    const text = draft().trim();
    if (!text || sending()) return;
    setDraft("");
    if (textareaRef) {
      textareaRef.value = "";
      resizeComposer(textareaRef);
    }
    await dispatchOrQueue({ text, mode: mode(), ...(props.focus ? { focus: props.focus } : {}) });
  }

  return (
    <div class="chat-unified-shell flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <PersonalCodingHeader
        space={space()}
        sessions={sessions()}
        activeSessionId={view()?.sessionId}
        mode={mode()}
        isWorking={isWorking()}
        isAvailable={isAvailable()}
        split={props.split}
        onSelectMode={setMode}
        onSelectSession={(id) => {
          setSelectedSessionId(id);
          void refresh();
        }}
        onNewSession={() => void newSession()}
        onBackToOrchestrator={props.onBackToOrchestrator}
        onToggleExpand={props.onToggleExpand}
        onClose={props.onClose}
      />

      <PersonalCodingThread
        ref={(el) => {
          threadRef = el;
        }}
        space={space()}
        messages={messages()}
        pendingWhileWaking={pendingWhileWaking()}
        shippedResult={shippedResult()}
        isWorking={isWorking()}
        onOpenTicket={props.onOpenTicket}
      />

      <PersonalCodingComposer
        space={space()}
        mode={mode()}
        draft={draft()}
        error={error()}
        isAvailable={isAvailable()}
        isWorking={isWorking()}
        branch={view()?.branch}
        focus={props.focus}
        onClearFocus={props.onClearFocus}
        dirtyFiles={dirtyFiles()}
        canUndoLast={Boolean(view()?.canUndoLast)}
        diffOpen={diffOpen()}
        activeDiff={activeDiff()}
        diffLoading={diffLoading()}
        actionBusy={actionBusy()}
        shipping={shipping()}
        textareaRef={(el) => {
          textareaRef = el;
          setTextareaElement(el);
        }}
        onDraftInput={setDraft}
        onSubmit={(e) => void submit(e)}
        onStop={() => void stop()}
        onToggleDiff={() => setDiffOpen((v) => !v)}
        onUndoLast={() => void undoLast()}
        onDiscard={(path) => void discard(path)}
        onOpenFileDiff={(path) => void openFileDiff(path)}
        onShipToReview={() => void shipToReview()}
      />
    </div>
  );
}

function spaceLabelFor(space: PersonalCodingSpace): string {
  if (space === "system") return t("desktop.system");
  if (space === "agents") return t("desktop.agents");
  return t("desktop.ide");
}

function spaceIconFor(space: PersonalCodingSpace): "system" | "agents" | "ide" {
  if (space === "system") return "system";
  if (space === "agents") return "agents";
  return "ide";
}

function PersonalCodingHeader(props: {
  space: PersonalCodingSpace;
  sessions: readonly PersonalCodingSessionSummary[];
  activeSessionId: string | null | undefined;
  mode: "build" | "plan";
  isWorking: boolean;
  isAvailable: boolean;
  split?: boolean | undefined;
  onSelectMode: (mode: "build" | "plan") => void;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onBackToOrchestrator?: (() => void) | undefined;
  onToggleExpand?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}) {
  return (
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
              <Icon name={spaceIconFor(props.space)} />
            </span>
            <span class="truncate max-w-[130px]">{spaceLabelFor(props.space)}</span>
            <Icon name="chevron" />
          </MenuTrigger>
          <MenuContent align="start" class="w-60">
            <MenuItem value="new-session" onSelect={() => props.onNewSession()}>
              + {t("desktop.workspaceNewSession")}
            </MenuItem>
            <Show when={props.sessions.length > 0}>
              <div class="px-2 pt-2 pb-1 font-mono text-[10px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                {t("desktop.workspaceSessions")}
              </div>
              <For each={props.sessions.slice(0, 10)}>
                {(s) => (
                  <MenuItem value={s.id} onSelect={() => props.onSelectSession(s.id)}>
                    <span class="truncate">
                      {s.id === props.activeSessionId ? `✓ ${s.title}` : s.title}
                    </span>
                  </MenuItem>
                )}
              </For>
            </Show>
          </MenuContent>
        </Menu>

        <span
          class={`size-1.5 flex-none rounded-full ${
            props.isWorking
              ? "animate-pulse bg-river-deep"
              : props.isAvailable
                ? "bg-[var(--color-success)]"
                : "animate-pulse bg-[var(--color-warning)]"
          }`}
          title={props.isAvailable ? "Workspace ready" : t("desktop.workspaceWaking")}
        />
      </div>

      <div class="flex items-center gap-1 flex-none">
        <fieldset
          class="m-0 inline-flex rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] p-0.5 text-[11px]"
          aria-label="Coding mode"
        >
          <For each={["build", "plan"] as const}>
            {(option) => (
              <button
                type="button"
                class={`px-2 py-0.5 rounded-[4px] border-0 cursor-pointer font-medium transition-colors ${
                  props.mode === option
                    ? "bg-card text-ink shadow-xs"
                    : "bg-transparent text-ink-muted hover:text-ink"
                }`}
                onClick={() => props.onSelectMode(option)}
              >
                {option === "build" ? "Build" : "Plan"}
              </button>
            )}
          </For>
        </fieldset>

        <WindowExpandCloseControls
          split={props.split}
          onToggleExpand={props.onToggleExpand}
          onClose={props.onClose}
        />
      </div>
    </div>
  );
}

const USER_BUBBLE_CLASS =
  "self-end max-w-[min(86%,38rem)] ml-auto px-3.5 py-2.5 rounded-[18px] rounded-br-[6px] bg-river-deep text-white text-sm leading-relaxed shadow-[0_1px_2px_rgba(0,0,0,0.08)]";

function emptyStateCopy(space: PersonalCodingSpace): { heading: string; description: string } {
  if (space === "system") {
    return {
      heading: "Live System Coding",
      description:
        "Edit infra/index.ts, wire OTel, and run checks directly in your workspace. Ship to Review in one click.",
    };
  }
  if (space === "agents") {
    return {
      heading: "Live Agents Coding",
      description:
        "Edit Mastra agents, tools, and workflows directly in your workspace and test them live.",
    };
  }
  return {
    heading: "Personal Coding",
    description: "Edit files, run checks, and iterate directly inside your workspace.",
  };
}

function AssistantMessageArticle(props: { message: PersonalCodingMessage }) {
  return (
    <article class="flex flex-col gap-1.5 text-sm leading-relaxed text-ink">
      <Show when={props.message.tools.length > 0}>
        <div class="flex flex-wrap gap-1">
          <For each={props.message.tools}>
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
      <Show when={props.message.text}>
        <div
          class="prose-compact text-sm leading-relaxed text-ink [&_p]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-code [&_pre]:p-2.5 [&_code]:font-mono [&_code]:text-[12px]"
          innerHTML={markdownHTML(props.message.text)}
        />
      </Show>
    </article>
  );
}

function PersonalCodingThread(props: {
  ref?: ((el: HTMLDivElement) => void) | undefined;
  space: PersonalCodingSpace;
  messages: readonly PersonalCodingMessage[];
  pendingWhileWaking: { text: string; focus?: StudioFocus | undefined } | null;
  shippedResult: { ticketId: string; branch: string } | null;
  isWorking: boolean;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
}) {
  const emptyCopy = () => emptyStateCopy(props.space);

  return (
    <div ref={props.ref} class="flex-1 min-h-0 overflow-y-auto px-4 py-4 flex flex-col gap-3">
      <Show when={props.shippedResult}>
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
        when={props.messages.length > 0 || props.pendingWhileWaking}
        fallback={
          <div class="my-auto flex flex-col items-center justify-center gap-2 text-center px-4 py-8">
            <span class="inline-grid place-items-center size-10 rounded-full bg-accent text-river-deep [&_svg]:size-5">
              <Icon name={spaceIconFor(props.space)} />
            </span>
            <h3 class="m-0 text-sm font-semibold text-ink">{emptyCopy().heading}</h3>
            <p class="m-0 max-w-xs text-xs text-ink-muted leading-relaxed">
              {emptyCopy().description}
            </p>
          </div>
        }
      >
        <For each={props.messages}>
          {(msg) => (
            <Show when={msg.role === "user"} fallback={<AssistantMessageArticle message={msg} />}>
              <article class={USER_BUBBLE_CLASS}>
                <Show when={msg.studioFocus}>
                  {(focus) => <StudioFocusChip focus={focus()} inline />}
                </Show>
                <div class="whitespace-pre-wrap">{msg.text}</div>
              </article>
            </Show>
          )}
        </For>

        <Show when={props.pendingWhileWaking}>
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

        <Show when={props.isWorking}>
          <div class="flex items-center gap-2 text-xs text-ink-muted">
            <span class="size-2 rounded-full bg-river-deep animate-pulse" />
            <span>Working in workspace…</span>
          </div>
        </Show>
      </Show>
    </div>
  );
}

function dirtyFileMarker(status: PersonalCodingDirtyFile["status"]): string {
  if (status === "untracked" || status === "added") return "+";
  if (status === "deleted") return "-";
  return "~";
}

function PersonalCodingDirtyBar(props: {
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  isWorking: boolean;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
}) {
  return (
    <div class="overflow-hidden rounded-[8px] border border-line-subtle bg-card/90 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <div class="flex items-center gap-2 font-mono text-[11px] text-ink-soft">
          <span class="size-1.5 rounded-full bg-river-deep" />
          <span>
            {t("desktop.workspaceFilesChanged", { count: String(props.dirtyFiles.length) })}
          </span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-river-deep hover:underline"
            onClick={() => props.onToggleDiff()}
          >
            {t("desktop.workspaceDiff")}
          </button>
        </div>
        <div class="flex items-center gap-2">
          <Show when={props.canUndoLast}>
            <button
              type="button"
              disabled={props.actionBusy || props.isWorking}
              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-45"
              onClick={() => props.onUndoLast()}
            >
              {t("desktop.workspaceUndoLast")}
            </button>
          </Show>
          <button
            type="button"
            disabled={props.actionBusy || props.isWorking}
            class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-faint hover:text-danger disabled:opacity-45"
            onClick={() => props.onDiscard()}
          >
            {t("desktop.workspaceDiscardAll")}
          </button>
          <button
            type="button"
            disabled={props.shipping || props.isWorking}
            class="inline-flex h-6 cursor-pointer items-center rounded-[5px] border-0 bg-river-deep px-2 text-[11px] font-medium text-white shadow-none hover:opacity-90 disabled:opacity-45"
            onClick={() => props.onShipToReview()}
          >
            {props.shipping ? t("desktop.workspaceShipping") : t("desktop.workspaceShipToReview")}
          </button>
        </div>
      </div>

      <Show when={props.diffOpen}>
        <div class="grid max-h-56 gap-1 overflow-y-auto border-t border-line-subtle bg-window/65 p-2">
          <For each={props.dirtyFiles}>
            {(file) => (
              <div class="grid gap-1">
                <div class="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1 font-mono text-[11px] hover:bg-code/70">
                  <button
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-ink"
                    onClick={() => props.onOpenFileDiff(file.path)}
                  >
                    <span class="mr-1.5 text-ink-faint">{dirtyFileMarker(file.status)}</span>
                    {file.path}
                  </button>
                  <button
                    type="button"
                    disabled={props.actionBusy}
                    class="flex-none cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] text-ink-faint hover:text-danger"
                    onClick={() => props.onDiscard(file.path)}
                  >
                    Discard
                  </button>
                </div>
                <Show when={props.activeDiff?.path === file.path}>
                  <pre class="m-0 max-h-40 overflow-auto rounded-[6px] bg-code p-2 font-mono text-[10.5px] leading-snug text-ink-soft">
                    {props.diffLoading ? "Loading diff…" : props.activeDiff?.diff || "No diff"}
                  </pre>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function PersonalCodingComposer(props: {
  space: PersonalCodingSpace;
  mode: "build" | "plan";
  draft: string;
  error: string;
  isAvailable: boolean;
  isWorking: boolean;
  branch: string | null | undefined;
  focus?: StudioFocus | undefined;
  onClearFocus?: (() => void) | undefined;
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  textareaRef: (el: HTMLTextAreaElement) => void;
  onDraftInput: (value: string) => void;
  onSubmit: (event?: Event) => void;
  onStop: () => void;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
}) {
  let composerElement: HTMLTextAreaElement | undefined;
  const statusLine = () => {
    if (!props.isAvailable) return t("desktop.workspaceWaking");
    if (props.branch) return `${props.mode === "plan" ? "Plan" : "Build"} · ${props.branch}`;
    return props.mode === "plan" ? "Plan · Read-only" : "Build · Live workspace";
  };

  return (
    <div class="flex flex-col gap-2 px-3 pb-3 pt-1">
      <Show when={props.error}>
        {(msg) => (
          <p class="m-0 px-3 py-2 rounded-[8px] border border-line-danger bg-danger-surface text-xs text-danger">
            {msg()}
          </p>
        )}
      </Show>

      <Show when={props.dirtyFiles.length > 0}>
        <PersonalCodingDirtyBar
          dirtyFiles={props.dirtyFiles}
          canUndoLast={props.canUndoLast}
          diffOpen={props.diffOpen}
          activeDiff={props.activeDiff}
          diffLoading={props.diffLoading}
          actionBusy={props.actionBusy}
          shipping={props.shipping}
          isWorking={props.isWorking}
          onToggleDiff={props.onToggleDiff}
          onUndoLast={props.onUndoLast}
          onDiscard={props.onDiscard}
          onOpenFileDiff={props.onOpenFileDiff}
          onShipToReview={props.onShipToReview}
        />
      </Show>

      <form
        class="flex flex-col rounded-[14px] border border-line-subtle bg-card shadow-control focus-within:border-line-accent"
        onSubmit={(e) => props.onSubmit(e)}
      >
        <Show when={props.focus}>
          {(focus) => (
            <div class="flex items-center gap-1.5 px-3 pt-2.5 pb-0">
              <StudioFocusChip focus={focus()} onClear={props.onClearFocus} />
            </div>
          )}
        </Show>
        <Textarea
          ref={(el) => {
            composerElement = el;
            props.textareaRef(el);
          }}
          name="message"
          rows={1}
          class="w-full resize-none border-0 bg-transparent px-3 pt-2.5 pb-1 text-sm text-ink placeholder:text-ink-faint focus:outline-none max-h-40"
          placeholder={
            props.mode === "plan"
              ? `Plan ${spaceLabelFor(props.space).toLowerCase()} changes…`
              : `Edit ${spaceLabelFor(props.space).toLowerCase()} live…`
          }
          value={props.draft}
          onValueChange={(value) => {
            props.onDraftInput(value);
            if (composerElement) resizeComposer(composerElement);
          }}
          onKeyDown={(e) => composerKeyDown(e)}
        />
        <div class="flex items-center justify-between px-2.5 pb-2 pt-1">
          <span class="font-mono text-[10.5px] text-ink-faint">{statusLine()}</span>
          <Show
            when={props.isWorking}
            fallback={
              <button
                type="submit"
                class="inline-grid place-items-center size-7 rounded-full border-0 bg-river-deep text-white cursor-pointer disabled:opacity-35 [&_svg]:size-3.5"
                disabled={!props.draft.trim()}
                aria-label="Send"
              >
                <Icon name="send" />
              </button>
            }
          >
            <button
              type="button"
              class="inline-flex items-center gap-1 h-7 px-2.5 rounded-full border border-line-strong bg-card text-xs font-medium text-ink cursor-pointer hover:bg-chrome-hover"
              onClick={() => props.onStop()}
            >
              <Icon name="stop" />
              <span>Stop</span>
            </button>
          </Show>
        </div>
      </form>
    </div>
  );
}
