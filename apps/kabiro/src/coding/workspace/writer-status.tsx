import { createSignal, Show, untrack } from "solid-js";
import type { WriterView } from "../../agents/agent/contracts";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery, useKabiroReadStatus } from "../../app/realtime/reads";
import { serverCall } from "../../platform/server-functions/result";
import {
  getChangeWriterStatus,
  releaseChangeEditing,
  takeOverIdleEditing,
} from "../../platform/server-functions/writer";
import { plainErrorMessage } from "../../shared/command-error";
import { writerStatusText } from "./workspace-sharing-state";

type WriterAction = "release" | "idle-takeover";

function dispatchWriterAction(
  action: WriterAction,
  id: string,
  input: { epoch: number; commandID: string },
): Promise<WriterView> {
  if (action === "release") return serverCall(releaseChangeEditing({ data: [id, input] }));
  return serverCall(takeOverIdleEditing({ data: [id, input] }));
}

export function ChangeWriterStatus(props: {
  projectID?: string | undefined;
  changeID: string | undefined;
  active: boolean;
  onStatus?: ((changeID: string, view: WriterView | undefined) => void) | undefined;
}) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let generation = 0;
  const [confirmation, setConfirmation] = createSignal<{
    changeID: string;
    epoch: number;
    action: WriterAction;
    commandID: string;
  }>();

  const hasReadProvider = Boolean(useKabiroReadStatus());

  // SSE reactivity: instant updates whenever change editing state or decisions change!
  const writerQuery = createLiveQuery<WriterView>({
    scope: () => (props.active && props.changeID ? props.changeID : undefined),
    staleCacheKey: (id) => `change:writer:${id}`,
    readSource: (changeID) =>
      props.projectID
        ? { projectId: props.projectID, scope: "review", resourceId: changeID }
        : null,
    fetch: (changeID, signal) =>
      serverCall(
        getChangeWriterStatus({
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
            : AbortSignal.timeout(8_000),
          data: [changeID],
        }),
      ),
    fallbackError: t("workspace.writerStatusUnavailable"),
    onSuccess: (current, changeID) => props.onStatus?.(changeID, current),
  });
  const view = writerQuery.data;

  createChangeEffect(
    () => [props.changeID, props.active] as const,
    ([id, active]) => {
      const scope = ++generation;
      setConfirmation(undefined);
      setError("");
      setBusy(false);
      if (id) props.onStatus?.(id, active ? untrack(writerQuery.data) : undefined);
      const listenVisibility = Boolean(id && active && (!hasReadProvider || !props.projectID));
      const onVisibilityChange = () => {
        if (!document.hidden && !untrack(writerQuery.loading)) void writerQuery.reload();
      };
      if (listenVisibility) document.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        if (generation === scope) generation++;
        if (listenVisibility) document.removeEventListener("visibilitychange", onVisibilityChange);
      };
    },
  );

  function isCurrentScope(id: string, scope: number) {
    return props.changeID === id && scope === generation;
  }

  async function command(
    action: WriterAction,
    epoch: number,
    commandID?: string,
    changeID = props.changeID,
  ) {
    const id = changeID;
    if (!id || id !== props.changeID || busy()) return;
    const scope = generation;
    writerQuery.reset();
    const resolvedCommandID = commandID ?? crypto.randomUUID();
    setBusy(true);
    setError("");
    try {
      const input = { epoch, commandID: resolvedCommandID };
      const current = await dispatchWriterAction(action, id, input);
      if (!isCurrentScope(id, scope)) return;
      writerQuery.mutate(current);
      props.onStatus?.(id, current);
      setConfirmation(undefined);
    } catch (cause) {
      if (!isCurrentScope(id, scope)) return;
      writerQuery.reset();
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.writerTransferFailed"),
      );
    } finally {
      if (isCurrentScope(id, scope)) setBusy(false);
    }
  }
  function confirm(action: WriterAction, epoch: number) {
    if (!props.changeID) return;
    setConfirmation({
      changeID: props.changeID,
      epoch,
      action,
      commandID: crypto.randomUUID(),
    });
  }
  const status = () => {
    const current = view();
    return current
      ? writerStatusText(current)
      : writerQuery.error()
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
              </Show>
              <Show when={current().state === "human" && !current().canWrite}>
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
