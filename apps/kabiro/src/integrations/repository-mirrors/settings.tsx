import { createMemo, createSignal, createUniqueId, For, Show, untrack } from "solid-js";
import type { RepositoryMirrorProject, RepositoryMirrorView } from "#domain/project";
import { formatDateTime, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsCard, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import {
  createRepositoryMirror,
  getRepositoryMirrorProjects,
  getRepositoryMirrors,
  removeRepositoryMirror,
  syncRepositoryMirrors,
} from "../../platform/server-functions/integrations";
import { createSettingsAction, readableSettingsError } from "../../shared/settings-action";

type Draft = { open: boolean; target: string; username: string; token: string; confirmed: boolean };
const EMPTY: Draft = { open: false, target: "", username: "", token: "", confirmed: false };

export function RepositoryMirrorSettings(props: {
  active: boolean;
  projectID?: string | undefined;
}) {
  const tokenHelpID = `mirror-token-${createUniqueId()}`;
  const [selectedOverride, setSelectedOverride] = createSignal("");
  const [syncing, setSyncing] = createSignal(false);
  const [confirmState, setConfirmState] = createSignal<{ id: string; remote?: string }>({ id: "" });
  const [draftState, setDraftState] = createSignal<{ id: string; draft: Draft }>({
    id: "",
    draft: EMPTY,
  });

  const projectsQuery = createLiveQuery<RepositoryMirrorProject[], string | null>({
    scope: () => (props.active ? (props.projectID ?? null) : undefined),
    readSource: () => null,
    staleCacheKey: (id) => `mirrors:projects:${id ?? "all"}`,
    fetch: (_id, signal) => getRepositoryMirrorProjects({ ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsOps.mirrorProjectsLoadError"),
    formatError: () => t("settingsOps.mirrorProjectsLoadError"),
  });
  const selectedID = createMemo(() => {
    const list = projectsQuery.data();
    return list
      ? (list.find((i) => i.id === selectedOverride())?.id ??
          list.find((i) => i.id === props.projectID)?.id ??
          list[0]?.id ??
          "")
      : "";
  });
  const action = createSettingsAction({
    fallbackError: t("settingsOps.mirrorOperationUnconfirmed"),
    scope: selectedID,
  });
  const mirrorsQuery = createLiveQuery<RepositoryMirrorView>({
    scope: () => (props.active && selectedID() ? selectedID() : undefined),
    readSource: () => null,
    staleCacheKey: (id) => `mirrors:project:${id}`,
    fetch: (id, signal) => getRepositoryMirrors({ data: id, ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsOps.mirrorStatusUnavailable"),
    formatError: (c) => readableSettingsError(c, t("settingsOps.mirrorStatusUnavailable")),
  });

  const confirmRemote = () =>
    confirmState().id === selectedID() ? confirmState().remote : undefined;
  const setConfirmRemote = (remote?: string) =>
    setConfirmState({ id: selectedID(), ...(remote ? { remote } : {}) });
  const draft = () => {
    const cur = draftState();
    if (cur.id !== selectedID()) return EMPTY;
    return props.active ? cur.draft : cur.draft.token ? { ...cur.draft, token: "" } : cur.draft;
  };
  const patchDraft = (patch: Partial<Draft> | ((cur: Draft) => Draft)) => {
    const id = untrack(selectedID);
    setDraftState((cur) => {
      const base = cur.id === id ? cur.draft : EMPTY;
      return { id, draft: typeof patch === "function" ? patch(base) : { ...base, ...patch } };
    });
  };
  const busy = () => action.busy() || mirrorsQuery.loading();
  const error = () => action.error() || mirrorsQuery.error();
  const loadError = () => (projectsQuery.data() === undefined ? (projectsQuery.error() ?? "") : "");

  async function runCmd(
    run: () => Promise<RepositoryMirrorView>,
    notice: string,
    opts: { sync?: boolean; remote?: string; onOk?: () => void } = {},
  ) {
    const pid = selectedID();
    if (!pid || busy() || action.disposed()) return;
    if (opts.sync) setSyncing(true);
    setConfirmRemote(opts.remote);
    await action.run(
      async () => {
        const result = await run();
        if (!action.disposed() && untrack(selectedID) === pid) {
          mirrorsQuery.mutate(result);
          setConfirmRemote(undefined);
          opts.onOk?.();
        }
      },
      {
        notice,
        isCurrent: () => untrack(selectedID) === pid,
        onFinally: () => {
          if (opts.sync) setSyncing(false);
          patchDraft({ token: "" });
        },
      },
    );
  }

  return (
    <section
      class="repository-mirrors grid min-w-0 content-start gap-4 text-sm leading-[var(--leading-body)] max-[760px]:px-4 [&_p]:m-0 [&_p]:[overflow-wrap:anywhere] [&_[role='alert']]:text-danger [&>button]:justify-self-start"
      aria-label={t("common.repositoryMirrors")}
    >
      <Show when={loadError()}>
        <p role="alert">{loadError()}</p>
        <button
          type="button"
          class="quiet-button justify-self-start"
          onClick={() => void projectsQuery.reload()}
        >
          {t("settingsOps.mirrorReloadProjectsBtn")}
        </button>
      </Show>
      <Show
        when={projectsQuery.data()}
        fallback={
          <Show when={!loadError()}>
            <SettingsCardSkeleton rows={3} label={t("settingsOps.mirrorLoadingProjects")} />
          </Show>
        }
      >
        {(list) => (
          <SettingsCard
            title={t("common.repositoryMirrors")}
            description={t("settingsOps.mirrorIntro1")}
          >
            <div class="grid gap-4">
              <p class="text-xs text-ink-muted">{t("settingsOps.mirrorIntro2")}</p>
              <Show when={list().length} fallback={<p>{t("settingsOps.mirrorNoProjects")}</p>}>
                <div class="control-field">
                  <span class="text-sm font-medium">{t("common.project")}</span>
                  <ChoiceSelect
                    aria-label={t("common.project")}
                    value={selectedID()}
                    options={list().map((i) => ({ value: i.id, label: i.name }))}
                    onChange={setSelectedOverride}
                  />
                </div>
                <Show when={selectedID()}>
                  <fieldset
                    class="m-0 flex flex-wrap items-center justify-end gap-2 border-0 p-0"
                    aria-label={t("settingsOps.mirrorActionsAria")}
                  >
                    <Show when={mirrorsQuery.data()?.mirrors.length && !draft().open}>
                      <button
                        type="button"
                        class="quiet-button"
                        disabled={busy()}
                        onClick={() => patchDraft({ open: true })}
                      >
                        {t("settingsOps.mirrorAddBtn")}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="quiet-button text-xs!"
                      disabled={busy()}
                      onClick={() => {
                        action.reset();
                        setConfirmRemote(undefined);
                        void mirrorsQuery.reload();
                      }}
                    >
                      {t("settingsOps.mcpRefreshStatus")}
                    </button>
                    <Show when={mirrorsQuery.data()?.mirrors.length}>
                      <button
                        type="button"
                        class={!draft().open ? "primary-button" : "quiet-button"}
                        disabled={busy() || draft().open}
                        onClick={() =>
                          void runCmd(
                            () => syncRepositoryMirrors({ data: selectedID() }),
                            t("settingsOps.mirrorSyncedNotice"),
                            { sync: true },
                          )
                        }
                      >
                        {t(
                          syncing() ? "settingsOps.mirrorSyncing" : "settingsOps.mirrorSyncNowBtn",
                        )}
                      </button>
                    </Show>
                  </fieldset>
                  <Show when={error()}>
                    <p role="alert">{error()}</p>
                  </Show>
                  <Show when={action.notice()}>
                    <p role="status">{action.notice()}</p>
                  </Show>
                  <Show
                    when={mirrorsQuery.data()}
                    fallback={
                      <p role="status">
                        {t(
                          busy() || (!error() && props.active)
                            ? "settingsOps.mirrorLoading"
                            : "settingsOps.mirrorRefreshToLoad",
                        )}
                      </p>
                    }
                  >
                    {(current) => (
                      <>
                        <Show
                          when={current().mirrors.length}
                          fallback={<p>{t("settingsOps.mirrorNoneConfigured")}</p>}
                        >
                          <div class="repository-mirror-list grid min-w-0 gap-3">
                            <For each={current().mirrors} keyed={(m) => m.remoteName}>
                              {(m) => (
                                <section
                                  class="repository-mirror-target grid min-w-0 gap-3 border-t border-line-subtle pt-4 [&>button]:justify-self-start"
                                  aria-label={t("settingsOps.mirrorTargetAria", {
                                    url: m().targetURL,
                                  })}
                                >
                                  <p class="font-medium">{m().targetURL}</p>
                                  <p role="status">
                                    {t(
                                      !m().lastAttempt
                                        ? "settingsOps.mirrorStatusNone"
                                        : m().failed
                                          ? "settingsOps.mirrorStatusFailed"
                                          : "settingsOps.mirrorStatusSucceeded",
                                    )}
                                  </p>
                                  <dl class="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 [&_dd]:m-0 [&_dd]:[overflow-wrap:anywhere]">
                                    <dt>{t("settingsOps.mirrorFactLastAttempt")}</dt>
                                    <dd>
                                      {m().lastAttempt
                                        ? formatDateTime(m().lastAttempt ?? "")
                                        : t("settingsOps.mirrorNoAttempt")}
                                    </dd>
                                    <dt>{t("settingsOps.mirrorFactAfterPushes")}</dt>
                                    <dd>
                                      {t(m().syncOnCommit ? "common.enabled" : "common.disabled")}
                                    </dd>
                                    <dt>{t("settingsOps.mirrorFactInterval")}</dt>
                                    <dd>
                                      {m().interval === "1h0m0s"
                                        ? t("settingsOps.mirrorIntervalHourly")
                                        : m().interval}
                                    </dd>
                                    <dt>{t("settingsOps.mirrorFactBranches")}</dt>
                                    <dd>
                                      {m().branchFilter ||
                                        t("settingsOps.mirrorAllBranchesAndTags")}
                                    </dd>
                                  </dl>
                                  <Show
                                    when={confirmRemote() === m().remoteName}
                                    fallback={
                                      <button
                                        type="button"
                                        class="quiet-button justify-self-start"
                                        disabled={busy()}
                                        onClick={() => setConfirmRemote(m().remoteName)}
                                      >
                                        {t("settingsOps.mirrorRemoveBtn")}
                                      </button>
                                    }
                                  >
                                    <p>{t("settingsOps.mirrorRemoveWarning")}</p>
                                    <div class="control-actions">
                                      <button
                                        type="button"
                                        class="quiet-button"
                                        disabled={busy()}
                                        onClick={() => setConfirmRemote(undefined)}
                                      >
                                        {t("settingsOps.mirrorKeepBtn")}
                                      </button>
                                      <button
                                        type="button"
                                        class="danger-button"
                                        disabled={busy()}
                                        onClick={() =>
                                          void runCmd(
                                            () =>
                                              removeRepositoryMirror({
                                                data: {
                                                  id: selectedID(),
                                                  input: {
                                                    commandID: crypto.randomUUID(),
                                                    remoteName: m().remoteName,
                                                    targetURL: m().targetURL,
                                                  },
                                                },
                                              }),
                                            t("settingsOps.mirrorRemovedNotice"),
                                            { remote: m().remoteName },
                                          )
                                        }
                                      >
                                        {t("common.confirmRemoval")}
                                      </button>
                                    </div>
                                  </Show>
                                </section>
                              )}
                            </For>
                          </div>
                        </Show>
                        <Show when={!current().mirrors.length || draft().open}>
                          <form
                            class="repository-mirror-form grid min-w-0 gap-3 border-t border-line-subtle pt-4"
                            aria-label={t("settingsOps.mirrorAddFormTitle")}
                            onSubmit={(ev) => {
                              ev.preventDefault();
                              const cur = draft();
                              if (!cur.token || !cur.confirmed) return;
                              void runCmd(
                                () =>
                                  createRepositoryMirror({
                                    data: {
                                      id: selectedID(),
                                      input: {
                                        commandID: crypto.randomUUID(),
                                        targetURL: cur.target,
                                        username: cur.username,
                                        token: cur.token,
                                        confirmOverwrite: true,
                                      },
                                    },
                                  }),
                                t("settingsOps.mirrorConfiguredNotice"),
                                { onOk: () => patchDraft(() => EMPTY) },
                              );
                            }}
                          >
                            <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">
                              {t("settingsOps.mirrorAddFormTitle")}
                            </h3>
                            <p>{t("settingsOps.mirrorAddFormDesc")}</p>
                            <label class="control-field">
                              {t("settingsOps.mirrorTargetUrlLabel")}
                              <Input
                                type="url"
                                required
                                autocomplete="off"
                                placeholder="https://github.com/team/project.git"
                                value={draft().target}
                                disabled={busy()}
                                onValueChange={(target) => patchDraft({ target, confirmed: false })}
                              />
                            </label>
                            <div class="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
                              <label class="control-field">
                                {t("settingsOps.mirrorGitUsernameLabel")}
                                <Input
                                  required
                                  autocomplete="off"
                                  value={draft().username}
                                  disabled={busy()}
                                  onValueChange={(username) => patchDraft({ username })}
                                />
                              </label>
                              <label class="control-field">
                                {t("settingsOps.releaseAccessTokenLabel")}
                                <Input
                                  type="password"
                                  required
                                  autocomplete="new-password"
                                  spellcheck={false}
                                  aria-describedby={tokenHelpID}
                                  value={draft().token}
                                  disabled={busy()}
                                  onValueChange={(token) => patchDraft({ token })}
                                />
                              </label>
                            </div>
                            <p id={tokenHelpID} class="max-w-[70ch] text-sm text-ink-muted">
                              {t("settingsOps.mirrorTokenHelp")}
                            </p>
                            <label class="control-check">
                              <Checkbox
                                required
                                checked={draft().confirmed}
                                disabled={busy()}
                                onCheckedChange={(c) => patchDraft({ confirmed: c === true })}
                              />
                              {t("settingsOps.mirrorConfirmOverwrite")}
                            </label>
                            <div class="control-actions">
                              <Show when={Boolean(current().mirrors.length)}>
                                <button
                                  type="button"
                                  class="quiet-button"
                                  disabled={busy()}
                                  onClick={() => patchDraft(() => EMPTY)}
                                >
                                  {t("common.cancel")}
                                </button>
                              </Show>
                              <button
                                type="submit"
                                class="primary-button"
                                disabled={busy() || !draft().token || !draft().confirmed}
                              >
                                {t("settingsOps.mirrorAddBtn")}
                              </button>
                            </div>
                          </form>
                        </Show>
                      </>
                    )}
                  </Show>
                </Show>
              </Show>
            </div>
          </SettingsCard>
        )}
      </Show>
    </section>
  );
}
