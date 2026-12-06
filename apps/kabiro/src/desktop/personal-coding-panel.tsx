import { createEffect, createMemo, createSignal } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { resizeComposer } from "../assistant-interaction";
import type { PersonalCodingSpace, PersonalCodingView } from "../workspace/contracts";
import { observeKabiroRead } from "../zero/reads";
import { createPersonalCodingActions, type StudioQueuedPrompt } from "./personal-coding-actions";
import { PersonalCodingComposer } from "./personal-coding-composer";
import { PersonalCodingHeader } from "./personal-coding-header";
import { PersonalCodingThread } from "./personal-coding-thread";

export type { StudioQueuedPrompt } from "./personal-coding-actions";

type PersonalCodingPanelProps = {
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
};

function buildReadScope(
  projectID: string | undefined,
  workspaceID: string,
  scope: "lifecycle" | "system" | "agents",
) {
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

  let threadRef: HTMLDivElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;

  const actions = createPersonalCodingActions({
    workspaceID: () => props.workspaceID,
    space,
    selectedSessionId,
    view,
    activeDiff,
    actionBusy,
    shipping,
    setView,
    setSelectedSessionId,
    setSending,
    setError,
    setDiffOpen,
    setActiveDiff,
    setDiffLoading,
    setShipping,
    setShippedResult,
    setActionBusy,
  });

  createEffect(
    () => `${props.workspaceID}:${space()}`,
    () => {
      setSelectedSessionId(undefined);
      setDiffOpen(false);
      setActiveDiff(null);
      setShippedResult(null);
      setError("");
      void actions.refresh();
    },
  );

  // Pure Zero event-driven reactivity (no client polling).
  observeKabiroRead(
    () => buildReadScope(props.projectID, props.workspaceID, "lifecycle"),
    actions.refresh,
  );
  observeKabiroRead(
    () =>
      buildReadScope(
        props.projectID,
        props.workspaceID,
        space() === "agents" ? "agents" : "system",
      ),
    actions.refresh,
  );

  const isWorking = createMemo(() => view()?.state === "working" || sending());
  const isAvailable = createMemo(() => Boolean(view()?.available));
  const messages = createMemo(() => view()?.messages ?? []);
  const dirtyFiles = createMemo(() => view()?.dirtyFiles ?? []);
  const sessions = createMemo(() => view()?.sessions ?? []);

  const dispatchOrQueue = (item: StudioQueuedPrompt) =>
    isAvailable() ? actions.sendPromptNow(item) : Promise.resolve(void setPendingWhileWaking(item));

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
      void actions.sendPromptNow(queued);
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
          void actions.refresh();
        }}
        onNewSession={() => void actions.newSession()}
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
        }}
        onDraftInput={setDraft}
        onSubmit={(e) => void submit(e)}
        onStop={() => void actions.stop()}
        onToggleDiff={() => setDiffOpen((v) => !v)}
        onUndoLast={() => void actions.undoLast()}
        onDiscard={(path) => void actions.discard(path)}
        onOpenFileDiff={(path) => void actions.openFileDiff(path)}
        onShipToReview={() => void actions.shipToReview()}
      />
    </div>
  );
}
