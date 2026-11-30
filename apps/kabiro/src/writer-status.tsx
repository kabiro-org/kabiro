import { createEffect, createSignal, For, Show } from "solid-js";
import type { WriterView } from "./agent/contracts";
import { APIRequestError } from "./api-client";
import { plainErrorMessage } from "./command-error";
import { t } from "./i18n/client";
import { serverCall } from "./server-functions/result";
import {
  approveChangeEditing,
  getChangeWriterStatus,
  releaseChangeEditing,
  requestChangeEditing,
  takeOverIdleEditing,
} from "./server-functions/writer";

function localizedWriterStatus(view: WriterView): string {
  if (view.stopPending) return t("workspace.writerStopPending");
  if (view.state === "human") {
    if (view.canWrite) return t("workspace.writerYouAreEditing");
    const name = view.actor?.user?.name ?? t("workspace.writerAnotherDeveloper");
    return view.presence?.idle
      ? t("workspace.writerHoldsEditingIdle", { name })
      : t("workspace.writerIsEditing", { name });
  }
  if (view.state === "handoff") {
    if (view.handoffKind === "release") return t("workspace.writerReleasing");
    return view.requester
      ? t("workspace.writerTransferringTo", { name: view.requester.name })
      : t("workspace.writerHandoffInProgress");
  }
  if (view.state === "agent" || view.state === "agent-preparing") {
    const work = view.actor?.workState;
    const label =
      work === "uncertain"
        ? t("workspace.writerAgentOutcomeUnconfirmed")
        : work === "failed"
          ? t("workspace.writerAgentWorkFailed")
          : ["completed", "stopped"].includes(work ?? "")
            ? t("workspace.writerAgentWorkSettled")
            : view.state === "agent-preparing"
              ? t("workspace.writerAgentPreparing")
              : t("workspace.writerAgentWorking");
    if (!view.actor?.user) return label;
    return view.actor.delegated
      ? t("workspace.writerAgentDelegatedBy", { label, name: view.actor.user.name })
      : t("workspace.writerAgentRequestedBy", { label, name: view.actor.user.name });
  }
  return t("workspace.writerEditingAvailable");
}

export function ChangeWriterStatus(props: {
  changeID: string | undefined;
  active: boolean;
  onStatus?: ((changeID: string, view: WriterView | undefined) => void) | undefined;
}) {
  const [view, setView] = createSignal<WriterView>();
  const [unavailable, setUnavailable] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let generation = 0;
  let readFence = 0;
  let pendingRequest: { changeID: string; epoch: number; commandID: string } | undefined;
  const [confirmation, setConfirmation] = createSignal<{
    changeID: string;
    epoch: number;
    action: "release" | "idle-takeover" | "approve";
    commandID: string;
    requestID?: string;
  }>();
  createEffect(
    () => [props.changeID, props.active] as const,
    ([id, active]) => {
      const scope = ++generation;
      readFence++;
      pendingRequest = undefined;
      setView(undefined);
      setUnavailable(false);
      setConfirmation(undefined);
      setError("");
      setBusy(false);
      if (id) props.onStatus?.(id, undefined);
      if (!id || !active) return;
      const cancellation = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        const fence = readFence;
        try {
          const current = await serverCall(
            getChangeWriterStatus({
              signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(8_000)]),
              data: [id],
            }),
          );
          if (!cancellation.signal.aborted && scope === generation && fence === readFence) {
            setView(current);
            props.onStatus?.(id, current);
            setUnavailable(false);
          }
        } catch {
          if (!cancellation.signal.aborted && scope === generation && fence === readFence) {
            setView(undefined);
            setUnavailable(true);
          }
        } finally {
          if (!cancellation.signal.aborted) timer = setTimeout(() => void read(), 2_000);
        }
      };
      void read();
      return () => {
        if (generation === scope) generation++;
        cancellation.abort();
        clearTimeout(timer);
      };
    },
  );
  async function command(
    action: "request" | "release" | "approve" | "idle-takeover",
    epoch: number,
    commandID?: string,
    requestID?: string,
    changeID = props.changeID,
  ) {
    const id = changeID;
    if (!id || id !== props.changeID || busy()) return;
    const scope = generation;
    readFence++;
    if (action === "request" && !commandID) {
      if (!pendingRequest || pendingRequest.changeID !== id || pendingRequest.epoch !== epoch)
        pendingRequest = { changeID: id, epoch, commandID: crypto.randomUUID() };
      commandID = pendingRequest.commandID;
    }
    commandID ??= crypto.randomUUID();
    setBusy(true);
    setError("");
    try {
      const input = { epoch, commandID, ...(requestID ? { requestID } : {}) };
      let current: WriterView;
      if (action === "request")
        current = await serverCall(requestChangeEditing({ data: [id, input] }));
      else if (action === "release")
        current = await serverCall(releaseChangeEditing({ data: [id, input] }));
      else if (action === "approve")
        current = await serverCall(approveChangeEditing({ data: [id, input] }));
      else current = await serverCall(takeOverIdleEditing({ data: [id, input] }));
      if (props.changeID === id && scope === generation) {
        readFence++;
        if (action === "request") pendingRequest = undefined;
        setView(current);
        props.onStatus?.(id, current);
        setConfirmation(undefined);
      }
    } catch (cause) {
      if (props.changeID === id && scope === generation) {
        readFence++;
        if (action === "request" && cause instanceof APIRequestError && cause.status < 500)
          pendingRequest = undefined;
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("workspace.writerTransferFailed"),
        );
      }
    } finally {
      if (props.changeID === id && scope === generation) setBusy(false);
    }
  }
  function confirm(
    action: "release" | "idle-takeover" | "approve",
    epoch: number,
    requestID?: string,
  ) {
    if (!props.changeID) return;
    setConfirmation({
      changeID: props.changeID,
      epoch,
      action,
      commandID: crypto.randomUUID(),
      ...(requestID ? { requestID } : {}),
    });
  }
  const status = () => {
    const current = view();
    return current
      ? localizedWriterStatus(current)
      : unavailable()
        ? t("workspace.writerStatusUnavailable")
        : t("workspace.writerCheckingStatus");
  };
  return (
    <Show when={props.active && props.changeID}>
      <section
        class="agent-writer-status shrink-0 mt-0 mb-2 mx-0 text-ink-muted text-xs leading-[var(--leading-body)] [overflow-wrap:anywhere] [&>p]:m-0 [&>p]:[overflow-wrap:anywhere]"
        aria-label={t("workspace.writerSharedEditingAria")}
      >
        <p role="status">{status()}</p>
        <Show when={view()}>
          {(current) => (
            <div class="agent-writer-actions flex flex-wrap items-center gap-y-1 gap-x-2.5 [&_button]:max-w-full [&_button]:whitespace-normal [&_button]:[overflow-wrap:anywhere] [&_button]:text-left">
              <Show when={current().canWrite}>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={busy()}
                  onClick={() => confirm("release", current().epoch)}
                >
                  {t("workspace.writerReleaseEditing")}
                </button>
                <For each={current().requests}>
                  {(request) => (
                    <button
                      type="button"
                      class="quiet-button"
                      disabled={busy()}
                      onClick={() => confirm("approve", request.epoch, request.id)}
                    >
                      {t("workspace.writerGiveEditingTo", { name: request.requester.name })}
                    </button>
                  )}
                </For>
              </Show>
              <Show when={current().state === "human" && !current().canWrite}>
                <Show
                  when={!current().requests.length}
                  fallback={<span>{t("workspace.writerEditingRequested")}</span>}
                >
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy()}
                    onClick={() => void command("request", current().epoch)}
                  >
                    {t("workspace.writerRequestEditing")}
                  </button>
                </Show>
                <Show when={current().presence?.idle}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy()}
                    onClick={() => confirm("idle-takeover", current().epoch)}
                  >
                    {t("workspace.writerTakeOverEditing")}
                  </button>
                </Show>
              </Show>
              <Show
                when={
                  current().state === "handoff" &&
                  current().yours &&
                  current().handoffKind === "release"
                }
              >
                <button
                  type="button"
                  class="quiet-button"
                  disabled={busy() || !current().commandID}
                  onClick={() =>
                    void command("release", current().epoch - 1, current().commandID ?? undefined)
                  }
                >
                  {t("workspace.writerContinueRelease")}
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={confirmation()}>
          {(target) => (
            <div class="agent-editing-confirmation mt-2 [&>p]:m-0 [&>p]:mb-2 [&>p]:[overflow-wrap:anywhere]">
              <p>
                {target().action === "idle-takeover"
                  ? t("workspace.writerConfirmIdleTakeover")
                  : t("workspace.writerConfirmRelease")}
              </p>
              <button
                type="button"
                class="quiet-button"
                disabled={
                  busy() ||
                  (view()?.epoch !== target().epoch && view()?.commandID !== target().commandID)
                }
                onClick={() =>
                  void command(
                    target().action,
                    target().epoch,
                    target().commandID,
                    target().requestID,
                    target().changeID,
                  )
                }
              >
                {busy() ? t("workspace.writerTransferring") : t("common.confirm")}
              </button>
              <button
                type="button"
                class="quiet-button"
                disabled={busy()}
                onClick={() => setConfirmation(undefined)}
              >
                {t("common.cancel")}
              </button>
              <Show
                when={view()?.epoch !== target().epoch && view()?.commandID !== target().commandID}
              >
                <p>{t("workspace.writerChanged")}</p>
              </Show>
            </div>
          )}
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
      </section>
    </Show>
  );
}
