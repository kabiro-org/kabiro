import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { z } from "zod";
import { type MonitoringView, monitoringSave } from "#domain/monitoring";
import { formatDateTime, formatPlural, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { CopyButton } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import {
  SecretRevealField,
  SettingsCard,
  SettingsCardSkeleton,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { createSettingsAction } from "../../shared/settings-action";

type MonitoringHook = MonitoringView["hooks"][number];
type MonitoringIncident = MonitoringView["incidents"][number];
type MonitoringDraft = z.infer<typeof monitoringSave> & { editing: boolean };

const fmtTime = (v: string) =>
  formatDateTime(v, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function MonitoringSettings(props: {
  active: boolean;
  embedded?: boolean | undefined;
  project: { id: string; name: string } | undefined;
  navigation?: JSX.Element;
  onFixIncident?: ((event: MonitoringIncident, hookName: string) => void) | undefined;
}) {
  const scope = createMemo(() => (props.active ? props.project?.id : undefined));
  const inputs = createAsyncRead<MonitoringView>({
    scope,
    readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
    fetch: (id, signal) => rpc.getProjectMonitoring(id, signal),
    fallbackError: "Inputs could not load.",
  });
  const [draft, setDraft] = createSignal<MonitoringDraft | null>(null);
  const [secret, setSecret] = createSignal<{
    url: string;
    rotated: boolean;
    revealed: boolean;
  } | null>(null);
  const action = createSettingsAction({
    fallbackError: "The Input command could not be confirmed.",
    scope: () => `${props.project?.id ?? ""}:${props.active}`,
  });

  createChangeEffect(
    () => `${props.project?.id ?? ""}:${props.active}`,
    () => {
      setDraft(null);
      setSecret(null);
    },
  );

  const editable = () => Boolean(inputs.data()?.canManage && !action.busy() && draft());
  const canSave = () => editable() && Boolean(draft()?.name.trim());

  const openEditor = (hook?: MonitoringHook) => {
    if (!props.project || !inputs.data()?.canManage || action.busy()) return;
    action.reset();
    setDraft({
      id: hook?.id ?? crypto.randomUUID(),
      editing: Boolean(hook),
      name: hook?.name ?? "",
      enabled: true,
    });
  };
  const patchDraft = (patch: Partial<MonitoringDraft>) => {
    if (editable()) setDraft((c) => (c ? { ...c, ...patch } : null));
  };

  async function runOp(
    projectId: string,
    notice: string,
    rotated: boolean,
    fn: () => Promise<{ url?: string | null }>,
  ) {
    if (action.busy() || projectId !== props.project?.id) return;
    const isCurrent = () => projectId === props.project?.id;
    await action.run(
      async () => {
        const value = await fn().catch(async (cause) => {
          if (isCurrent()) await inputs.reload();
          throw cause;
        });
        if (!isCurrent()) return undefined;
        setDraft(null);
        setSecret(value.url ? { url: value.url, rotated, revealed: false } : null);
        await inputs.reload();
        return notice;
      },
      { isCurrent, notice: (msg) => msg },
    );
  }

  function act(hook: MonitoringHook, kind: "disable" | "rotate") {
    const project = props.project;
    if (!project || !inputs.data()?.canManage || action.busy()) return;
    const data = { projectId: project.id, id: hook.id };
    const notice =
      kind === "rotate"
        ? "Key rotated and Input disabled. Update the sender, then enable this Input."
        : "Input disabled.";
    void runOp(project.id, notice, kind === "rotate", () =>
      kind === "disable" ? rpc.disableProjectMonitoring(data) : rpc.rotateProjectMonitoring(data),
    );
  }

  function submitDraft(event: SubmitEvent) {
    event.preventDefault();
    const [cur, projectId] = [draft(), props.project?.id];
    if (!cur || !projectId || !canSave()) return;
    const existing = inputs.data()?.hooks.find((i) => i.id === cur.id);
    const notice = t(
      cur.editing && !(existing?.enabled ?? false)
        ? "settingsOps.monitoringNoticeReenabled"
        : "settingsOps.monitoringNoticeEnabled",
    );
    const { editing: _, ...payload } = cur;
    void runOp(projectId, notice, false, () =>
      rpc.saveProjectMonitoring({ id: projectId, input: monitoringSave.parse(payload) }),
    );
  }

  return (
    <section
      class="input-settings flex h-full min-h-0 flex-col bg-transparent text-sm leading-[var(--leading-body)] text-ink [&_svg]:size-4! [&_svg]:shrink-0"
      aria-label={t("settingsOps.monitoringSectionAria")}
      aria-busy={inputs.loading() || action.busy() ? "true" : "false"}
    >
      <div
        class={
          props.embedded
            ? "min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-24 max-[760px]:px-4"
            : "min-h-0 flex-1 px-[var(--settings-canvas-inline)] pt-2 pb-8 @max-[760px]/workspace:px-4"
        }
      >
        <div class="mx-auto w-full max-w-[var(--settings-canvas-max,52rem)]">
          <Show when={props.embedded} fallback={props.navigation}>
            <header class="mb-5 grid gap-3 border-b border-line-subtle pb-4">
              <div>
                <h2 class="m-0 font-sans text-md font-semibold leading-[var(--leading-label)] tracking-[-0.015em] text-ink">
                  {t("common.inputsAndPublishing")}
                </h2>
                <p class="m-0 mt-1 max-w-[70ch] text-xs leading-relaxed text-ink-muted">
                  {t("settingsOps.monitoringIntro")}
                </p>
              </div>
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2">
                  <span class="font-mono text-[10.5px] font-semibold text-ink">
                    OTLP /v1/traces
                  </span>
                  <span class="text-xs text-ink-muted">
                    {t("settingsOps.monitoringPillarTopology")}
                  </span>
                </div>
                <div class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2">
                  <span class="font-mono text-[10.5px] font-semibold text-ink">
                    service.version
                  </span>
                  <span class="text-xs text-ink-muted">
                    {t("settingsOps.monitoringPillarReleases")}
                  </span>
                </div>
                <div class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2">
                  <span class="font-mono text-[10.5px] font-semibold text-ink">JSON Webhooks</span>
                  <span class="text-xs text-ink-muted">
                    {t("settingsOps.monitoringPillarIncidents")}
                  </span>
                </div>
              </div>
            </header>
          </Show>
          <Show when={inputs.error()}>
            {(err) => (
              <div class="mb-3 text-danger" role="alert">
                <p class="m-0">{err()}</p>
                <button
                  type="button"
                  class="workspace-action mt-2"
                  disabled={action.busy()}
                  onClick={() => untrack(scope) && void inputs.reload()}
                >
                  {t("settingsOps.monitoringRetryLoading")}
                </button>
              </div>
            )}
          </Show>
          <Show when={action.error() && !draft()}>
            <p class="m-0 mb-3 text-danger" role="alert">
              {action.error()}
            </p>
          </Show>
          <Show when={(action.busy() || action.notice()) && !draft()}>
            <p class="m-0 mb-3 text-xs text-ink-muted" role="status">
              {action.busy() ? t("settingsOps.monitoringSaving") : action.notice()}
            </p>
          </Show>

          <Show when={secret()}>
            {(cur) => (
              <section
                class="input-setup-result mb-5 max-w-[var(--settings-canvas-max,52rem)]"
                aria-label={t("settingsOps.monitoringSecretAria")}
              >
                <SettingsCard
                  title={t(
                    cur().rotated
                      ? "settingsOps.monitoringSecretRotatedTitle"
                      : "settingsOps.monitoringSecretReadyTitle",
                  )}
                  description={t("settingsOps.monitoringSecretCopyHelp")}
                  footer={
                    <Button
                      variant="quiet"
                      size="md"
                      class="h-8 px-3.5 text-xs"
                      onClick={() => setSecret(null)}
                    >
                      {t("common.done")}
                    </Button>
                  }
                >
                  <SecretRevealField
                    value={cur().url}
                    revealed={cur().revealed}
                    onToggleReveal={() =>
                      setSecret((s) => (s ? { ...s, revealed: !s.revealed } : null))
                    }
                    revealLabel={t("settingsOps.monitoringRevealUrl")}
                    hideLabel={t("settingsOps.monitoringHideUrl")}
                    copyLabel={t("common.copyUrl")}
                    copyAria={t("common.copyUrl")}
                    copyScope={props.project?.id}
                    copyClass="primary-button h-9 px-3.5 text-xs"
                    copySuccessMessage={t("settingsOps.monitoringCopyUrlSuccess")}
                    copyErrorMessage={t("settingsOps.monitoringCopyUrlError")}
                    extraActions={
                      <CopyButton
                        value={`OTEL_EXPORTER_OTLP_ENDPOINT="${cur().url}"`}
                        label={t("settingsOps.monitoringCopySnippet")}
                        accessibleLabel={t("settingsOps.monitoringCopySnippet")}
                        scope={`${props.project?.id ?? ""}-otel`}
                        class="quiet-button h-9 px-3 text-xs"
                        successMessage={t("settingsOps.monitoringCopySnippetSuccess")}
                        errorMessage={t("settingsOps.monitoringCopyUrlError")}
                      />
                    }
                  />
                </SettingsCard>
              </section>
            )}
          </Show>

          <Show
            when={inputs.data()}
            fallback={
              <Show when={inputs.loading()}>
                <SettingsCardSkeleton
                  rows={2}
                  showHeader={false}
                  label={t("settingsOps.monitoringLoading")}
                />
              </Show>
            }
          >
            {(current) => (
              <>
                <Show when={!current().canManage}>
                  <p class="m-0 mb-4 max-w-[70ch] text-xs text-ink-muted">
                    {t("settingsOps.monitoringViewerHint")}
                  </p>
                </Show>
                <SettingsCard
                  title={t("settingsOps.monitoringEndpointsCardTitle")}
                  description={t("settingsOps.monitoringEndpointsCardDesc")}
                  ariaLabel={t("settingsOps.monitoringConfiguredListAria")}
                  actions={
                    <Show when={current().canManage}>
                      <Button
                        variant="primary"
                        size="sm"
                        class="h-8 min-h-8 px-3 py-0 text-xs"
                        disabled={action.busy()}
                        onClick={() => openEditor()}
                      >
                        {t("settingsOps.monitoringAddInputBtn")}
                      </Button>
                    </Show>
                  }
                >
                  <div class="input-list settings-rows divide-y divide-line-subtle">
                    <For
                      each={current().hooks}
                      keyed={(h) => h.id}
                      fallback={
                        <div class="input-empty px-2 py-5">
                          <h3 class="mt-0 mb-1.5 text-sm font-semibold text-ink">
                            {t("settingsOps.monitoringEmptyTitle")}
                          </h3>
                          <p class="m-0 max-w-[66ch] text-xs leading-relaxed text-ink-muted">
                            {t("settingsOps.monitoringEmptyBody")}
                          </p>
                        </div>
                      }
                    >
                      {(hook) => {
                        const lastTs = () =>
                          current().incidents.find((i) => i.hookId === hook().id)?.lastSeenAt ??
                          hook().lastReceivedAt;
                        const aria = () => t("common.actionsForNamed", { name: hook().name });
                        return (
                          <article
                            class="input-row flex items-center gap-3 px-2 py-3.5 transition-colors hover:bg-row-hover"
                            aria-label={t("settingsOps.monitoringRowAria", { name: hook().name })}
                          >
                            <div class="grid min-w-0 flex-1 gap-1">
                              <div class="flex flex-wrap items-center gap-2">
                                <span
                                  class={[
                                    "size-2 flex-none rounded-full",
                                    hook().enabled ? "bg-[var(--color-success)]" : "bg-ink-faint",
                                  ]}
                                  title={t(hook().enabled ? "common.enabled" : "common.disabled")}
                                />
                                <h3 class="m-0 wrap-anywhere text-sm font-semibold text-ink">
                                  {hook().name}
                                </h3>
                                <Show when={!hook().enabled}>
                                  <span
                                    class="text-xs font-medium text-ink-muted"
                                    data-state="disabled"
                                  >
                                    {t("common.disabled")}
                                  </span>
                                </Show>
                              </div>
                              <p class="m-0 wrap-anywhere text-xs text-ink-muted">
                                <span class="tabular-nums">
                                  {lastTs()
                                    ? t("settingsOps.monitoringLastReceived", {
                                        time: fmtTime(lastTs() as string),
                                      })
                                    : t("settingsOps.monitoringWaitingFirstRequest")}
                                </span>
                              </p>
                            </div>
                            <Show when={current().canManage}>
                              <Menu>
                                <MenuTrigger
                                  class="quiet-button workspace-menu-trigger size-8 p-0"
                                  aria-label={aria()}
                                >
                                  <Icon name="more" />
                                </MenuTrigger>
                                <MenuContent class="w-[200px]" align="end" aria-label={aria()}>
                                  <MenuItem
                                    value="edit"
                                    class="px-3 py-2"
                                    disabled={action.busy()}
                                    onSelect={() => openEditor(hook())}
                                  >
                                    {t("settingsOps.monitoringEditInput")}
                                  </MenuItem>
                                  <Show when={hook().enabled}>
                                    <MenuItem
                                      value="disable"
                                      class="px-3 py-2"
                                      disabled={action.busy()}
                                      onSelect={() => act(hook(), "disable")}
                                    >
                                      {t("settingsOps.monitoringDisableInput")}
                                    </MenuItem>
                                  </Show>
                                  <MenuItem
                                    value="rotate"
                                    class="px-3 py-2"
                                    disabled={action.busy()}
                                    onSelect={() => act(hook(), "rotate")}
                                  >
                                    {t("settingsOps.monitoringRotateKeyMenu")}
                                  </MenuItem>
                                </MenuContent>
                              </Menu>
                            </Show>
                          </article>
                        );
                      }}
                    </For>
                  </div>
                </SettingsCard>

                <Show when={current().incidents.length > 0}>
                  <SettingsCard
                    class="input-events mt-5"
                    title={t("settingsOps.monitoringRecentRequestsTitle")}
                    ariaLabel={t("settingsOps.monitoringRecentActivityAria")}
                  >
                    <div class="settings-rows divide-y divide-line-subtle">
                      <For each={current().incidents} keyed={(e) => e.id}>
                        {(ev) => {
                          const hookName = () =>
                            current().hooks.find((h) => h.id === ev().hookId)?.name ??
                            t("settingsOps.monitoringInputFallbackName");
                          return (
                            <article
                              class="input-event px-2 py-3.5 transition-colors hover:bg-row-hover"
                              id={`input-event-${ev().id}`}
                            >
                              <div class="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3">
                                <div>
                                  <strong class="block text-sm font-medium text-ink">
                                    {ev().title}
                                  </strong>
                                  <small class="text-xs text-ink-muted">
                                    {hookName()} ·{" "}
                                    {formatPlural(ev().occurrences, {
                                      one: "settingsOps.monitoringDeliveriesOne",
                                      other: "settingsOps.monitoringDeliveriesOther",
                                    })}
                                  </small>
                                </div>
                                <time
                                  class="text-xs text-ink-muted tabular-nums"
                                  datetime={ev().lastSeenAt}
                                >
                                  {fmtTime(ev().lastSeenAt)}
                                </time>
                              </div>
                              <Show when={props.onFixIncident}>
                                <div class="mt-2">
                                  <Button
                                    variant="quiet"
                                    size="sm"
                                    class="h-7.5 px-3 text-xs"
                                    onClick={() => props.onFixIncident?.(ev(), hookName())}
                                  >
                                    {t("desktop.systemFixInThread")}
                                  </Button>
                                </div>
                              </Show>
                            </article>
                          );
                        }}
                      </For>
                    </div>
                  </SettingsCard>
                </Show>
              </>
            )}
          </Show>
        </div>
      </div>

      <SettingsDialog
        open={props.active && Boolean(draft())}
        title={t(
          draft()?.editing ? "settingsOps.monitoringEditInput" : "settingsOps.monitoringNewInput",
        )}
        subtitle={t("settingsOps.monitoringEditorSubtitle")}
        closeDisabled={action.busy()}
        onClose={() => setDraft(null)}
      >
        <Show when={draft()}>
          {(cur) => (
            <form
              class="input-editor grid max-w-[520px] gap-4"
              aria-label={t("settingsOps.monitoringConfigAria")}
              onSubmit={submitDraft}
            >
              <fieldset class="m-0 grid min-w-0 gap-4 border-0 p-0" disabled={!editable()}>
                <label class="control-field">
                  {t("common.name")}
                  <Input
                    required
                    maxlength={100}
                    value={cur().name}
                    placeholder={t("settingsOps.monitoringNamePlaceholder")}
                    onValueChange={(name) => patchDraft({ name })}
                  />
                </label>
              </fieldset>
              <Show when={action.error()}>
                {(err) => (
                  <p class="m-0 text-danger" role="alert">
                    {err()}
                  </p>
                )}
              </Show>
              <footer class="flex items-center justify-end gap-3 border-t border-line-subtle pt-3">
                <Button
                  variant="quiet"
                  size="md"
                  disabled={action.busy()}
                  onClick={() => setDraft(null)}
                >
                  {t("common.cancel")}
                </Button>
                <Button type="submit" variant="primary" size="md" disabled={!canSave()}>
                  {t(
                    cur().editing
                      ? "settingsOps.monitoringSaveAndEnableBtn"
                      : "settingsOps.monitoringCreateInputBtn",
                  )}
                </Button>
              </footer>
            </form>
          )}
        </Show>
      </SettingsDialog>
    </section>
  );
}
