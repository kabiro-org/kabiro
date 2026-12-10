import { createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { RepositoryMirror, RepositoryMirrorView } from "#domain/project";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import {
  acknowledgeRepositoryMirrorOperation,
  createRepositoryMirror,
  getRepositoryMirrors,
  removeRepositoryMirror,
  syncRepositoryMirrors,
} from "../../platform/server-functions/repository-mirrors";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { MirrorAddForm, MirrorTargetCard } from "./mirror-form";
import {
  clearMirrorToken,
  confirmingRemoteName,
  emptyMirrorDraft,
  isMirrorBusy,
  type MirrorActionState,
  type MirrorDraftState,
  mirrorActionError,
  mirrorActionNotice,
} from "./mirror-state";

export function ProjectMirrors(props: { projectID: string; active: boolean }) {
  const [action, setAction] = createSignal<MirrorActionState>({ kind: "idle" });
  const [draft, setDraft] = createSignal<MirrorDraftState>(emptyMirrorDraft());
  let targetInput: HTMLInputElement | undefined;
  let addButton: HTMLButtonElement | undefined;
  let syncButton: HTMLButtonElement | undefined;
  let disposed = false;

  onCleanup(() => {
    disposed = true;
  });

  const query = createLiveQuery<RepositoryMirrorView>({
    scope: () => (props.active && props.projectID ? props.projectID : undefined),
    readSource: () => null,
    staleCacheKey: (projectID) => `mirrors:project:${projectID}`,
    fetch: (projectID, signal) =>
      serverCall(getRepositoryMirrors({ data: [projectID], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsOps.mirrorStatusUnavailable"),
    formatError: (cause) =>
      cause instanceof Error
        ? plainErrorMessage(cause.message)
        : t("settingsOps.mirrorStatusUnavailable"),
    onSuccess: (current) => {
      if (current.mirrors.length && !untrack(draft).open) setDraft(clearMirrorToken);
    },
  });
  const view = query.data;
  const busy = () => isMirrorBusy(action()) || query.loading();
  const error = () => mirrorActionError(action()) || query.error();
  const notice = () => mirrorActionNotice(action());

  createChangeEffect(
    () => props.active,
    (active) => {
      if (!active) setDraft(clearMirrorToken);
    },
  );

  createChangeEffect(
    () => props.projectID,
    () => {
      setAction({ kind: "idle" });
      setDraft(emptyMirrorDraft());
    },
    { defer: true },
  );

  async function load() {
    if (busy() || disposed) return;
    setAction({ kind: "idle" });
    await query.reload();
  }

  async function runCommand(
    pendingState: Extract<
      MirrorActionState,
      { kind: "syncing" | "acknowledging" | "adding" | "removing" }
    >,
    run: () => Promise<RepositoryMirrorView>,
    message: string,
    onSuccess?: () => void,
  ) {
    if (busy() || disposed) return;
    const targetProjectID = props.projectID;
    setAction(pendingState);
    try {
      const result = await run();
      if (!disposed && untrack(() => props.projectID) === targetProjectID) {
        query.mutate(result);
        setAction({ kind: "idle", notice: message });
        onSuccess?.();
      }
    } catch (cause) {
      if (!disposed && untrack(() => props.projectID) === targetProjectID) {
        const messageText =
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsOps.mirrorOperationUnconfirmed");
        setAction(
          pendingState.kind === "removing"
            ? {
                kind: "confirming-remove",
                remoteName: pendingState.remoteName,
                error: messageText,
              }
            : { kind: "idle", error: messageText },
        );
      }
    } finally {
      // Do not retain a credential in a hidden or failed form.
      setDraft(clearMirrorToken);
    }
  }

  function create(event: SubmitEvent) {
    event.preventDefault();
    const current = draft();
    if (!current.token || !current.confirmed) return;
    void runCommand(
      { kind: "adding" },
      () =>
        serverCall(
          createRepositoryMirror({
            data: [
              props.projectID,
              {
                commandID: crypto.randomUUID(),
                targetURL: current.target,
                username: current.username,
                token: current.token,
                confirmOverwrite: true,
              },
            ],
          }),
        ),
      t("settingsOps.mirrorConfiguredNotice"),
      () => {
        setDraft(emptyMirrorDraft(false));
        queueMicrotask(() => syncButton?.focus());
      },
    );
  }

  function remove(mirror: RepositoryMirror) {
    return runCommand(
      { kind: "removing", remoteName: mirror.remoteName },
      () =>
        serverCall(
          removeRepositoryMirror({
            data: [
              props.projectID,
              {
                commandID: crypto.randomUUID(),
                remoteName: mirror.remoteName,
                targetURL: mirror.targetURL,
              },
            ],
          }),
        ),
      t("settingsOps.mirrorRemovedNotice"),
    );
  }

  return (
    <>
      <fieldset
        class="m-0 border-0 p-0 flex flex-wrap items-center justify-end gap-2"
        aria-label={t("settingsOps.mirrorActionsAria")}
      >
        <Show when={view()?.mirrors.length && !draft().open}>
          <button
            ref={addButton}
            type="button"
            class="quiet-button"
            disabled={busy() || Boolean(view()?.pending)}
            onClick={() => {
              setDraft((current) => ({ ...current, open: true }));
              queueMicrotask(() => targetInput?.focus());
            }}
          >
            {t("settingsOps.mirrorAddBtn")}
          </button>
        </Show>
        <button
          type="button"
          class="quiet-button text-xs!"
          disabled={busy()}
          onClick={() => void load()}
        >
          {t("settingsOps.mcpRefreshStatus")}
        </button>
        <Show when={view()?.mirrors.length}>
          <button
            ref={syncButton}
            type="button"
            class={!draft().open ? "primary-button" : "quiet-button"}
            disabled={busy() || draft().open || Boolean(view()?.pending)}
            onClick={() =>
              void runCommand(
                { kind: "syncing" },
                () =>
                  serverCall(
                    syncRepositoryMirrors({
                      data: [props.projectID, { commandID: crypto.randomUUID() }],
                    }),
                  ),
                t("settingsOps.mirrorSyncedNotice"),
              )
            }
          >
            {action().kind === "syncing"
              ? t("settingsOps.mirrorSyncing")
              : t("settingsOps.mirrorSyncNowBtn")}
          </button>
        </Show>
      </fieldset>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <Show when={notice()}>
        <p role="status">{notice()}</p>
      </Show>
      <Show
        when={view()}
        fallback={
          <p role="status">
            {busy() || (!error() && props.active && Boolean(props.projectID))
              ? t("settingsOps.mirrorLoading")
              : t("settingsOps.mirrorRefreshToLoad")}
          </p>
        }
      >
        {(current) => (
          <>
            <Show when={current().pending}>
              {(pending) => (
                <div>
                  <p role="status">{t("settingsOps.mirrorPendingStatus")}</p>
                  <p>{t("settingsOps.mirrorPendingHelp")}</p>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy()}
                    onClick={() =>
                      void runCommand(
                        { kind: "acknowledging" },
                        () =>
                          serverCall(
                            acknowledgeRepositoryMirrorOperation({
                              data: [props.projectID, { commandID: pending().commandID }],
                            }),
                          ),
                        t("settingsOps.mirrorAcknowledgedNotice"),
                      )
                    }
                  >
                    {t("settingsOps.mirrorKeepObservedBtn")}
                  </button>
                </div>
              )}
            </Show>
            <Show
              when={current().mirrors.length}
              fallback={<p>{t("settingsOps.mirrorNoneConfigured")}</p>}
            >
              <div class="repository-mirror-list grid gap-3 min-w-0">
                <For each={current().mirrors}>
                  {(mirror) => (
                    <MirrorTargetCard
                      mirror={mirror}
                      confirming={confirmingRemoteName(action()) === mirror.remoteName}
                      busy={busy()}
                      onStartRemove={() =>
                        setAction((state) => ({
                          kind: "confirming-remove",
                          remoteName: mirror.remoteName,
                          notice: mirrorActionNotice(state) || undefined,
                          error: mirrorActionError(state) || undefined,
                        }))
                      }
                      onCancelRemove={() =>
                        setAction((state) => ({
                          kind: "idle",
                          notice: mirrorActionNotice(state) || undefined,
                          error: mirrorActionError(state) || undefined,
                        }))
                      }
                      onConfirmRemove={() => void remove(mirror)}
                    />
                  )}
                </For>
              </div>
            </Show>
            <Show when={!current().mirrors.length || draft().open}>
              <MirrorAddForm
                draft={draft()}
                busy={busy()}
                pending={Boolean(current().pending)}
                canCancel={Boolean(current().mirrors.length)}
                targetRef={(element) => {
                  targetInput = element;
                }}
                onChange={(patch) => setDraft((state) => ({ ...state, ...patch }))}
                onCancel={() => {
                  setDraft(emptyMirrorDraft(false));
                  queueMicrotask(() => addButton?.focus());
                }}
                onSubmit={create}
              />
            </Show>
          </>
        )}
      </Show>
    </>
  );
}
