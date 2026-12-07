import { createEffect, createSignal, For, Show } from "solid-js";
import type { WriterView } from "../agent/contracts";
import { APIRequestError } from "../api-client";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { serverCall } from "../server-functions/result";
import {
  approveChangeEditing,
  getChangeWriterStatus,
  releaseChangeEditing,
  requestChangeEditing,
  takeOverIdleEditing,
} from "../server-functions/writer";
import { observeKabiroRead } from "../zero/reads";
import { writerStatusText } from "./writer-status-label";

type WriterAction = "request" | "release" | "approve" | "idle-takeover";

function dispatchWriterAction(
  action: WriterAction,
  id: string,
  input: { epoch: number; commandID: string; requestID?: string },
): Promise<WriterView> {
  if (action === "request") return serverCall(requestChangeEditing({ data: [id, input] }));
  if (action === "release") return serverCall(releaseChangeEditing({ data: [id, input] }));
  if (action === "approve") return serverCall(approveChangeEditing({ data: [id, input] }));
  return serverCall(takeOverIdleEditing({ data: [id, input] }));
}

export function ChangeWriterStatus(props: {
  projectID?: string | undefined;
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
      let inFlight = false;
      const read = async () => {
        if (cancellation.signal.aborted || document.hidden || inFlight) return;
        inFlight = true;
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
            setUnavailable(true);
          }
        } finally {
          inFlight = false;
        }
      };
      const onVisibilityChange = () => {
        if (!document.hidden) void read();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      void read();
      return () => {
        if (generation === scope) generation++;
        cancellation.abort();
        document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    },
  );

  // Zero reactivity: instant updates whenever change_writer, editing requests, or decisions change!
  observeKabiroRead(
    () =>
      props.active && props.projectID && props.changeID
        ? { projectId: props.projectID, scope: "review", resourceId: props.changeID }
        : null,
    async () => {
      const id = props.changeID;
      if (!id) return;
      const scope = generation;
      const fence = readFence;
      try {
        const current = await serverCall(getChangeWriterStatus({ data: [id] }));
        if (scope === generation && fence === readFence && props.changeID === id) {
          setView(current);
          props.onStatus?.(id, current);
          setUnavailable(false);
        }
      } catch {
        /* Preserve last known view on transient read failure */
      }
    },
  );
  function resolveCommandID(action: WriterAction, id: string, epoch: number, commandID?: string) {
    if (commandID) return commandID;
    if (action !== "request") return crypto.randomUUID();
    if (!pendingRequest || pendingRequest.changeID !== id || pendingRequest.epoch !== epoch) {
      pendingRequest = { changeID: id, epoch, commandID: crypto.randomUUID() };
    }
    return pendingRequest.commandID;
  }

  function isCurrentScope(id: string, scope: number) {
    return props.changeID === id && scope === generation;
  }

  async function command(
    action: WriterAction,
    epoch: number,
    commandID?: string,
    requestID?: string,
    changeID = props.changeID,
  ) {
    const id = changeID;
    if (!id || id !== props.changeID || busy()) return;
    const scope = generation;
    readFence++;
    const resolvedCommandID = resolveCommandID(action, id, epoch, commandID);
    setBusy(true);
    setError("");
    try {
      const input = { epoch, commandID: resolvedCommandID, ...(requestID ? { requestID } : {}) };
      const current = await dispatchWriterAction(action, id, input);
      if (!isCurrentScope(id, scope)) return;
      readFence++;
      if (action === "request") pendingRequest = undefined;
      setView(current);
      props.onStatus?.(id, current);
      setConfirmation(undefined);
    } catch (cause) {
      if (!isCurrentScope(id, scope)) return;
      readFence++;
      if (action === "request" && cause instanceof APIRequestError && cause.status < 500)
        pendingRequest = undefined;
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.writerTransferFailed"),
      );
    } finally {
      if (isCurrentScope(id, scope)) setBusy(false);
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
      ? writerStatusText(current)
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
