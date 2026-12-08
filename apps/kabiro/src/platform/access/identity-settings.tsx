import { createEffect, createSignal, For, Show } from "solid-js";
import { z } from "zod";
import { identityConfiguration } from "#domain/identity/configuration";
import { protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import {
  activateIdentityConfiguration,
  getIdentityConfiguration,
  saveIdentityConfiguration,
} from "../server-functions/access";
import { type ServerValue, serverCall } from "../server-functions/result";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsCard } from "../../app/ui/settings-controls";

export function IdentitySettings(props: { beforeCompanySignIn?: (() => void) | undefined }) {
  const [current, setCurrent] =
    createSignal<ServerValue<ReturnType<typeof getIdentityConfiguration>>>();
  const [mode, setMode] = createSignal("local");
  const [issuer, setIssuer] = createSignal("");
  const [days, setDays] = createSignal(7);
  const [showDirectory, setShowDirectory] = createSignal(false);
  const [formEdited, setFormEdited] = createSignal(false);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  let pendingCommandID = crypto.randomUUID();
  let lastInput = "";
  const isDirty = () => {
    const saved = current();
    if (!saved) return false;
    return (
      formEdited() ||
      mode() !== saved.mode ||
      days() !== saved.sessionDays ||
      issuer() !== (saved.issuer ?? "") ||
      showDirectory()
    );
  };
  async function load() {
    const view = await serverCall(getIdentityConfiguration({ data: [] }));
    setCurrent(view);
    setMode(view.mode);
    setIssuer(view.issuer ?? "");
    setDays(view.sessionDays);
    setFormEdited(false);
  }
  async function act(operation: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.identityUpdateFailed"),
      );
    } finally {
      setBusy(false);
    }
  }
  createEffect(
    () => undefined,
    () => {
      void act(load);
    },
  );
  async function save(form: HTMLFormElement) {
    const values = new FormData(form);
    const configuration = identityConfiguration.parse({
      mode: mode(),
      sessionDays: days(),
      ...(mode() === "oidc"
        ? {
            issuer: issuer(),
            clientID: values.get("clientID"),
            clientSecret: values.get("clientSecret"),
            domain: values.get("domain"),
            ...(values.get("directoryToken")
              ? { directoryToken: values.get("directoryToken") }
              : {}),
            directorySubjectClaim: values.get("directorySubjectClaim") || "oid",
          }
        : {}),
    });
    const input = JSON.stringify({ version: current()?.version ?? 0, configuration });
    if (input !== lastInput) {
      pendingCommandID = crypto.randomUUID();
      lastInput = input;
    }
    const result = await serverCall(
      saveIdentityConfiguration({
        data: [
          {
            commandID: pendingCommandID,
            version: current()?.version ?? 0,
            configuration,
          },
        ],
      }),
    );
    setCurrent(result);
    for (const field of form.querySelectorAll<HTMLInputElement>('input[type="password"]'))
      field.value = "";
    lastInput = "";
    setFormEdited(false);
    setNotice(
      mode() === "local"
        ? t("settingsCore.identitySavedLocal")
        : t("settingsCore.identitySavedOidc"),
    );
  }
  async function check(commandID: string) {
    props.beforeCompanySignIn?.();
    const result = await protocolRequest(z.object({ url: z.url() }), "/api/auth/sign-in/sso", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        setupCommandID: commandID,
        providerId: "company",
        callbackURL: location.origin,
      }),
    });
    location.assign(result.url);
  }
  async function activate(commandID: string) {
    const result = await serverCall(activateIdentityConfiguration({ data: [commandID] }));
    setCurrent(result);
    setNotice(t("settingsCore.identityActivated"));
  }
  return (
    <section aria-label={t("settingsCore.identitySectionAria")} class="grid gap-4">
      <Show when={current()}>
        {(value) => (
          <SettingsCard
            title={t("settingsCore.identityMethodLabel")}
            description={t("settingsCore.identityNote")}
          >
            <form
              class="grid gap-3 min-w-0"
              onInput={() => setFormEdited(true)}
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                void act(() => save(form));
              }}
            >
              <div class="control-field">
                <span class="text-sm font-medium">{t("settingsCore.identityMethodLabel")}</span>
                <ChoiceSelect
                  aria-label={t("settingsCore.identityMethodLabel")}
                  value={mode()}
                  disabled={busy()}
                  options={[
                    { value: "local", label: t("settingsCore.identityMethodLocal") },
                    { value: "oidc", label: t("settingsCore.identityMethodOidc") },
                  ]}
                  onChange={setMode}
                />
              </div>
              <Show when={mode() === "oidc"}>
                <label class="control-field">
                  {t("settingsCore.identityIssuerLabel")}
                  <Input
                    name="issuer"
                    type="url"
                    value={issuer()}
                    required
                    disabled={busy()}
                    placeholder="https://login.microsoftonline.com/tenant-id/v2.0"
                    onValueChange={setIssuer}
                  />
                  <small class="text-ink-muted text-xs">
                    {t("settingsCore.identityIssuerHint")}
                  </small>
                </label>
                <label class="control-field">
                  {t("settingsCore.identityClientIdLabel")}
                  <Input
                    name="clientID"
                    defaultValue={value().clientID ?? ""}
                    required
                    disabled={busy()}
                    autocomplete="off"
                  />
                </label>
                <label class="control-field">
                  {t("settingsCore.identityClientSecretLabel")}
                  <Input
                    name="clientSecret"
                    type="password"
                    required={value().mode !== "oidc"}
                    minlength={16}
                    disabled={busy()}
                    placeholder={
                      value().mode === "oidc"
                        ? t("settingsCore.identityClientSecretPlaceholder")
                        : ""
                    }
                    autocomplete="new-password"
                  />
                  <small class="text-ink-muted text-xs">
                    {t("settingsCore.identityClientSecretHint")}
                  </small>
                </label>
                <label class="control-field">
                  {t("settingsCore.identityDomainLabel")}
                  <Input
                    name="domain"
                    defaultValue={value().domain ?? ""}
                    required
                    disabled={busy()}
                    placeholder={t("settingsCore.identityDomainPlaceholder")}
                  />
                </label>
                <p class="model-settings-note">
                  {t("settingsCore.identityCallbackLabel")}{" "}
                  <code class="wrap-anywhere">{location.origin}/api/auth/sso/callback/company</code>
                </p>
                <label class="control-check">
                  <Checkbox
                    checked={showDirectory()}
                    disabled={busy()}
                    onCheckedChange={(checked) => setShowDirectory(checked === true)}
                  />
                  {t("settingsCore.identityScimToggle")}
                </label>
                <Show when={showDirectory()}>
                  <div class="access-directory-fields grid gap-3 p-4 border border-line-subtle rounded-md bg-card shadow-card">
                    <label class="control-field">
                      {t("settingsCore.identityScimTokenLabel")}
                      <Input
                        name="directoryToken"
                        type="password"
                        minlength={32}
                        disabled={busy()}
                        autocomplete="new-password"
                      />
                    </label>
                    <label class="control-field">
                      {t("settingsCore.identityScimClaimLabel")}
                      <Input name="directorySubjectClaim" defaultValue="oid" disabled={busy()} />
                    </label>
                    <p class="model-settings-note">
                      {t("settingsCore.identityScimNote", { origin: location.origin })}
                    </p>
                  </div>
                </Show>
              </Show>
              <label class="control-field">
                {t("settingsCore.identitySessionDurationLabel")}
                <Input
                  name="sessionDays"
                  type="number"
                  min={1}
                  max={30}
                  value={String(days())}
                  onValueChange={(next) => setDays(Number(next))}
                  disabled={busy()}
                />
                <small class="text-ink-muted text-xs">
                  {t("settingsCore.identitySessionDurationHint")}
                </small>
              </label>
              <div class="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-line-subtle">
                <Show when={!value().storeConfigured}>
                  <p class="model-settings-note me-auto">
                    {t("settingsCore.identityStoreNotConfigured")}
                  </p>
                </Show>
                <button
                  type="submit"
                  class="primary-button"
                  disabled={busy() || !value().storeConfigured || !isDirty()}
                >
                  {busy() ? t("common.saving") : t("settingsCore.identitySaveButton")}
                </button>
              </div>
            </form>
          </SettingsCard>
        )}
      </Show>
      <For each={current()?.candidates}>
        {(candidate) => (
          <div class="access-list m-0 grid gap-2 py-3 px-4 border border-line-subtle rounded-md bg-card shadow-card">
            <p>
              {candidate.mode === "oidc"
                ? candidate.issuer
                : t("settingsCore.identityCandidateLocal")}
            </p>
            <Show
              when={candidate.state === "saved"}
              fallback={
                <p class="model-settings-note">{t("settingsCore.identityCandidatePending")}</p>
              }
            >
              <Show
                when={candidate.mode === "oidc" && !candidate.tested}
                fallback={
                  <button
                    type="button"
                    class="primary-button"
                    disabled={busy()}
                    onClick={() => void act(() => activate(candidate.commandID))}
                  >
                    {t("settingsCore.identityActivateButton")}
                  </button>
                }
              >
                <button
                  type="button"
                  class="primary-button"
                  disabled={busy()}
                  onClick={() => void act(() => check(candidate.commandID))}
                >
                  {t("settingsCore.identityCheckButton")}
                </button>
              </Show>
            </Show>
          </div>
        )}
      </For>
      <Show when={notice()}>
        <p role="status" class="model-settings-note">
          {notice()}
        </p>
      </Show>
      <Show when={error()}>
        <p role="alert" class="error">
          {error()}
        </p>
        <button
          type="button"
          class="quiet-button mt-2"
          disabled={busy()}
          onClick={() => void act(load)}
        >
          {t("settingsCore.identityReloadButton")}
        </button>
      </Show>
    </section>
  );
}
