import { createMemo, createSignal, createUniqueId, For, Show, untrack } from "solid-js";
import type { RepositoryMirrorProject, RepositoryMirrorView } from "#domain/project";
import { formatDateTime, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsCard,
  SettingsCardSkeleton,
  SettingsConfirmInline,
} from "../../app/ui/settings-controls";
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

  const projectsQ = createAsyncRead<RepositoryMirrorProject[], string | null>({
    scope: () => (props.active ? (props.projectID ?? null) : undefined),
    fetch: (_id, signal) => getRepositoryMirrorProjects({ ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsOps.mirrorProjectsLoadError"),
    formatError: () => t("settingsOps.mirrorProjectsLoadError"),
  });
  const selectedID = createMemo(() => {
    const list = projectsQ.data();
    return (
      list?.find((i) => i.id === selectedOverride())?.id ??
      list?.find((i) => i.id === props.projectID)?.id ??
      list?.[0]?.id ??
      ""
    );
  });
  const [confirmRemote, setConfirmRemote] = createSignal<string | undefined>(() => {
    selectedID();
    return undefined;
  });
  const [draft, setDraft] = createSignal<Draft>(() => {
    selectedID();
    props.active;
    return { ...EMPTY };
  });
  const patchDraft = (patch: Partial<Draft>) => setDraft((cur) => ({ ...cur, ...patch }));
  const action = createSettingsAction({
    fallbackError: t("settingsOps.mirrorOperationUnconfirmed"),
    scope: selectedID,
  });
  const mirrorsQ = createAsyncRead<RepositoryMirrorView>({
    scope: () => (props.active && selectedID() ? selectedID() : undefined),
    fetch: (id, signal) => getRepositoryMirrors({ data: id, ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsOps.mirrorStatusUnavailable"),
    formatError: (c) => readableSettingsError(c, t("settingsOps.mirrorStatusUnavailable")),
  });

  const busy = () => action.busy() || mirrorsQ.loading();
  const error = () => action.error() || mirrorsQ.error();
  const loadError = () => (projectsQ.data() === undefined ? (projectsQ.error() ?? "") : "");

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
        const res = await run();
        if (!action.disposed() && untrack(selectedID) === pid) {
          mirrorsQ.mutate(res);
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
          onClick={() => void projectsQ.reload()}
        >
          {t("settingsOps.mirrorReloadProjectsBtn")}
        </button>
      </Show>
      <Show
        when={projectsQ.data()}
        fallback={
          <Show when={!loadError()}>
            <SettingsCardSkeleton rows={3} label={t("settingsOps.mirrorLoadingProjects")} />
          </Show>
        }
      >
        {(list) => (
          <SettingsCard description={t("settingsOps.mirrorIntro1")}>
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
                    <Show when={mirrorsQ.data()?.mirrors.length && !draft().open}>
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
                        void mirrorsQ.reload();
                      }}
                    >
                      {t("settingsOps.mcpRefreshStatus")}
                    </button>
                    <Show when={mirrorsQ.data()?.mirrors.length}>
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
                    when={mirrorsQ.data()}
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
                                    <dd class="tabular-nums">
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
                                    <SettingsConfirmInline
                                      prompt={t("settingsOps.mirrorRemoveWarning")}
                                      cancelLabel={t("settingsOps.mirrorKeepBtn")}
                                      confirmLabel={t("common.confirmRemoval")}
                                      disabled={busy()}
                                      onCancel={() => setConfirmRemote(undefined)}
                                      onConfirm={() =>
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
                                    />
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
                                { onOk: () => setDraft({ ...EMPTY }) },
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
                                  onClick={() => setDraft({ ...EMPTY })}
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
