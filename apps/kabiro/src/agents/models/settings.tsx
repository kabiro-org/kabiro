import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import {
  codingReasoningInput,
  type InheritedModelSettingsView,
  type ModelConnectionView,
  type ModelProvider,
  type ModelRole,
  type ModelSettingsView,
  modelProvider,
  modelRoles,
  type PersonalModelSettings,
  type PlanningReasoning,
  type ProjectModelSettings as ProjectModelInput,
  planningReasoningInput,
} from "#domain/models";
import { formatNumber, type TranslationKey, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SETTINGS_BODY_CLASS,
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsErrorBanner,
  SettingsField,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { Switch } from "../../app/ui/switch";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";

type ModelScope = "system" | "project" | "personal";
type Catalogue = Awaited<ReturnType<typeof rpc.getModelSettings>>["data"];
type RoleDraft = {
  connectionID: string;
  model: string;
  custom: boolean;
  reasoning: PlanningReasoning;
  dirty: boolean;
};

const REASONING_KEYS: Record<PlanningReasoning, TranslationKey> = {
  low: "common.low",
  medium: "common.medium",
  high: "common.high",
  xhigh: "settingsCore.modelsReasoningXhigh",
  max: "settingsCore.modelsReasoningMax",
};
const AUTHORITY_KEYS: Record<ModelScope, TranslationKey> = {
  system: "settingsCore.authorityKabiroAdmin",
  project: "settingsCore.modelsAuthorityProjectLabel",
  personal: "settingsCore.modelsAuthorityPersonalLabel",
};

const roleLabel = (r: ModelRole) =>
  t(
    r === "planning"
      ? "common.planning"
      : r === "subagent"
        ? "settingsCore.modelsRoleSubagent"
        : "common.build",
  );
const reasoningSchema = (r: ModelRole) =>
  r !== "build" ? planningReasoningInput : codingReasoningInput;
const connectionLabel = (c: {
  provider: ModelProvider;
  endpoint: string | null;
  label?: string | null | undefined;
  connectionID: string;
}) => {
  const host = c.endpoint ? new URL(c.endpoint).host : c.provider;
  const hostLabel = host.endsWith(".openai.azure.com")
    ? `Azure · ${host.replace(/\.openai\.azure\.com$/, "")}`
    : host;
  return c.label?.trim()
    ? `${c.label.trim()} · ${hostLabel}`
    : `${hostLabel} · ${c.connectionID.slice(0, 6)}`;
};

const SelectField = (p: {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  searchable?: boolean | undefined;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
}) => (
  <SettingsField for={p.id} label={p.label}>
    <ChoiceSelect
      id={p.id}
      class="w-full"
      value={p.value}
      disabled={p.disabled}
      searchable={p.searchable}
      options={p.options}
      onChange={p.onChange}
    />
  </SettingsField>
);

function ProjectModelSettings(props: { projectID: string; management: boolean }) {
  const query = createAsyncRead<InheritedModelSettingsView, string>({
    scope: () => props.projectID,
    dedupeKey: (id) => `project-models:${id}`,
    fetch: (id, signal) => rpc.getProjectModels(id, signal),
    fallbackError: t("settingsCore.modelsLoadFailed"),
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsSaveFailed") });
  const [edits, setEdits] = createSignal<{
    planningModelId?: string | null;
    buildModelId?: string | null;
    subagentModelId?: string | null;
    allowedConnectionIds?: string[] | null;
  }>({});
  createChangeEffect(
    () => `${props.projectID}:${props.management}`,
    () => {
      setEdits({});
      action.reset();
    },
    { defer: true },
  );
  const saved = () => {
    const v = query.data();
    return v ? (props.management ? v.project : v.personal) : undefined;
  };
  const canEdit = () => !props.management || query.data()?.canManageProject === true;
  const fieldOf = (r: ModelRole) =>
    r === "planning" ? "planningModelId" : r === "subagent" ? "subagentModelId" : "buildModelId";
  const currentVal = (r: ModelRole) => {
    const f = fieldOf(r);
    return f in edits() ? (edits()[f] ?? null) : (saved()?.[f] ?? null);
  };
  const currentAllowedIds = (): string[] | null => {
    const v = query.data();
    const base = v?.project.allowedConnectionIds ?? null;
    return "allowedConnectionIds" in edits() ? (edits().allowedConnectionIds ?? null) : base;
  };
  const availableModels = createMemo(() => {
    const v = query.data();
    if (!v) return [];
    const allowed = props.management
      ? currentAllowedIds()
      : (v.project.allowedConnectionIds ?? null);
    if (allowed === null) return v.system.models;
    return [
      ...new Set(
        v.connections.filter((c) => allowed.includes(c.connectionID)).flatMap((c) => c.models),
      ),
    ];
  });
  const roleModelOptions = createMemo(() => [
    { value: "", label: t("settingsCore.modelsUseInheritedDefault") },
    ...availableModels().map((id) => ({ value: id, label: id })),
  ]);
  const allowedDirty = () => {
    if (!props.management) return false;
    const v = query.data();
    if (!v) return false;
    const base = v.project.allowedConnectionIds ?? null;
    const cur = currentAllowedIds();
    return JSON.stringify(base) !== JSON.stringify(cur);
  };
  const dirty = () =>
    Boolean(
      saved() &&
        (modelRoles.some((role) => currentVal(role) !== (saved()?.[fieldOf(role)] ?? null)) ||
          allowedDirty()),
    );
  const setModel = (r: ModelRole, id: string | null) => {
    setEdits((prev) => ({ ...prev, [fieldOf(r)]: id }));
    action.reset();
  };
  const toggleConnection = (connectionID: string) => {
    const v = query.data();
    if (!v || !props.management) return;
    const allIds = v.connections.map((c) => c.connectionID);
    const prev = currentAllowedIds() ?? allIds;
    const next = prev.includes(connectionID)
      ? prev.filter((id) => id !== connectionID)
      : [...prev, connectionID];
    const normalized = allIds.every((id) => next.includes(id)) ? null : next;
    setEdits((e) => ({ ...e, allowedConnectionIds: normalized }));
    action.reset();
  };

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <Show
        when={query.data()}
        fallback={
          query.loading() || !(action.error() || query.error()) ? (
            <SettingsCardSkeleton rows={2} hasFooter label={t("settingsCore.modelsLoading")} />
          ) : (
            <p class="model-settings-error" role="status">
              {t("settingsCore.modelsLoadUnavailable")}
            </p>
          )
        }
      >
        {(cur) => (
          <form
            class="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const base = saved();
              if (!canEdit() || !base) return;
              const id = props.projectID;
              const mgmt = props.management;
              const isSameTarget = () => id === props.projectID && mgmt === props.management;
              const payload = {
                version: base.version,
                planningModelId: currentVal("planning"),
                buildModelId: currentVal("build"),
                subagentModelId: currentVal("subagent"),
                ...(mgmt ? { allowedConnectionIds: currentAllowedIds() } : {}),
              };
              void action
                .run(
                  () =>
                    mgmt
                      ? rpc.saveProjectModels({ id, input: payload as ProjectModelInput })
                      : rpc.savePersonalModels({ id, input: payload as PersonalModelSettings }),
                  { notice: "saved", isCurrent: isSameTarget },
                )
                .then((res) => {
                  if (res.ok && !action.disposed() && isSameTarget()) {
                    query.mutate(res.value);
                    setEdits({});
                  }
                });
            }}
          >
            <SettingsCard
              title={t(
                props.management
                  ? "settingsCore.modelsProjectDefaultsTitle"
                  : "settingsCore.modelsPersonalOverridesTitle",
              )}
              description={t(
                props.management
                  ? "settingsCore.modelsProjectDefaultsDescription"
                  : "settingsCore.modelsPersonalOverridesDescription",
              )}
              footerHint={
                <span role="status">
                  {t(
                    action.notice()
                      ? "settingsCore.modelsSettingsSaved"
                      : "settingsCore.modelsAppliesNewWork",
                  )}
                </span>
              }
              footer={
                <Show when={canEdit()}>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    disabled={action.busy() || !dirty()}
                  >
                    {t(action.busy() ? "common.saving" : "settingsCore.modelsSaveButton")}
                  </Button>
                </Show>
              }
            >
              <div class="settings-rows">
                <For each={modelRoles} keyed={(r) => r}>
                  {(role) => (
                    <section
                      class="settings-row model-role-row"
                      aria-label={t("settingsCore.modelsRoleConfigAria", {
                        role: roleLabel(role()),
                      })}
                    >
                      <div class="settings-row-copy">
                        <label for={`${role()}-project-model`}>
                          <strong>{roleLabel(role())}</strong>
                        </label>
                        <Show when={role() === "subagent"}>
                          <span class="text-xs text-ink-muted">
                            {t("settingsCore.modelsRoleSubagentDescription")}
                          </span>
                        </Show>
                        <span class="text-xs text-ink-muted">
                          {
                            (props.management ? cur().projectEffective : cur().effective)[role()]
                              ?.modelId
                          }
                        </span>
                      </div>
                      <div class="settings-row-control flex items-center gap-2">
                        <ChoiceSelect
                          id={`${role()}-project-model`}
                          value={currentVal(role()) ?? ""}
                          disabled={action.busy() || !canEdit()}
                          searchable
                          options={roleModelOptions()}
                          onChange={(v) => setModel(role(), v || null)}
                        />
                        <Show when={canEdit()}>
                          <Button
                            variant="quiet"
                            size="md"
                            disabled={action.busy() || currentVal(role()) == null}
                            onClick={() => setModel(role(), null)}
                          >
                            {t("common.reset")}
                          </Button>
                        </Show>
                      </div>
                    </section>
                  )}
                </For>
              </div>
              <Show when={props.management && cur().connections.length > 0}>
                <div class="mt-4 grid gap-2.5 border-t border-line-subtle pt-4">
                  <div class="grid gap-0.5">
                    <h4 class="m-0 text-sm font-semibold text-ink">
                      {t("settingsCore.modelsAllowedConnectionsTitle")}
                    </h4>
                    <p class="m-0 text-xs text-ink-muted">
                      {t("settingsCore.modelsAllowedConnectionsDesc")}
                    </p>
                  </div>
                  <div class="divide-y divide-line-subtle rounded-sm border border-line-subtle bg-subpane/40">
                    <For each={cur().connections} keyed={(c) => c.connectionID}>
                      {(conn) => {
                        const checked = () => {
                          const ids = currentAllowedIds();
                          return ids === null || ids.includes(conn().connectionID);
                        };
                        const host = () => {
                          const ep = conn().endpoint;
                          if (!ep) return conn().provider;
                          try {
                            return new URL(ep).host;
                          } catch {
                            return ep;
                          }
                        };
                        const primaryTitle = () => conn().label?.trim() || host();
                        return (
                          <div class="flex items-center justify-between gap-4 px-3.5 py-2.5">
                            <label
                              for={`allow-conn-${conn().connectionID}`}
                              class="grid min-w-0 flex-1 cursor-pointer gap-0.5 select-none"
                            >
                              <span class="truncate text-sm font-medium text-ink">
                                {primaryTitle()}
                              </span>
                              <span class="truncate font-mono text-xs text-ink-muted">
                                {host()} · {conn().provider} · {formatNumber(conn().models.length)}{" "}
                                {t("settingsCore.navModels")}
                              </span>
                            </label>
                            <Switch
                              id={`allow-conn-${conn().connectionID}`}
                              checked={checked()}
                              disabled={action.busy() || !canEdit()}
                              onCheckedChange={() => toggleConnection(conn().connectionID)}
                            />
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </div>
              </Show>
            </SettingsCard>
          </form>
        )}
      </Show>
      <SettingsErrorBanner
        error={action.error() || query.error()}
        retryLabel={t("settingsCore.reloadSettings")}
        disabled={action.busy()}
        onRetry={() => {
          action.clearError();
          void query.reload().then(() => setEdits({}));
        }}
      />
    </div>
  );
}

function ModelRoleRow(props: {
  role: ModelRole;
  data: Catalogue;
  settings: ModelSettingsView;
  disabled: boolean;
  saving: boolean;
  resetTick: number;
  onSave: (sel: {
    connectionID: string;
    modelId: string;
    reasoningEffort?: PlanningReasoning;
  }) => Promise<boolean>;
}) {
  const base = createMemo<RoleDraft>(() => {
    const active = props.data.roles.find((e) => e.role === props.role)?.active;
    const avail = props.data.connections.filter((e) => e.configured);
    return {
      connectionID:
        active?.connectionID ?? (avail.length === 1 ? avail[0]?.connectionID : undefined) ?? "",
      model: active?.modelId ?? "",
      custom: false,
      reasoning:
        props.role === "planning"
          ? (props.settings.reasoning.planning ?? "medium")
          : props.role === "subagent"
            ? (props.settings.reasoning.subagent ?? "medium")
            : props.settings.reasoning.build,
      dirty: false,
    };
  });
  const [edits, setEdits] = createSignal<Partial<RoleDraft>>({});
  const [savedNotice, setSavedNotice] = createSignal(false);
  createChangeEffect(
    () => props.resetTick,
    () => {
      setEdits({});
      setSavedNotice(false);
    },
    { defer: true },
  );
  const draft = () => ({ ...base(), ...edits() });

  const label = () =>
    t(
      props.role === "build"
        ? "common.coding"
        : props.role === "subagent"
          ? "settingsCore.modelsRoleSubagent"
          : "settingsCore.modelsRolePlanningKnowledge",
    );
  const active = () => props.data.roles.find((e) => e.role === props.role);
  const conn = () => props.data.connections.find((e) => e.connectionID === draft().connectionID);
  const openai = () => conn()?.provider === "openai";
  const configured = () => Boolean(active()?.active);
  const primary = () => draft().dirty || !configured();
  const patch = (p: Partial<RoleDraft>) => {
    setSavedNotice(false);
    setEdits((cur) => ({ ...cur, ...p, dirty: true }));
  };
  const modelOptions = () => {
    const act = active()?.active;
    const prov = conn()?.provider;
    const actProv = props.data.connections.find(
      (e) => e.connectionID === act?.connectionID,
    )?.provider;
    return [
      ...new Set([
        ...(draft().model ? [draft().model] : []),
        ...(act?.modelId && actProv === prov ? [act.modelId] : []),
        ...(conn()?.discoveredModels ?? []),
        ...(props.data.providers.find((e) => e.provider === prov)?.models ?? []),
      ]),
    ];
  };

  return (
    <section
      class="model-default-row grid min-w-0 grid-cols-[minmax(10rem,0.42fr)_minmax(0,1fr)] items-start gap-x-5 gap-y-3 px-4 py-3 @max-[680px]/workspace:grid-cols-1"
      aria-label={label()}
    >
      <header class="grid gap-1">
        <h3 class="m-0 text-sm font-semibold text-ink">{label()}</h3>
        <Show when={props.role === "subagent"}>
          <p class="m-0 text-xs text-ink-muted">
            {t("settingsCore.modelsRoleSubagentDescription")}
          </p>
        </Show>
        <small class={["text-xs", configured() ? "font-medium text-success" : "text-ink-muted"]}>
          {t(configured() ? "common.active" : "common.notConfigured")}
        </small>
      </header>
      <form
        class="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const d = draft();
          const modelId = d.model.trim();
          void props
            .onSave({
              connectionID: d.connectionID,
              modelId,
              ...(openai() ? { reasoningEffort: d.reasoning } : {}),
            })
            .then((ok) => {
              if (!ok) return;
              setEdits({});
              setSavedNotice(true);
            });
        }}
      >
        <div
          class={[
            "grid min-w-0 gap-3 @max-[560px]/workspace:grid-cols-1",
            openai() ? "grid-cols-[1fr_1fr_0.6fr]" : "grid-cols-2",
          ]}
        >
          <SelectField
            id={`${props.role}-connection`}
            label={t("settingsCore.modelsConnectionLabel")}
            value={draft().connectionID}
            disabled={props.disabled}
            options={[
              { value: "", label: t("settingsCore.modelsChooseConnection") },
              ...props.data.connections
                .filter((e) => e.configured)
                .map((e) => ({ value: e.connectionID, label: connectionLabel(e) })),
            ]}
            onChange={(connectionID) => patch({ connectionID, model: "", custom: false })}
          />
          <SelectField
            id={`${props.role}-model`}
            label={t("common.model")}
            value={draft().custom ? "__custom" : draft().model}
            disabled={props.disabled || !conn()}
            searchable
            options={[
              { value: "", label: t("settingsCore.modelsChooseModel") },
              ...modelOptions().map((id) => ({ value: id, label: id })),
              { value: "__custom", label: t("settingsCore.modelsOtherModelOption") },
            ]}
            onChange={(v) => patch({ custom: v === "__custom", model: v === "__custom" ? "" : v })}
          />
          <Show when={openai()}>
            <SelectField
              id={`${props.role}-reasoning`}
              label={t("settingsCore.modelsReasoningLabel")}
              value={draft().reasoning}
              disabled={props.disabled}
              options={reasoningSchema(props.role).options.map((v) => ({
                value: v,
                label: t(REASONING_KEYS[v]),
              }))}
              onChange={(v) => patch({ reasoning: reasoningSchema(props.role).parse(v) })}
            />
          </Show>
        </div>
        <Show when={draft().custom}>
          <SettingsField
            for={`${props.role}-custom-model`}
            label={t("settingsCore.modelsCustomModelLabel")}
          >
            <Input
              id={`${props.role}-custom-model`}
              class="w-full"
              value={draft().model}
              disabled={props.disabled}
              required
              placeholder={t("settingsCore.modelsCustomModelPlaceholder")}
              onValueChange={(model) => patch({ model })}
            />
          </SettingsField>
        </Show>
        <footer class="flex items-center justify-end gap-2">
          <Button
            type="submit"
            variant={primary() ? "primary" : "quiet"}
            size={primary() ? "md" : "sm"}
            disabled={props.disabled || !conn() || !draft().model.trim()}
          >
            {t(props.saving ? "common.saving" : "settingsCore.modelsSaveButton")}
          </Button>
        </footer>
        <Show when={savedNotice()}>
          <p role="status" class="m-0 text-xs text-ink-muted">
            {t("settingsCore.modelsSettingsSaved")}
          </p>
        </Show>
      </form>
    </section>
  );
}

function SystemModelSettings(props: {
  active?: boolean;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const sysQ = createAsyncRead<{ data: Catalogue; settings: ModelSettingsView }, "system">({
    scope: () => "system",
    dedupeKey: () => "model-settings:system",
    fetch: (_s, signal) => rpc.getModelSettings(undefined, signal),
    fallbackError: t("settingsCore.modelsLoadFailed"),
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.modelsSaveFailed") });
  const [resetTick, setResetTick] = createSignal(0);
  const [draft, setDraft] = createSignal<{
    target?: ModelConnectionView | undefined;
    provider: ModelProvider;
    label: string;
    apiKey: string;
    endpoint: string;
  } | null>(null);
  const [savingRole, setSavingRole] = createSignal<ModelRole | null>(null);
  const error = () => action.error() || sysQ.error();
  const disabled = () => action.busy() || savingRole() !== null;
  onCleanup(() => setDraft(null));

  const beginEdit = (target?: ModelConnectionView) => {
    setDraft({
      target,
      provider: target?.provider ?? "openai",
      label: target?.label ?? "",
      apiKey: "",
      endpoint: target?.endpoint ?? "",
    });
    action.reset();
  };

  async function selectRole(
    role: ModelRole,
    sel: { connectionID: string; modelId: string; reasoningEffort?: PlanningReasoning },
  ) {
    const cur = sysQ.data();
    if (disabled() || !cur) return false;
    action.clearError();
    const selected = cur.data.connections.find(
      (e) => e.connectionID === sel.connectionID && e.configured,
    );
    if (!selected) {
      action.setError(t("settingsCore.modelsChooseSavedConnectionError"));
      return false;
    }
    setSavingRole(role);
    try {
      await rpc.selectModelRole({
        connectionID: selected.connectionID,
        role,
        modelId: sel.modelId,
        ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
      });
      if (!action.disposed()) {
        await sysQ.reload();
        await props.onModelsChanged?.();
        return true;
      }
    } catch (cause) {
      action.setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.modelsSaveFailed"),
      );
    } finally {
      if (!action.disposed()) setSavingRole(null);
    }
    return false;
  }

  return (
    <div class={SETTINGS_BODY_CLASS}>
      <section
        class="model-provider-setup grid max-w-[var(--settings-canvas-max,52rem)] gap-4"
        aria-label={t("settingsCore.modelsKabiroAria")}
      >
        <Show
          when={sysQ.data()}
          fallback={
            <Show when={!error()}>
              <SettingsCardSkeleton rows={3} hasFooter label={t("settingsCore.modelsLoading")} />
            </Show>
          }
        >
          {(cur) => (
            <>
              <div class="model-defaults grid divide-y divide-line-subtle border-y border-line-subtle bg-transparent">
                <For each={modelRoles} keyed={(r) => r}>
                  {(role) => (
                    <ModelRoleRow
                      role={role()}
                      data={cur().data}
                      settings={cur().settings}
                      disabled={disabled()}
                      saving={savingRole() === role()}
                      resetTick={resetTick()}
                      onSave={(sel) => selectRole(role(), sel)}
                    />
                  )}
                </For>
              </div>
              <SettingsCard
                title={t("settingsCore.modelsApiConnectionsTitle")}
                description={t("settingsCore.modelsApiConnectionsDescription")}
                class="model-credentials pt-0"
                footerHint={
                  <Show when={!draft() && action.notice()}>
                    <span role="status">{t("settingsCore.modelsConnectionSavedNotice")}</span>
                  </Show>
                }
                footer={
                  <Show when={!draft()}>
                    <Button
                      variant="quiet"
                      size="md"
                      disabled={disabled()}
                      onClick={() => beginEdit()}
                    >
                      {t("settingsCore.modelsAddConnection")}
                    </Button>
                  </Show>
                }
              >
                <div class="settings-rows">
                  <For
                    each={cur().data.connections.filter((e) => e.configured)}
                    keyed={(e) => e.connectionID}
                    fallback={
                      <Show when={!draft()}>
                        <p class="m-0 px-4 py-3 text-xs text-ink-muted">
                          {t("settingsCore.modelsNoConnections")}
                        </p>
                      </Show>
                    }
                  >
                    {(entry) => (
                      <div class="settings-row">
                        <div class="settings-row-copy">
                          <strong>{connectionLabel(entry())}</strong>
                          <Show when={entry().discoveredModels?.length}>
                            {(c) => (
                              <span class="text-xs tabular-nums text-ink-muted">
                                {t("settingsCore.navModels")}: {formatNumber(c())}
                              </span>
                            )}
                          </Show>
                        </div>
                        <div class="settings-row-control">
                          <Button
                            variant="quiet"
                            size="md"
                            disabled={disabled()}
                            onClick={() => beginEdit(entry())}
                          >
                            {t("settingsCore.modelsUpdateKey")}
                          </Button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
                <Show when={props.active !== false ? draft() : null}>
                  {(form) => (
                    <form
                      class="grid gap-3 rounded-sm border border-line-subtle bg-subpane p-4"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const d = draft();
                        if (disabled() || !d) return;
                        void action
                          .run(
                            async () => {
                              await rpc.saveModelConnection({
                                connectionID: d.target?.connectionID ?? crypto.randomUUID(),
                                version: d.target?.version ?? 0,
                                provider: d.provider,
                                label: d.label.trim() || null,
                                endpoint: d.endpoint.trim() || null,
                                apiKey: d.apiKey,
                              });
                              if (!action.disposed()) await sysQ.reload();
                            },
                            {
                              notice: "saved",
                              onError: (c) =>
                                action.setError(
                                  c instanceof Error
                                    ? plainErrorMessage(c.message)
                                    : t("settingsCore.modelsSaveConnectionFailed"),
                                ),
                            },
                          )
                          .then((res) => res.ok && !action.disposed() && setDraft(null));
                      }}
                    >
                      <div class="grid grid-cols-[minmax(9rem,0.45fr)_1fr] gap-3 max-[640px]:grid-cols-1">
                        <SelectField
                          id="connection-provider"
                          label={t("settingsCore.modelsProviderLabel")}
                          value={form().provider}
                          disabled={disabled() || Boolean(form().target)}
                          options={cur().data.providers.map((p) => ({
                            value: p.provider,
                            label: p.label,
                          }))}
                          onChange={(v) =>
                            setDraft((c) => (c ? { ...c, provider: modelProvider.parse(v) } : null))
                          }
                        />
                        <SettingsField
                          for="connection-key"
                          label={t("settingsCore.modelsApiKeyLabel")}
                        >
                          <Input
                            id="connection-key"
                            class="w-full"
                            type="password"
                            autocomplete="new-password"
                            spellcheck={false}
                            value={form().apiKey}
                            disabled={disabled()}
                            onValueChange={(apiKey) =>
                              setDraft((c) => (c ? { ...c, apiKey } : null))
                            }
                          />
                        </SettingsField>
                      </div>
                      <SettingsField
                        for="connection-label"
                        label={t("settingsCore.modelsConnectionNameLabel")}
                      >
                        <Input
                          id="connection-label"
                          class="w-full"
                          maxlength={80}
                          placeholder={t("settingsCore.modelsConnectionNamePlaceholder")}
                          value={form().label}
                          disabled={disabled()}
                          onValueChange={(label) => setDraft((c) => (c ? { ...c, label } : null))}
                        />
                      </SettingsField>
                      <SettingsField
                        for="connection-endpoint"
                        label={t("settingsCore.modelsEndpointLabel")}
                      >
                        <Input
                          id="connection-endpoint"
                          class="w-full"
                          type="url"
                          value={form().endpoint}
                          disabled={disabled()}
                          onValueChange={(endpoint) =>
                            setDraft((c) => (c ? { ...c, endpoint } : null))
                          }
                        />
                      </SettingsField>
                      <Show when={error()}>
                        {(msg) => (
                          <p role="alert" class="m-0 text-sm text-danger">
                            {msg()}
                          </p>
                        )}
                      </Show>
                      <footer class="flex justify-end gap-2 border-t border-line-subtle pt-2">
                        <Button
                          variant="quiet"
                          size="md"
                          disabled={action.busy()}
                          onClick={() => {
                            action.clearError();
                            setDraft(null);
                          }}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button
                          type="submit"
                          variant="primary"
                          size="md"
                          disabled={disabled() || !form().apiKey.trim()}
                        >
                          {t(action.busy() ? "common.saving" : "common.saveConnection")}
                        </Button>
                      </footer>
                    </form>
                  )}
                </Show>
              </SettingsCard>
            </>
          )}
        </Show>
        <SettingsErrorBanner
          error={error() && !draft() ? error() : ""}
          retryLabel={t("settingsCore.reloadSettings")}
          disabled={disabled()}
          onRetry={() => {
            action.clearError();
            void sysQ.reload().then(() => {
              if (!action.disposed()) setResetTick((n) => n + 1);
            });
          }}
        />
      </section>
    </div>
  );
}

export function ModelSettings(props: {
  active?: boolean;
  systemManager: boolean;
  projectManager: boolean;
  developer?: boolean;
  project: { id: string; name: string } | undefined;
  scope?: ModelScope | undefined;
  onScopeChange: (scope: ModelScope) => void;
  onModelsChanged?: (() => Promise<void>) | undefined;
}) {
  const scopes = createMemo<SettingsScopeOption<ModelScope>[]>(() => [
    ...(props.systemManager
      ? [
          {
            id: "system" as const,
            label: t("settingsCore.modelsScopeKabiroDefaults"),
            hint: t("settingsCore.modelsScopeKabiroDefaultsHint"),
          },
        ]
      : []),
    ...(props.project && props.projectManager
      ? [
          {
            id: "project" as const,
            label: t("common.projectNamed", { name: props.project.name }),
            hint: t("common.projectScopeHint"),
          },
        ]
      : []),
    ...(props.project && props.developer !== false
      ? [
          {
            id: "personal" as const,
            label: t("settingsCore.modelsScopePersonal"),
            hint: t("settingsCore.modelsScopePersonalHint", { name: props.project.name }),
          },
        ]
      : []),
  ]);
  const selectedScope = createMemo<ModelScope>(() =>
    props.scope && scopes().some((i) => i.id === props.scope)
      ? props.scope
      : (scopes()[0]?.id ?? "personal"),
  );

  return (
    <section class="settings-configuration" aria-label={t("settingsCore.modelsAgentSettingsAria")}>
      <div class="mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1))))] px-[var(--settings-canvas-inline,calc(var(--space-6)+var(--space-1)))] pt-1">
        <div class="settings-scope-bar mb-0!">
          <Show when={scopes().length > 1}>
            <SettingsScopeTabs
              label={t("settingsCore.modelsScopeLabel")}
              options={scopes()}
              value={selectedScope()}
              onChange={props.onScopeChange}
            />
          </Show>
          <div class="settings-scope-bar-controls">
            <SettingsAuthorityBadge
              label={t(AUTHORITY_KEYS[selectedScope()])}
              tone={selectedScope()}
            />
          </div>
        </div>
      </div>
      <Show
        when={selectedScope() === "system" && props.systemManager}
        fallback={
          <Show when={props.project}>
            {(p) => (
              <ProjectModelSettings projectID={p().id} management={selectedScope() === "project"} />
            )}
          </Show>
        }
      >
        <SystemModelSettings
          active={props.active ?? true}
          onModelsChanged={props.onModelsChanged}
        />
      </Show>
    </section>
  );
}
