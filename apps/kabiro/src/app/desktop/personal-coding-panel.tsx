import { createEffect, createMemo, createSignal, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { zeroQueries } from "#zero-schema";
import { useZeroQuery } from "#zero-solid";
import { resizeComposer } from "./assistant-interaction";
import { plainErrorMessage } from "../../shared/command-error";
import { serverCall } from "../../platform/server-functions/result";
import {
  diffPersonalCodingFile,
  discardPersonalCoding,
  getPersonalCodingView,
  resetPersonalCoding,
  sendPersonalCodingPrompt,
  shipPersonalCoding,
  stopPersonalCoding,
  undoPersonalCoding,
} from "../../platform/server-functions/workspaces";
import type { PersonalCodingSpace, PersonalCodingView } from "../../coding/workspace/contracts";
import { observeKabiroRead } from "../zero/reads";
import type { ComposerRequest } from "./kabiro-view-models";
import {
  PersonalCodingComposer,
  PersonalCodingHeader,
  PersonalCodingThread,
} from "./personal-coding-views";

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

function buildReadScope(projectID: string | undefined, workspaceID: string, scope: "lifecycle") {
  return projectID && workspaceID ? { projectId: projectID, scope, resourceId: projectID } : null;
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
    if (refreshInFlight) return;
    refreshInFlight = true;
    try {
      const next = await serverCall(
        getPersonalCodingView({ data: [props.workspaceID, sessionOptions()] }),
      );
      setView(next);
      if (next.sessionId && !selectedSessionId()) setSelectedSessionId(next.sessionId);
      if (next.lastError) setError(next.lastError);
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

  const zeroCodingSessions = useZeroQuery(() =>
    props.projectID && props.workspaceID
      ? zeroQueries.coding.personalSessionsByProject({ projectId: props.projectID })
      : null,
  );
  const zeroCodingSignature = createMemo(() => {
    if (!props.projectID || !props.workspaceID) return "";
    const currentSpace = space();
    const sessions = (zeroCodingSessions.data() ?? [])
      .filter((item) => item.workspaceId === props.workspaceID && item.space === currentSpace)
      .map(
        (item) =>
          `${item.id}:${item.state}:${item.updatedAt}:${item.title}:${item.lastError ?? ""}:${item.lastCheckpointTree ?? ""}`,
      )
      .join("|");
    return `${props.workspaceID}:${currentSpace}::${sessions}`;
  });
  let lastZeroCodingSignature = "";

  createEffect(
    () => `${props.workspaceID}:${space()}`,
    () => {
      lastZeroCodingSignature = "";
      setSelectedSessionId(undefined);
      setDiffOpen(false);
      setActiveDiff(null);
      setShippedResult(null);
      setError("");
      void refresh();
    },
  );

  // Pure Zero + lifecycle event-driven reactivity (no client polling).
  observeKabiroRead(() => buildReadScope(props.projectID, props.workspaceID, "lifecycle"), refresh);
  createEffect(zeroCodingSignature, (signature) => {
    if (!signature) return;
    if (!lastZeroCodingSignature) {
      lastZeroCodingSignature = signature;
      return;
    }
    if (signature !== lastZeroCodingSignature) {
      lastZeroCodingSignature = signature;
      void refresh();
    }
  });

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
