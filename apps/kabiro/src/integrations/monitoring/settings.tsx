import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { z } from "zod";
import {
  defaultInputInstructions,
  type MonitoringView,
  monitoringSave,
  monitoringSourceAvailable,
} from "#domain/monitoring";
import type { MCPLibraryView } from "#domain/skills-and-mcp";
import { formatDateTime, formatPlural, type TranslationKey, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { CopyButton } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { SettingsCard, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import {
  disableProjectMonitoring,
  getMCPLibrary,
  getProjectMonitoring,
  rotateProjectMonitoring,
  saveProjectMonitoring,
} from "../../platform/server-functions/integrations";
import { createSettingsAction } from "../../shared/settings-action";

type MonitoringHook = MonitoringView["hooks"][number];
type MonitoringDraft = { projectId: string; input: z.infer<typeof monitoringSave> };

const INCIDENT_STATE_KEYS: Record<MonitoringView["incidents"][number]["state"], TranslationKey> = {
  queued: "settingsOps.releaseStatePending",
  diagnosing: "settingsOps.monitoringIncidentDiagnosing",
  prepared: "settingsOps.monitoringIncidentPrepared",
  "insufficient-context": "settingsOps.monitoringIncidentInsufficientContext",
  "not-application-defect": "settingsOps.monitoringIncidentNotAppDefect",
  blocked: "settingsOps.monitoringIncidentBlocked",
};
const PAYLOAD_EXAMPLE = JSON.stringify(
  {
    id: "request-42",
    title: "Make invoice exports easier to find",
    description: "People cannot find the export action from the invoice list.",
    context: { source: "Product feedback" },
  },
  null,
  2,
);
const formatTime = (value: string) =>
  formatDateTime(value, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function MonitoringSettings(props: {
  active: boolean;
  embedded?: boolean | undefined;
  headerNav?: JSX.Element | undefined;
  windowChrome?: StudioWindowChrome | undefined;
  footer?: ((projectID: string) => JSX.Element) | undefined;
  project: { id: string; name: string } | undefined;
  navigation?: JSX.Element;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
  onFixIncident?:
    | ((event: MonitoringView["incidents"][number], hookName: string) => void)
    | undefined;
}) {
  const scope = createMemo(() => (props.active ? props.project?.id : undefined));
  const inputs = createAsyncRead<MonitoringView>({
    scope,
    readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
    fetch: (id, signal) => getProjectMonitoring({ data: id, ...(signal ? { signal } : {}) }),
    fallbackError: "Inputs could not load.",
  });
  const mcpSources = createAsyncRead<MCPLibraryView>({
    scope,
    readSource: (id) => ({ projectId: id, scope: "sources", resourceId: id }),
    fetch: (id, signal) =>
      getMCPLibrary({ data: { projectId: id }, ...(signal ? { signal } : {}) }),
    fallbackError: "Sources could not load.",
  });
  const [draft, setDraft] = createSignal<MonitoringDraft | null>(null);
  const [secret, setSecret] = createSignal<{
    projectId: string;
    url: string;
    rotated: boolean;
    revealed: boolean;
  } | null>(null);
  const [expandedHookID, setExpandedHookID] = createSignal<string | null>(null);
  const action = createSettingsAction({
    fallbackError: "The Input command could not be confirmed.",
    scope: () => `${props.project?.id ?? ""}:${props.active}`,
  });

  const load = async (id = untrack(scope)) => {
    if (id) await Promise.all([inputs.reload(), mcpSources.reload()]);
  };
  const activeSecret = () => {
    const cur = secret();
    return cur && props.active && cur.projectId === props.project?.id ? cur : null;
  };
  const sources = () => mcpSources.data()?.entries ?? [];
  const available = () =>
    sources().filter((e) => monitoringSourceAvailable(e, props.project?.id ?? ""));
  const selectedIds = () => draft()?.input.connectionIds ?? [];
  const editable = () =>
    Boolean(inputs.data()?.canManage && !action.busy() && draft()?.projectId === props.project?.id);
  const canSave = () =>
    editable() &&
    Boolean(draft()?.input.name.trim()) &&
    Boolean(draft()?.input.instructions.trim()) &&
    selectedIds().every((id) => available().some((s) => s.id === id));
  const sourceName = (id: string) =>
    sources().find((e) => e.id === id)?.current.content.name ??
    t("settingsOps.monitoringUnavailableSource");
  const loading = () => inputs.loading() || mcpSources.loading();
  const readError = () => inputs.error() || mcpSources.error();

  const openEditor = (hook?: MonitoringHook) => {
    const project = props.project;
    if (!project || !inputs.data()?.canManage || action.busy()) return;
    action.reset();
    setDraft({
      projectId: project.id,
      input: {
        commandId: crypto.randomUUID(),
        id: hook?.id ?? crypto.randomUUID(),
        expectedVersion: hook?.version ?? 0,
        name: hook?.name ?? "",
        instructions: hook?.instructions ?? defaultInputInstructions,
        connectionIds: [...new Set(hook?.connectionIds ?? [])],
        enabled: true,
      },
    });
  };
  const patchDraft = (patch: Partial<MonitoringDraft["input"]>) => {
    if (editable())
      setDraft((cur) =>
        cur ? { ...cur, input: { ...cur.input, ...patch, commandId: crypto.randomUUID() } } : null,
      );
  };

  async function runOp(
    projectId: string,
    notice: string,
    rotated: boolean,
    fn: () => Promise<{ url?: string | null | undefined }>,
  ) {
    if (action.busy() || projectId !== props.project?.id) return;
    const isCurrent = () => projectId === props.project?.id;
    await action.run(
      async () => {
        const value = await fn().catch(async (cause) => {
          if (isCurrent()) await load();
          throw cause;
        });
        if (!isCurrent()) return undefined;
        setDraft(null);
        setSecret(value.url ? { projectId, url: value.url, rotated, revealed: false } : null);
        await load();
        return notice;
      },
      { isCurrent, notice: (msg) => msg },
    );
  }

  function act(hook: MonitoringHook, kind: "disable" | "rotate") {
    const project = props.project;
    if (!project || !inputs.data()?.canManage || action.busy()) return;
    const data = {
      projectId: project.id,
      id: hook.id,
      input: { commandId: crypto.randomUUID(), expectedVersion: hook.version },
    };
    void runOp(
      project.id,
      kind === "rotate"
        ? "Key rotated and Input disabled. Update the sender, then review and enable this Input."
        : "Input disabled. Pending automatic work is stopped; retained Tickets are unchanged.",
      kind === "rotate",
      () =>
        kind === "disable" ? disableProjectMonitoring({ data }) : rotateProjectMonitoring({ data }),
    );
  }

  return (
    <section
      class="input-settings flex h-full min-h-0 flex-col bg-transparent text-sm leading-[var(--leading-body)] text-ink [&_svg]:size-4! [&_svg]:shrink-0"
      aria-label={t("settingsOps.monitoringSectionAria")}
      aria-busy={loading() || action.busy() ? "true" : "false"}
    >
      <Show when={props.windowChrome || props.headerNav}>
        <WindowChromeBar
          draggable={props.windowChrome?.draggable}
          onDragStart={props.windowChrome?.onDragStart}
          onContextMenu={props.windowChrome?.onContextMenu}
          start={
            <Show
              when={props.headerNav}
              fallback={
                <div class="flex items-center gap-2">
                  {props.navigation}
                  <h2 class="m-0 text-sm font-semibold text-ink">
                    {t("common.inputsAndPublishing")}
                  </h2>
                </div>
              }
            >
              {props.headerNav}
              <h2 class="sr-only">{t("common.inputsAndPublishing")}</h2>
            </Show>
          }
          actions={
            <Show when={inputs.data()?.canManage}>
              <button
                type="button"
                class="primary-button h-7 min-h-7 px-2.5 py-0 text-xs"
                disabled={action.busy()}
                onClick={() => openEditor()}
              >
                {t("settingsOps.monitoringAddInputBtn")}
              </button>
            </Show>
          }
          windowControls={
            props.windowChrome ? (
              <WindowControlCluster
                hasActions={Boolean(inputs.data()?.canManage)}
                onSwap={props.windowChrome.onSwap}
                onClose={props.windowChrome.onClose}
                closeLabel={props.windowChrome.closeLabel}
              />
            ) : undefined
          }
        />
      </Show>

      <div
        class={
          props.windowChrome || props.headerNav
            ? "min-h-0 flex-1 overflow-y-auto px-6 py-5"
            : "min-h-0 flex-1 px-[var(--settings-canvas-inline)] pt-2 pb-8 @max-[760px]/workspace:px-4"
        }
      >
        <div class="mx-auto w-full max-w-[var(--settings-canvas-max,52rem)]">
          <Show when={!props.windowChrome && !props.headerNav && inputs.data()?.canManage}>
            <div class="mb-4 flex justify-end">
              <button
                type="button"
                class="primary-button h-8 min-h-8 px-3 py-0 text-xs"
                disabled={action.busy()}
                onClick={() => openEditor()}
              >
                {t("settingsOps.monitoringAddInputBtn")}
              </button>
            </div>
          </Show>
          <Show when={readError()}>
            <div class="mb-3 text-danger" role="alert">
              <p class="m-0">{readError()}</p>
              <button
                type="button"
                class="workspace-action mt-2"
                disabled={action.busy()}
                onClick={() => void load()}
              >
                {t("settingsOps.monitoringRetryLoading")}
              </button>
            </div>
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

          <Show when={activeSecret()}>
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
                    <button
                      type="button"
                      class="quiet-button h-8 px-3.5 text-xs"
                      onClick={() => setSecret(null)}
                    >
                      {t("common.done")}
                    </button>
                  }
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <Input
                      type={cur().revealed ? "text" : "password"}
                      class="h-9 min-w-[240px] flex-1 font-mono text-xs"
                      readonly
                      value={cur().url}
                      autocomplete="off"
                      spellcheck={false}
                    />
                    <button
                      type="button"
                      class="quiet-button h-9 px-3 text-xs"
                      onClick={() => setSecret((s) => (s ? { ...s, revealed: !s.revealed } : null))}
                    >
                      {t(
                        cur().revealed
                          ? "settingsOps.monitoringHideUrl"
                          : "settingsOps.monitoringRevealUrl",
                      )}
                    </button>
                    <CopyButton
                      value={cur().url}
                      label={t("common.copyUrl")}
                      accessibleLabel={t("common.copyUrl")}
                      scope={cur().projectId}
                      class="primary-button h-9 px-3.5 text-xs"
                      successMessage={t("settingsOps.monitoringCopyUrlSuccess")}
                      errorMessage={t("settingsOps.monitoringCopyUrlError")}
                    />
                    <CopyButton
                      value={`OTEL_EXPORTER_OTLP_ENDPOINT="${cur().url}"`}
                      label={t("settingsOps.monitoringCopySnippet")}
                      accessibleLabel={t("settingsOps.monitoringCopySnippet")}
                      scope={`${cur().projectId}-otel`}
                      class="quiet-button h-9 px-3 text-xs"
                      successMessage={t("settingsOps.monitoringCopySnippetSuccess")}
                      errorMessage={t("settingsOps.monitoringCopyUrlError")}
                    />
                  </div>
                </SettingsCard>
              </section>
            )}
          </Show>

          <Show
            when={inputs.data()}
            fallback={
              <Show when={loading()}>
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
                >
                  <div class="input-list settings-rows divide-y divide-line-subtle">
                    <For
                      each={current().hooks}
                      keyed={(hook) => hook.id}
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
                          current().incidents.find((item) => item.hookId === hook().id)
                            ?.lastSeenAt ?? hook().lastReceivedAt;
                        return (
                          <article
                            class="input-row px-2 py-3.5 transition-colors hover:bg-row-hover"
                            aria-label={t("settingsOps.monitoringRowAria", { name: hook().name })}
                          >
                            <div class="flex items-center gap-3">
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
                                  {hook().connectionIds.length
                                    ? hook().connectionIds.map(sourceName).join(" · ")
                                    : t("settingsOps.monitoringProjectContext")}{" "}
                                  ·{" "}
                                  <span class="tabular-nums">
                                    {lastTs()
                                      ? t("settingsOps.monitoringLastReceived", {
                                          time: formatTime(lastTs() as string),
                                        })
                                      : t("settingsOps.monitoringWaitingFirstRequest")}
                                  </span>
                                </p>
                              </div>
                              <div class="flex flex-none items-center gap-1.5">
                                <button
                                  type="button"
                                  class="quiet-button h-8 px-3 text-xs"
                                  onClick={() =>
                                    setExpandedHookID((cur) =>
                                      cur === hook().id ? null : hook().id,
                                    )
                                  }
                                >
                                  {t("settingsOps.details")}
                                </button>
                                <Show when={current().canManage}>
                                  <Menu>
                                    <MenuTrigger
                                      class="quiet-button workspace-menu-trigger size-8 p-0"
                                      aria-label={t("common.actionsForNamed", {
                                        name: hook().name,
                                      })}
                                    >
                                      <Icon name="more" />
                                    </MenuTrigger>
                                    <MenuContent
                                      class="w-[200px]"
                                      align="end"
                                      aria-label={t("common.actionsForNamed", {
                                        name: hook().name,
                                      })}
                                    >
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
                              </div>
                            </div>
                            <Show when={expandedHookID() === hook().id}>
                              <div class="mt-3 grid grid-cols-2 gap-4 rounded-sm border border-line-subtle bg-subpane p-3 @max-[900px]/workspace:grid-cols-1">
                                <div class="grid content-start gap-1">
                                  <strong class="text-xs font-medium">{t("common.task")}</strong>
                                  <p class="m-0 whitespace-pre-wrap text-xs text-ink-soft">
                                    {hook().instructions}
                                  </p>
                                </div>
                                <div class="grid content-start gap-1">
                                  <strong class="text-xs font-medium">
                                    {t("settingsOps.monitoringWhatToSend")}
                                  </strong>
                                  <pre class="m-0 overflow-auto rounded-sm bg-input p-2 font-mono text-xs">
                                    <code>{PAYLOAD_EXAMPLE}</code>
                                  </pre>
                                </div>
                              </div>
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
                      <For each={current().incidents} keyed={(event) => event.id}>
                        {(event) => {
                          const hookName = () =>
                            current().hooks.find((h) => h.id === event().hookId)?.name ??
                            t("settingsOps.monitoringInputFallbackName");
                          return (
                            <article
                              class="input-event px-5 py-3.5"
                              id={`input-event-${event().id}`}
                            >
                              <div class="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-3">
                                <div>
                                  <strong class="block text-sm font-medium text-ink">
                                    {event().title}
                                  </strong>
                                  <small class="text-xs text-ink-muted">
                                    {hookName()} ·{" "}
                                    {formatPlural(event().occurrences, {
                                      one: "settingsOps.monitoringDeliveriesOne",
                                      other: "settingsOps.monitoringDeliveriesOther",
                                    })}
                                  </small>
                                </div>
                                <span
                                  class="text-xs text-ink-muted tabular-nums data-[state=prepared]:text-success data-[state=blocked]:text-danger"
                                  data-state={event().state}
                                >
                                  {t(INCIDENT_STATE_KEYS[event().state])}
                                </span>
                                <time
                                  class="text-xs text-ink-muted tabular-nums"
                                  datetime={event().lastSeenAt}
                                >
                                  {formatTime(event().lastSeenAt)}
                                </time>
                              </div>
                              <Show
                                when={
                                  event().reason ||
                                  (event().ticketId && props.onOpenTicket) ||
                                  props.onFixIncident
                                }
                              >
                                <div class="mt-2 grid justify-items-start gap-2">
                                  <Show when={event().reason}>
                                    <p class="m-0 text-xs text-ink-soft">{event().reason}</p>
                                  </Show>
                                  <div class="flex flex-wrap items-center gap-2">
                                    <Show when={event().ticketId && props.onOpenTicket}>
                                      <button
                                        type="button"
                                        class="quiet-button h-7.5 px-3 text-xs"
                                        onClick={() => {
                                          const tid = event().ticketId;
                                          if (tid && props.project?.id)
                                            props.onOpenTicket?.(tid, props.project.id);
                                        }}
                                      >
                                        {t("common.openTicket")}
                                      </button>
                                    </Show>
                                    <Show when={props.onFixIncident}>
                                      <button
                                        type="button"
                                        class="quiet-button h-7.5 px-3 text-xs"
                                        onClick={() => props.onFixIncident?.(event(), hookName())}
                                      >
                                        {t("desktop.systemFixInThread")}
                                      </button>
                                    </Show>
                                  </div>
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
          <Show when={props.project?.id}>{(projectID) => <>{props.footer?.(projectID())}</>}</Show>
        </div>
      </div>

      <SettingsDialog
        open={props.active && Boolean(draft())}
        title={t(
          draft()?.input.expectedVersion
            ? "settingsOps.monitoringEditInput"
            : "settingsOps.monitoringNewInput",
        )}
        subtitle={t("settingsOps.monitoringEditorSubtitle")}
        wide
        closeDisabled={action.busy()}
        onClose={() => setDraft(null)}
      >
        <Show when={draft()}>
          {(activeDraft) => (
            <form
              class="input-editor grid max-w-[680px] gap-4"
              aria-label={t("settingsOps.monitoringConfigAria")}
              onSubmit={(event) => {
                event.preventDefault();
                const cur = draft();
                if (!cur || !canSave()) return;
                const existing = inputs.data()?.hooks.find((item) => item.id === cur.input.id);
                const notice = t(
                  cur.input.expectedVersion > 0 && !(existing?.enabled ?? false)
                    ? "settingsOps.monitoringNoticeReenabled"
                    : "settingsOps.monitoringNoticeEnabled",
                );
                const parsed = monitoringSave.parse(cur.input);
                void runOp(cur.projectId, notice, false, () =>
                  saveProjectMonitoring({ data: { id: cur.projectId, input: parsed } }),
                );
              }}
            >
              <fieldset class="m-0 grid min-w-0 gap-4 border-0 p-0" disabled={!editable()}>
                <label class="control-field">
                  {t("common.name")}
                  <Input
                    required
                    maxlength={100}
                    value={activeDraft().input.name}
                    placeholder={t("settingsOps.monitoringNamePlaceholder")}
                    onValueChange={(name) => patchDraft({ name })}
                  />
                </label>
                <label class="control-field">
                  {t("common.task")}
                  <Textarea
                    required
                    class="min-h-[140px]"
                    rows={4}
                    maxlength={6000}
                    value={activeDraft().input.instructions}
                    onValueChange={(instructions) => patchDraft({ instructions })}
                  />
                </label>
                <fieldset class="m-0 grid min-w-0 gap-2 border-0 border-t border-line-subtle px-0 pt-3">
                  <legend class="mb-2 font-medium">
                    {t("settingsOps.monitoringConnectedSources")}
                  </legend>
                  <For
                    each={available()}
                    keyed={(source) => source.id}
                    fallback={
                      <p class="m-0 py-1 text-xs text-ink-muted">
                        {t("settingsOps.monitoringNoSources")}
                      </p>
                    }
                  >
                    {(source) => (
                      <label class="flex min-h-8 items-center gap-3 text-sm">
                        <Checkbox
                          checked={selectedIds().includes(source().id)}
                          onCheckedChange={() =>
                            patchDraft({
                              connectionIds: selectedIds().includes(source().id)
                                ? selectedIds().filter((v) => v !== source().id)
                                : [...selectedIds(), source().id],
                            })
                          }
                        />
                        <span>{sourceName(source().id)}</span>
                      </label>
                    )}
                  </For>
                </fieldset>
              </fieldset>
              <Show when={action.error()}>
                <p class="m-0 text-danger" role="alert">
                  {action.error()}
                </p>
              </Show>
              <footer class="flex items-center justify-end gap-3 border-t border-line-subtle pt-3">
                <button
                  type="button"
                  class="workspace-action"
                  disabled={action.busy()}
                  onClick={() => setDraft(null)}
                >
                  {t("common.cancel")}
                </button>
                <button type="submit" class="primary-button" disabled={!canSave()}>
                  {t(
                    activeDraft().input.expectedVersion
                      ? "settingsOps.monitoringSaveAndEnableBtn"
                      : "settingsOps.monitoringCreateInputBtn",
                  )}
                </button>
              </footer>
            </form>
          )}
        </Show>
      </SettingsDialog>
    </section>
  );
}
