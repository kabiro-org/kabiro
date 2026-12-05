import { createEffect, createSignal, Show } from "solid-js";
import type { z } from "zod";
import type { deliverySettingsView } from "#domain/change/delivery";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Checkbox } from "../ui/checkbox";
import { configureDelivery, getDeliverySettings } from "../server-functions/delivery";
import { serverCall } from "../server-functions/result";
import { SettingsCard } from "../ui/settings-controls";

type DeliveryView = z.infer<typeof deliverySettingsView>;

type DeliveryCommandState =
  | { kind: "idle" }
  | { kind: "confirming"; consent: boolean; error?: string }
  | { kind: "saving"; confirming: boolean; consent: boolean }
  | { kind: "error"; message: string };

function blocked(view: DeliveryView) {
  if (view.enabled) return view.canManage ? undefined : t("workspace.deliveryOnlyManagerDisable");
  if (view.canDelegate) return undefined;
  return view.canManage
    ? t("workspace.deliveryNeedsDeveloper")
    : t("workspace.deliveryOnlyManagerDeveloper");
}

export function DeliverySettings(props: { projectID: string; active: boolean }) {
  const [view, setView] = createSignal<DeliveryView>();
  const [state, setState] = createSignal<DeliveryCommandState>({ kind: "idle" });
  const [savedNotice, setSavedNotice] = createSignal(false);
  let generation = 0;
  let command: { id: string; enabled: boolean; expectedPolicyId: string | null } | undefined;

  const busy = () => state().kind === "saving";
  const confirming = () => {
    const current = state();
    return current.kind === "confirming" || (current.kind === "saving" && current.confirming);
  };
  const consent = () => {
    const current = state();
    return (current.kind === "confirming" || current.kind === "saving") && current.consent;
  };
  const error = () => {
    const current = state();
    return current.kind === "error"
      ? current.message
      : current.kind === "confirming"
        ? (current.error ?? "")
        : "";
  };

  async function load(id = props.projectID) {
    const epoch = generation;
    try {
      const value = await serverCall(getDeliverySettings({ data: [id] }));
      if (epoch !== generation || props.projectID !== id) return;
      setView(value);
      setState((current) =>
        !value.enabled && current.kind === "confirming"
          ? { kind: "confirming", consent: current.consent }
          : { kind: "idle" },
      );
    } catch (cause) {
      if (epoch !== generation) return;
      const message =
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.deliveryLoadError");
      setState((current) =>
        current.kind === "confirming"
          ? { kind: "confirming", consent: current.consent, error: message }
          : { kind: "error", message },
      );
    }
  }

  let loadedProjectID: string | undefined;

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      generation++;
      if (loadedProjectID !== id) {
        loadedProjectID = id;
        setView(undefined);
        setState({ kind: "idle" });
        command = undefined;
      }
      if (active) void load(id);
      return () => {
        generation++;
      };
    },
  );

  async function save(enabled: boolean) {
    const current = view();
    const epoch = generation;
    const id = props.projectID;
    if (!current || busy()) return;
    setSavedNotice(false);
    if (!command || command.enabled !== enabled || command.expectedPolicyId !== current.policyId) {
      command = { id: crypto.randomUUID(), enabled, expectedPolicyId: current.policyId };
    }
    const wasConfirming = confirming();
    const hadConsent = consent();
    setState({ kind: "saving", confirming: wasConfirming, consent: hadConsent });
    try {
      const value = await serverCall(
        configureDelivery({
          data: [
            id,
            {
              commandId: command.id,
              enabled,
              expectedPolicyId: current.policyId,
            },
          ],
        }),
      );
      if (epoch !== generation) return;
      setView(value);
      setState({ kind: "idle" });
      setSavedNotice(true);
      command = undefined;
    } catch (cause) {
      if (epoch !== generation) return;
      const message =
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("workspace.deliverySaveUnconfirmed");
      setState(
        wasConfirming
          ? { kind: "confirming", consent: hadConsent, error: message }
          : { kind: "error", message },
      );
    }
  }

  return (
    <section
      aria-label={t("workspace.deliveryTitle")}
      aria-busy={busy() || (!view() && !error()) ? "true" : "false"}
      class="input-delivery-settings mt-5 grid min-w-0"
    >
      <SettingsCard
        title={t("workspace.deliveryTitle")}
        description={t("workspace.deliveryDescription")}
        footerHint={
          <Show
            when={view()}
            fallback={
              <Show when={!error()}>
                <span role="status" class="inline-flex items-center gap-2">
                  <span class="settings-skeleton-bar h-3.5 w-52 max-w-full" aria-hidden="true" />
                  <span class="sr-only">{t("workspace.deliveryLoading")}</span>
                </span>
              </Show>
            }
          >
            {(value) => (
              <span role="status">
                {savedNotice() ? `${t("workspace.deliverySavedPrefix")} ` : ""}
                {value().enabled
                  ? t("workspace.deliveryStatusEnabled")
                  : value().policyId
                    ? t("workspace.deliveryStatusInactive")
                    : t("workspace.deliveryStatusManual")}
              </span>
            )}
          </Show>
        }
        footer={
          <Show
            when={view()}
            fallback={
              <Show when={!error()}>
                <span class="settings-skeleton-bar h-8 w-40 rounded-control" aria-hidden="true" />
              </Show>
            }
          >
            {(value) => (
              <Show when={!confirming()}>
                <Show when={!value().enabled && value().policyId}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy() || !value().canManage}
                    onClick={() => void save(false)}
                  >
                    {t("workspace.deliveryRevokeDelegation")}
                  </button>
                </Show>
                <button
                  type="button"
                  class={value().enabled ? "quiet-button" : "primary-button"}
                  aria-describedby={blocked(value()) ? "delivery-authority-reason" : undefined}
                  disabled={busy() || Boolean(blocked(value()))}
                  onClick={() =>
                    value().enabled
                      ? void save(false)
                      : setState({ kind: "confirming", consent: false })
                  }
                >
                  {busy()
                    ? t("common.saving")
                    : value().enabled
                      ? t("workspace.deliveryDisable")
                      : t("workspace.deliveryEnable")}
                </button>
              </Show>
            )}
          </Show>
        }
      >
        <Show when={error()}>
          <p role="alert" class="input-error m-0 max-w-[70ch] text-danger [overflow-wrap:anywhere]">
            {error()}
          </p>
          <button
            type="button"
            class="quiet-button justify-self-start"
            disabled={busy()}
            onClick={() => void load()}
          >
            {t("workspace.deliveryReload")}
          </button>
        </Show>
        <Show when={view()}>
          {(value) => (
            <>
              <Show when={!confirming() && blocked(value())}>
                {(reason) => (
                  <p
                    class="input-help m-0 max-w-[70ch] text-sm text-ink-muted [overflow-wrap:anywhere]"
                    id="delivery-authority-reason"
                  >
                    {reason()}
                  </p>
                )}
              </Show>
              <Show when={confirming()}>
                <label class="control-check">
                  <Checkbox
                    checked={consent()}
                    disabled={busy()}
                    onCheckedChange={(checked) =>
                      setState((current) =>
                        current.kind === "confirming"
                          ? { ...current, consent: checked === true }
                          : current,
                      )
                    }
                  />
                  {t("workspace.deliveryConsentLabel")}
                </label>
                <div class="control-actions">
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy()}
                    onClick={() => setState({ kind: "idle" })}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    class="primary-button"
                    disabled={busy() || !consent()}
                    onClick={() => void save(true)}
                  >
                    {t("workspace.deliveryConfirm")}
                  </button>
                </div>
              </Show>
            </>
          )}
        </Show>
      </SettingsCard>
    </section>
  );
}
