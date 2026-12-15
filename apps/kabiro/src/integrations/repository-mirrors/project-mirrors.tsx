import { createSignal, For, Show, untrack } from "solid-js";
import type { RepositoryMirror, RepositoryMirrorView } from "#domain/project";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import {
  createRepositoryMirror,
  getRepositoryMirrors,
  removeRepositoryMirror,
  syncRepositoryMirrors,
} from "../../platform/server-functions/integrations";
import { createSettingsAction, readableSettingsError } from "../../shared/settings-action";
import { MirrorAddForm, MirrorTargetCard } from "./mirror-form";
import { clearMirrorToken, emptyMirrorDraft, type MirrorDraftState } from "./mirror-state";

export function ProjectMirrors(props: { projectID: string; active: boolean }) {
  const action = createSettingsAction({
    fallbackError: t("settingsOps.mirrorOperationUnconfirmed"),
    scope: () => props.projectID,
  });
  const [syncing, setSyncing] = createSignal(false);
  const [confirmingRemote, setConfirmingRemote] = createSignal<string | undefined>(() => {
    props.projectID;
    return undefined;
  });
  const [draftBase, setDraftBase] = createSignal<MirrorDraftState>(() => {
    props.projectID;
    return emptyMirrorDraft();
  });
  const [tokenState, setTokenState] = createSignal<{ projectID: string; value: string }>((prev) => {
    const projectID = props.projectID;
    return props.active && prev?.projectID === projectID ? prev : { projectID, value: "" };
  });
  const draft = (): MirrorDraftState => ({ ...draftBase(), token: tokenState().value });
  const setDraft = (next: MirrorDraftState | ((current: MirrorDraftState) => MirrorDraftState)) => {
    const resolved = typeof next === "function" ? next(untrack(draft)) : next;
    setDraftBase(resolved);
    setTokenState({ projectID: untrack(() => props.projectID), value: resolved.token });
  };
  let targetInput: HTMLInputElement | undefined;
  let addButton: HTMLButtonElement | undefined;
  let syncButton: HTMLButtonElement | undefined;

  const query = createLiveQuery<RepositoryMirrorView>({
    scope: () => (props.active && props.projectID ? props.projectID : undefined),
    readSource: () => null,
    staleCacheKey: (projectID) => `mirrors:project:${projectID}`,
    fetch: (projectID, signal) =>
      getRepositoryMirrors({ data: [projectID], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsOps.mirrorStatusUnavailable"),
    formatError: (cause) => readableSettingsError(cause, t("settingsOps.mirrorStatusUnavailable")),
    onSuccess: (current) => {
      if (current.mirrors.length && !untrack(draft).open) setDraft(clearMirrorToken);
    },
  });
  const view = query.data;
  const busy = () => action.busy() || query.loading();
  const error = () => action.error() || query.error();
  const notice = action.notice;

  async function load() {
    if (busy() || action.disposed()) return;
    action.reset();
    setConfirmingRemote(undefined);
    await query.reload();
  }

  async function runCommand(
    kind: "syncing" | "adding" | "removing",
    run: () => Promise<RepositoryMirrorView>,
    message: string,
    onSuccess?: () => void,
    removingRemote?: string,
  ) {
    if (busy() || action.disposed()) return;
    const targetProjectID = props.projectID;
    if (kind === "syncing") setSyncing(true);
    if (kind === "removing") setConfirmingRemote(removingRemote);
    else setConfirmingRemote(undefined);
    await action.run(
      async () => {
        const result = await run();
        if (!action.disposed() && untrack(() => props.projectID) === targetProjectID) {
          query.mutate(result);
          setConfirmingRemote(undefined);
          onSuccess?.();
        }
      },
      {
        notice: message,
        isCurrent: () => untrack(() => props.projectID) === targetProjectID,
        onFinally: () => {
          if (kind === "syncing") setSyncing(false);
          // Do not retain a credential in a hidden or failed form.
          setDraft(clearMirrorToken);
        },
      },
    );
  }

  function create(event: SubmitEvent) {
    event.preventDefault();
    const current = draft();
    if (!current.token || !current.confirmed) return;
    void runCommand(
      "adding",
      () =>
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
      t("settingsOps.mirrorConfiguredNotice"),
      () => {
        setDraft(emptyMirrorDraft(false));
        queueMicrotask(() => syncButton?.focus());
      },
    );
  }

  function remove(mirror: RepositoryMirror) {
    return runCommand(
      "removing",
      () =>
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
      t("settingsOps.mirrorRemovedNotice"),
      undefined,
      mirror.remoteName,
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
            disabled={busy()}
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
            disabled={busy() || draft().open}
            onClick={() =>
              void runCommand(
                "syncing",
                () =>
                  syncRepositoryMirrors({
                    data: [props.projectID, { commandID: crypto.randomUUID() }],
                  }),
                t("settingsOps.mirrorSyncedNotice"),
              )
            }
          >
            {syncing() ? t("settingsOps.mirrorSyncing") : t("settingsOps.mirrorSyncNowBtn")}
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
            <Show
              when={current().mirrors.length}
              fallback={<p>{t("settingsOps.mirrorNoneConfigured")}</p>}
            >
              <div class="repository-mirror-list grid gap-3 min-w-0">
                <For each={current().mirrors} keyed={(mirror) => mirror.remoteName}>
                  {(mirror) => (
                    <MirrorTargetCard
                      mirror={mirror()}
                      confirming={confirmingRemote() === mirror().remoteName}
                      busy={busy()}
                      onStartRemove={() => setConfirmingRemote(mirror().remoteName)}
                      onCancelRemove={() => setConfirmingRemote(undefined)}
                      onConfirmRemove={() => void remove(mirror())}
                    />
                  )}
                </For>
              </div>
            </Show>
            <Show when={!current().mirrors.length || draft().open}>
              <MirrorAddForm
                draft={draft()}
                busy={busy()}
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
