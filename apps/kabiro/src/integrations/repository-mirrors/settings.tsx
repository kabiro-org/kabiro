import { createMemo, createSignal, createUniqueId, For, Show, untrack } from "solid-js";
import type {
  GitImportHostsView,
  RepositoryMirrorProject,
  RepositoryMirrorView,
} from "#domain/project";
import { formatDateTime, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsCard,
  SettingsCardSkeleton,
  SettingsConfirmInline,
} from "../../app/ui/settings-controls";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { createSettingsAction, readableSettingsError } from "../../shared/settings-action";

type Draft = { open: boolean; target: string; username: string; token: string; confirmed: boolean };
const EMPTY: Draft = { open: false, target: "", username: "", token: "", confirmed: false };

function ApprovedGitHostsCard(props: { active: boolean }) {
  const [hostDraft, setHostDraft] = createSignal("");
  const hostsQ = createAsyncRead<GitImportHostsView, true>({
    scope: () => (props.active ? true : undefined),
    fetch: (_scope, signal) => rpc.getGitImportHosts(undefined, signal),
    fallbackError: t("settingsCore.setupUnavailable"),
    formatError: (c) => readableSettingsError(c, t("settingsCore.setupUnavailable")),
  });
  const saveAction = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });

  async function saveOrigins(origins: string[]) {
    await saveAction.run(
      async () => {
        const updated = await rpc.saveGitImportHosts({ origins });
        if (!saveAction.disposed()) {
          hostsQ.mutate(updated);
          setHostDraft("");
        }
      },
      { notice: t("settingsCore.setupGitHostsSaved") },
    );
  }

  return (
    <SettingsCard
      title={t("settingsCore.setupGitHostsTitle")}
      description={t("settingsCore.setupGitHostsDescription")}
    >
      <Show
        when={hostsQ.data()}
        fallback={
          <Show
            when={hostsQ.error()}
            fallback={
              <SettingsCardSkeleton rows={2} label={t("settingsCore.setupGitHostsTitle")} />
            }
          >
            {(err) => (
              <div class="grid gap-2">
                <p role="alert" class="text-xs text-danger">
                  {err()}
                </p>
                <Button
                  variant="quiet"
                  size="sm"
                  class="justify-self-start"
                  onClick={() => void hostsQ.reload()}
                >
                  {t("common.retry")}
                </Button>
              </div>
            )}
          </Show>
        }
      >
        {(hosts) => (
          <div class="grid gap-3">
            <div class="flex flex-wrap gap-1.5">
              <For each={hosts().defaults} keyed={(o) => o}>
                {(origin) => (
                  <span class="inline-flex items-center rounded-pill border border-line-subtle bg-subpane px-2.5 py-0.5 font-mono text-xs text-ink-muted">
                    {origin()}
                  </span>
                )}
              </For>
              <For each={hosts().custom} keyed={(o) => o}>
                {(origin) => (
                  <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-default bg-input px-2.5 py-0.5 font-mono text-xs text-ink">
                    {origin()}
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent p-0 text-xs text-ink-muted hover:text-danger"
                      disabled={saveAction.busy()}
                      aria-label={`${t("settingsCore.setupGitHostsRemove")} ${origin()}`}
                      onClick={() =>
                        void saveOrigins(hosts().custom.filter((item) => item !== origin()))
                      }
                    >
                      ×
                    </button>
                  </span>
                )}
              </For>
            </div>
            <Show when={saveAction.error()}>
              <p role="alert" class="text-xs text-danger">
                {saveAction.error()}
              </p>
            </Show>
            <Show when={saveAction.notice()}>
              <p role="status" class="text-xs text-ink-muted">
                {saveAction.notice()}
              </p>
            </Show>
            <form
              class="flex flex-wrap items-center gap-2"
              onSubmit={(ev) => {
                ev.preventDefault();
                const value = hostDraft().trim();
                if (!value) return;
                void saveOrigins([...hosts().custom, value]);
              }}
            >
              <Input
                type="url"
                aria-label={t("settingsCore.setupGitHostsTitle")}
                class="min-w-[14rem] flex-1"
                placeholder={t("settingsCore.setupGitHostsPlaceholder")}
                value={hostDraft()}
                disabled={saveAction.busy()}
                onValueChange={(v) => setHostDraft(v)}
              />
              <Button
                type="submit"
                variant="quiet"
                size="md"
                disabled={saveAction.busy() || !hostDraft().trim()}
              >
                {t("settingsCore.setupGitHostsAdd")}
              </Button>
            </form>
          </div>
        )}
      </Show>
    </SettingsCard>
  );
}

export function RepositoryMirrorSettings(props: {
  active: boolean;
  projectID?: string | undefined;
}) {
  const tokenHelpID = `mirror-token-${createUniqueId()}`;
  const [selectedOverride, setSelectedOverride] = createSignal("");
  const [confirmRemote, setConfirmRemote] = createSignal<string | undefined>();
  const [draft, setDraft] = createSignal<Draft>({ ...EMPTY });
  const [busyKind, setBusyKind] = createSignal<"sync" | "other" | null>(null);

  const projectsQ = createAsyncRead<RepositoryMirrorProject[], string | null>({
    scope: () => (props.active ? (props.projectID ?? null) : undefined),
    fetch: (_id, signal) => rpc.getRepositoryMirrorProjects(undefined, signal),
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
  createChangeEffect(
    () => `${selectedID()}:${props.active}`,
    () => {
      setConfirmRemote(undefined);
      setDraft({ ...EMPTY });
    },
  );

  const patchDraft = (patch: Partial<Draft>) => setDraft((cur) => ({ ...cur, ...patch }));
  const action = createSettingsAction({
    fallbackError: t("settingsOps.mirrorOperationUnconfirmed"),
    scope: selectedID,
  });
  const mirrorsQ = createAsyncRead<RepositoryMirrorView>({
    scope: () => (props.active && selectedID() ? selectedID() : undefined),
    fetch: (id, signal) => rpc.getRepositoryMirrors(id, signal),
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
    setBusyKind(opts.sync ? "sync" : "other");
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
          setBusyKind(null);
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
        <Button
          variant="quiet"
          size="md"
          class="justify-self-start"
          onClick={() => void projectsQ.reload()}
        >
          {t("settingsOps.mirrorReloadProjectsBtn")}
        </Button>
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
                      <Button
                        variant="quiet"
                        size="md"
                        disabled={busy()}
                        onClick={() => patchDraft({ open: true })}
                      >
                        {t("settingsOps.mirrorAddBtn")}
                      </Button>
                    </Show>
                    <Button
                      variant="quiet"
                      size="sm"
                      disabled={busy()}
                      onClick={() => {
                        action.reset();
                        setConfirmRemote(undefined);
                        void mirrorsQ.reload();
                      }}
                    >
                      {t("settingsOps.mirrorsRefreshStatus")}
                    </Button>
                    <Show when={mirrorsQ.data()?.mirrors.length}>
                      <Button
                        variant={!draft().open ? "primary" : "quiet"}
                        size="md"
                        disabled={busy() || draft().open}
                        onClick={() =>
                          void runCmd(
                            () => rpc.syncRepositoryMirrors(selectedID()),
                            t("settingsOps.mirrorSyncedNotice"),
                            { sync: true },
                          )
                        }
                      >
                        {t(
                          busyKind() === "sync"
                            ? "settingsOps.mirrorSyncing"
                            : "settingsOps.mirrorSyncNowBtn",
                        )}
                      </Button>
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
                                      <Button
                                        variant="quiet"
                                        size="md"
                                        class="justify-self-start"
                                        disabled={busy()}
                                        onClick={() => setConfirmRemote(m().remoteName)}
                                      >
                                        {t("settingsOps.mirrorRemoveBtn")}
                                      </Button>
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
                                            rpc.removeRepositoryMirror({
                                              id: selectedID(),
                                              input: {
                                                remoteName: m().remoteName,
                                                targetURL: m().targetURL,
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
                                  rpc.createRepositoryMirror({
                                    id: selectedID(),
                                    input: {
                                      targetURL: cur.target,
                                      username: cur.username,
                                      token: cur.token,
                                      confirmOverwrite: true,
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
                                <Button
                                  variant="quiet"
                                  size="md"
                                  disabled={busy()}
                                  onClick={() => setDraft({ ...EMPTY })}
                                >
                                  {t("common.cancel")}
                                </Button>
                              </Show>
                              <Button
                                type="submit"
                                variant="primary"
                                size="md"
                                disabled={busy() || !draft().token || !draft().confirmed}
                              >
                                {t("settingsOps.mirrorAddBtn")}
                              </Button>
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
      <ApprovedGitHostsCard active={props.active} />
    </section>
  );
}
