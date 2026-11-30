import { createEffect, createSignal, For, Show, untrack } from "solid-js";
import type { ModelProbeResult } from "#conversation-domain/model-connection";
import {
  type CodingReasoning,
  codingReasoningInput,
  type ModelSettingsView,
} from "#conversation-domain/model-settings";
import { t } from "../i18n/client";
import {
  availableModelsForRole,
  type Catalogue,
  connectionLabel,
  initialRoleDraft,
  type ModelRole,
  type RoleDraftState,
  type RoleSelection,
} from "./connection-state";

function endpointOrigin(endpoint: string | null | undefined) {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

function localizedProbeExplanation(
  status: ModelProbeResult["status"],
  endpoint?: string | null,
): string {
  const custom = endpointOrigin(endpoint);
  switch (status) {
    case "ready":
      return t("settingsCore.modelsProbeReady");
    case "invalid-credentials":
      return t("settingsCore.modelsProbeInvalidCredentials");
    case "model-denied":
      return t("settingsCore.modelsProbeModelDenied");
    case "rate-limited":
      return t("settingsCore.modelsProbeRateLimited");
    case "unsupported":
      return t("settingsCore.modelsProbeUnsupported");
    case "unavailable":
      return custom
        ? t("settingsCore.modelsProbeUnavailableCustom", { origin: custom })
        : t("settingsCore.modelsProbeUnavailableDefault");
    case "timeout":
      return t("settingsCore.modelsProbeTimeout");
    case "stopped":
      return t("settingsCore.modelsProbeStopped");
    case "superseded":
      return t("settingsCore.modelsProbeSuperseded");
  }
}

function localizedReasoningLabel(value: CodingReasoning): string {
  switch (value) {
    case "medium":
      return t("settingsCore.modelsReasoningMedium");
    case "high":
      return t("settingsCore.modelsReasoningHigh");
    case "xhigh":
      return t("settingsCore.modelsReasoningXhigh");
    case "max":
      return t("settingsCore.modelsReasoningMax");
  }
}

export function ModelRoleSettingsCard(props: {
  role: ModelRole;
  data: Catalogue;
  settings: ModelSettingsView;
  disabled: boolean;
  checking: boolean;
  resetDrafts: number;
  onSave: (selection: RoleSelection) => Promise<ModelProbeResult | undefined>;
  onStop: () => void;
}) {
  const [draft, setDraft] = createSignal<RoleDraftState>(
    untrack(() => initialRoleDraft(props.data, props.settings, props.role)),
  );
  let lastReset = untrack(() => props.resetDrafts);

  const label = () =>
    props.role === "build"
      ? t("settingsCore.modelsRoleCoding")
      : t("settingsCore.modelsRolePlanningKnowledge");
  const active = () => props.data.roles.find((entry) => entry.role === props.role);
  const deployment = () =>
    props.data.deployment.find((entry) => entry.role === props.role && entry.configured);
  const connection = () =>
    props.data.connections.find((entry) => entry.connectionID === draft().connectionID) ??
    props.data.deployment.find(
      (entry) => entry.connectionID === draft().connectionID && entry.configured,
    );
  const models = () =>
    availableModelsForRole({
      data: props.data,
      role: props.role,
      model: draft().model,
      provider: connection()?.provider,
    });

  createEffect(
    () => ({
      data: props.data,
      settings: props.settings,
      reset: props.resetDrafts,
      role: props.role,
    }),
    ({ data, settings, reset, role }) => {
      if (untrack(draft).dirty && lastReset === reset) return;
      lastReset = reset;
      setDraft(initialRoleDraft(data, settings, role));
    },
  );

  function updateDraft(patch: Partial<RoleDraftState>) {
    setDraft((current) => ({ ...current, ...patch, dirty: true, result: undefined }));
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const current = draft();
    const checked = await props.onSave({
      connectionID: current.connectionID,
      modelId: current.model.trim(),
      ...(props.role === "build" && connection()?.provider === "openai"
        ? { reasoningEffort: current.reasoning }
        : {}),
    });
    if (!checked) return;
    setDraft((state) => ({
      ...state,
      result: checked,
      ...(checked.status === "ready"
        ? { dirty: false, custom: false, model: checked.modelId }
        : {}),
    }));
  }

  const accessStatus = () => {
    if (props.checking) return t("settingsCore.modelsStatusChecking");
    const check = active()?.check;
    if (check?.state === "probing") return t("settingsCore.modelsStatusProbing");
    if (check?.state === "uncertain") return t("settingsCore.modelsStatusUncertain");
    if (check?.result && check.result.status !== "ready")
      return t("settingsCore.modelsStatusFailed", {
        explanation: localizedProbeExplanation(check.result.status, connection()?.endpoint),
      });
    if (check?.result?.status === "ready") return t("settingsCore.modelsStatusChecked");
    return active()?.active || deployment()
      ? t("settingsCore.modelsStatusNotChecked")
      : t("settingsCore.modelsStatusNotConfigured");
  };

  return (
    <section
      class="model-default-row grid min-w-0 grid-cols-[minmax(10rem,0.42fr)_minmax(0,1fr)] items-start gap-x-5 gap-y-3 px-4 py-3 max-[720px]:grid-cols-[minmax(0,1fr)] max-[720px]:gap-3"
      aria-label={label()}
    >
      <header class="grid gap-1 pt-0.5">
        <h3 class="m-0 text-sm font-semibold text-ink">{label()}</h3>
        <p class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
          {props.role === "build"
            ? t("settingsCore.modelsRoleCodingDescription")
            : t("settingsCore.modelsRolePlanningDescription")}
        </p>
        <small class="text-xs text-ink-muted">{accessStatus()}</small>
      </header>
      <form class="grid grid-cols-[minmax(0,1fr)] gap-3" onSubmit={(event) => void save(event)}>
        <div
          class={`model-choice-row grid min-w-0 gap-3 ${
            props.role === "build" && connection()?.provider === "openai"
              ? "with-reasoning grid-cols-[repeat(2,minmax(0,1fr))_minmax(6.5rem,0.6fr)]"
              : "grid-cols-[repeat(2,minmax(0,1fr))]"
          } max-[720px]:grid-cols-[minmax(0,1fr)]`}
        >
          <div class="model-role grid gap-1.5 border-t-0 py-0">
            <label
              for={`${props.role}-connection`}
              class="grid gap-1 text-xs font-medium text-ink-muted"
            >
              {t("settingsCore.modelsConnectionLabel")}
            </label>
            <select
              id={`${props.role}-connection`}
              class="w-full"
              value={draft().connectionID}
              disabled={props.disabled}
              onChange={(event) =>
                updateDraft({
                  connectionID: event.currentTarget.value,
                  model: "",
                  custom: false,
                })
              }
            >
              <option value="" selected={!draft().connectionID}>
                {t("settingsCore.modelsChooseConnection")}
              </option>
              <For each={props.data.connections.filter((entry) => entry.configured)}>
                {(entry) => (
                  <option
                    value={entry.connectionID}
                    selected={entry.connectionID === draft().connectionID}
                  >
                    {connectionLabel(entry)}
                  </option>
                )}
              </For>
              <For
                each={props.data.deployment.filter(
                  (entry) =>
                    entry.configured &&
                    !props.data.connections.some(
                      (saved) => saved.connectionID === entry.connectionID && saved.configured,
                    ),
                )}
              >
                {(entry) => (
                  <option
                    value={entry.connectionID}
                    selected={entry.connectionID === draft().connectionID}
                  >
                    {t("settingsCore.modelsDeploymentOption", {
                      connection: connectionLabel(entry),
                    })}
                  </option>
                )}
              </For>
            </select>
          </div>
          <div class="model-role grid gap-1.5 border-t-0 py-0">
            <label
              for={`${props.role}-model`}
              class="grid gap-1 text-xs font-medium text-ink-muted"
            >
              {t("settingsCore.modelsModelLabel")}
            </label>
            <select
              id={`${props.role}-model`}
              class="w-full"
              value={draft().custom ? "__custom" : draft().model}
              disabled={props.disabled || !connection()}
              onChange={(event) => {
                const value = event.currentTarget.value;
                updateDraft({
                  custom: value === "__custom",
                  model: value === "__custom" ? "" : value,
                });
              }}
            >
              <option value="">{t("settingsCore.modelsChooseModel")}</option>
              <For each={models()}>
                {(id) => (
                  <option value={id} selected={!draft().custom && draft().model === id}>
                    {id}
                  </option>
                )}
              </For>
              <option value="__custom">{t("settingsCore.modelsOtherModelOption")}</option>
            </select>
          </div>
          <Show when={props.role === "build" && connection()?.provider === "openai"}>
            <div class="model-role grid gap-1.5 border-t-0 py-0">
              <label for="coding-reasoning" class="grid gap-1 text-xs font-medium text-ink-muted">
                {t("settingsCore.modelsReasoningLabel")}
              </label>
              <select
                id="coding-reasoning"
                class="w-full"
                value={draft().reasoning}
                disabled={props.disabled}
                onChange={(event) =>
                  updateDraft({
                    reasoning: codingReasoningInput.parse(event.currentTarget.value),
                  })
                }
              >
                <For each={codingReasoningInput.options}>
                  {(value) => <option value={value}>{localizedReasoningLabel(value)}</option>}
                </For>
              </select>
            </div>
          </Show>
        </div>
        <Show when={draft().custom}>
          <div class="model-role grid gap-1.5 border-t-0 py-0">
            <label
              for={`${props.role}-custom-model`}
              class="grid gap-1 text-xs font-medium text-ink-muted"
            >
              {t("settingsCore.modelsCustomModelLabel")}
            </label>
            <input
              id={`${props.role}-custom-model`}
              class="w-full"
              value={draft().model}
              disabled={props.disabled}
              required
              placeholder={t("settingsCore.modelsCustomModelPlaceholder")}
              onInput={(event) => updateDraft({ model: event.currentTarget.value })}
            />
          </div>
        </Show>
        <footer class="model-role-footer flex items-center justify-end gap-3">
          <div class="model-role-actions flex shrink-0 items-center gap-2">
            <Show when={props.checking}>
              <button type="button" class="quiet-button" onClick={props.onStop}>
                {t("settingsCore.modelsStopCheck")}
              </button>
            </Show>
            <button
              type="submit"
              class="primary-button"
              disabled={props.disabled || !connection() || !draft().model.trim()}
            >
              {props.checking
                ? t("settingsCore.modelsChecking")
                : t("settingsCore.modelsSaveAndCheck")}
            </button>
          </div>
        </footer>
        <Show when={draft().result}>
          {(checked) => (
            <p
              role="status"
              class="model-settings-note m-0 text-xs leading-[var(--leading-body)] text-ink-muted"
            >
              {checked().status === "ready"
                ? t("settingsCore.modelsSavedAccessChecked")
                : t("settingsCore.modelsNotSavedProbe", {
                    explanation: localizedProbeExplanation(
                      checked().status,
                      connection()?.endpoint,
                    ),
                  })}
            </p>
          )}
        </Show>
      </form>
    </section>
  );
}
