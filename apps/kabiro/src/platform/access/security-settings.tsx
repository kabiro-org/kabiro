import { createEffect, createMemo, createSignal, createStore, For, Show, untrack } from "solid-js";
import { z } from "zod";
import {
  checkPasswordChange,
  identityConfiguration,
  passwordChangeMessage,
  passwordPolicy,
} from "#domain/identity";
import type { UserSSHKeyView } from "#domain/workspace";
import {
  isLocalePreference,
  localePreference,
  setLocalePreference,
  t,
} from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsCard, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import {
  activateIdentityConfiguration,
  addSSHKey,
  changeOwnPassword,
  endOwnSessions,
  getIdentityConfiguration,
  getPasswordChangeState,
  getSecurityPolicy,
  getSignOutDestination,
  listSSHKeys,
  removeSSHKey,
  saveIdentityConfiguration,
} from "../server-functions/access";
import { type ServerValue, serverCall } from "../server-functions/result";
import { FreshAuthentication } from "./fresh-authentication";
import { ProfileSettings, type UserProfileSnapshot } from "./profile-settings";

function readableError(cause: unknown, fallback: string) {
  return cause instanceof Error ? plainErrorMessage(cause.message) : fallback;
}

const actionMessage = (
  state: { readonly kind: string; readonly message?: string },
  kind: "error" | "notice" = "error",
) => (state.kind === kind ? (state.message ?? "") : "");

const patchStore =
  <T extends object>(setter: (fn: (draft: T) => void) => void) =>
  (patch: Partial<T>) =>
    setter((draft) => {
      Object.assign(draft, patch);
    });

function LanguageSettings() {
  return (
    <SettingsCard
      title={t("settingsCore.preferencesLanguageTitle")}
      description={t("settingsCore.preferencesLanguageDescription")}
    >
      <div class="control-field max-w-[18rem]">
        <span id="settings-language-label" class="text-sm font-medium text-ink-soft">
          {t("common.languageLabel")}
        </span>
        <ChoiceSelect
          id="settings-language-select"
          aria-labelledby="settings-language-label"
          value={localePreference()}
          options={[
            { value: "system", label: t("common.languageSystem") },
            { value: "en", label: t("common.languageEn") },
            { value: "de", label: t("common.languageDe") },
          ]}
          onChange={(value) => {
            if (isLocalePreference(value)) void setLocalePreference(value);
          }}
        />
      </div>
    </SettingsCard>
  );
}

type PasswordChangeState =
  | { readonly kind: "closed" | "done" | "open" | "submitting" }
  | { readonly kind: "error"; readonly message: string };

function PasswordChange(props: { fresh: boolean }) {
  const [state, setState] = createSignal<PasswordChangeState>({ kind: "closed" });
  const open = () => state().kind !== "closed" && state().kind !== "done";
  const busy = () => state().kind === "submitting";
  const error = () => actionMessage(state());
  const done = () => state().kind === "done";
  const reasonID = "password-change-reason";
  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const input = {
      currentPassword: String(data.get("currentPassword") ?? ""),
      newPassword: String(data.get("newPassword") ?? ""),
      confirmPassword: String(data.get("confirmPassword") ?? ""),
    };
    const refusal = checkPasswordChange(input);
    if (refusal) {
      setState({ kind: "error", message: passwordChangeMessage(refusal) });
      return;
    }
    setState({ kind: "submitting" });
    try {
      await serverCall(changeOwnPassword({ data: [input] }));
      form.reset();
      setState({ kind: "done" });
    } catch (cause) {
      form.querySelector<HTMLInputElement>('input[name="currentPassword"]')?.select();
      setState({
        kind: "error",
        message: readableError(cause, t("settingsCore.passwordChangeFailed")),
      });
    }
  }
  return (
    <section class="settings-section" aria-label={t("settingsCore.passwordChangeTitle")}>
      <div class="settings-rows">
        <div class="settings-row">
          <div class="settings-row-copy">
            <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">
              {t("settingsCore.passwordChangeTitle")}
            </h3>
            <small>
              {t("settingsCore.passwordChangeHint", {
                min: passwordPolicy.minLength,
                max: passwordPolicy.maxLength,
              })}
            </small>
            <Show when={!props.fresh}>
              <small id={reasonID}>{t("settingsCore.passwordChangeReauthRequired")}</small>
            </Show>
          </div>
          <div class="settings-row-control">
            <Show when={!open()}>
              <button
                type="button"
                class="quiet-button"
                disabled={busy() || !props.fresh}
                aria-describedby={props.fresh ? undefined : reasonID}
                onClick={() => setState({ kind: "open" })}
              >
                {t("settingsCore.passwordChangeTitle")}
              </button>
            </Show>
          </div>
        </div>
        <Show when={open()}>
          <form
            class="access-password-form grid gap-3! min-w-0 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] p-4"
            aria-label={t("settingsCore.passwordChangeTitle")}
            novalidate
            onSubmit={(event) => {
              event.preventDefault();
              if (props.fresh && !busy()) void submit(event.currentTarget);
            }}
          >
            <p class="m-0 text-xs text-ink-muted">
              {t("settingsCore.passwordChangeDialogSubtitle", {
                min: passwordPolicy.minLength,
                max: passwordPolicy.maxLength,
              })}
            </p>
            <label class="control-field">
              {t("settingsCore.passwordCurrentLabel")}
              <Input
                name="currentPassword"
                type="password"
                autocomplete="current-password"
                required
                maxlength={1024}
                disabled={busy()}
              />
            </label>
            <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
              <label class="control-field">
                {t("settingsCore.passwordNewLabel")}
                <Input
                  name="newPassword"
                  type="password"
                  autocomplete="new-password"
                  required
                  minlength={passwordPolicy.minLength}
                  maxlength={passwordPolicy.maxLength}
                  disabled={busy()}
                />
              </label>
              <label class="control-field">
                {t("settingsCore.passwordConfirmLabel")}
                <Input
                  name="confirmPassword"
                  type="password"
                  autocomplete="new-password"
                  required
                  minlength={passwordPolicy.minLength}
                  maxlength={passwordPolicy.maxLength}
                  disabled={busy()}
                />
              </label>
            </div>
            <Show when={error()}>
              <p role="alert" class="access-error mt-1 mb-0 mx-0 text-danger text-sm">
                {error()}
              </p>
            </Show>
            <div class="control-actions justify-end">
              <button
                type="button"
                class="quiet-button justify-self-start"
                disabled={busy()}
                onClick={() => setState({ kind: "closed" })}
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                class="primary-button justify-self-start"
                disabled={busy() || !props.fresh}
              >
                {busy()
                  ? t("settingsCore.passwordChangingButton")
                  : t("settingsCore.passwordChangeTitle")}
              </button>
            </div>
          </form>
        </Show>
      </div>
      <Show when={done()}>
        <p role="status" class="model-settings-note">
          {t("settingsCore.passwordChangeDone")}
        </p>
      </Show>
    </section>
  );
}

type SSHKeyActionState =
  | { readonly kind: "idle" | "saving" }
  | { readonly kind: "removing"; readonly keyID: string }
  | { readonly kind: "error"; readonly message: string };

function SSHKeysSettings(props: { userKey: string }) {
  const query = createLiveQuery<UserSSHKeyView[], string>({
    scope: () => props.userKey,
    readSource: () => null,
    fetch: (_scope, signal) => serverCall(listSSHKeys({ data: [], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.sshKeysLoadFailed"),
    staleCacheKey: (key) => `security:ssh-keys:${key}`,
  });
  const keys = () => query.data() ?? [];
  const loaded = () => query.data() !== undefined;
  const [draft, setDraft] = createStore({ adding: false, title: "", publicKey: "" });
  const patchDraft = patchStore(setDraft);
  const [action, setAction] = createSignal<SSHKeyActionState>({ kind: "idle" });
  const busy = () => action().kind === "saving" || action().kind === "removing";
  const error = () => actionMessage(action()) || query.error();

  async function runKeyAction(
    pending: { readonly kind: "saving" } | { readonly kind: "removing"; readonly keyID: string },
    operation: () => Promise<void>,
    fallback: string,
  ) {
    if (busy()) return;
    setAction(pending);
    try {
      await operation();
      setAction({ kind: "idle" });
    } catch (cause) {
      setAction({ kind: "error", message: readableError(cause, fallback) });
    }
  }

  async function saveKey(event: SubmitEvent) {
    event.preventDefault();
    const rawKey = draft.publicKey.trim();
    if (!rawKey) return;
    await runKeyAction(
      { kind: "saving" },
      async () => {
        const saved = await serverCall(
          addSSHKey({ data: [{ title: draft.title.trim() || undefined, publicKey: rawKey }] }),
        );
        query.mutate([saved, ...keys()]);
        patchDraft({ title: "", publicKey: "", adding: false });
      },
      t("settingsCore.sshKeysSaveFailed"),
    );
  }

  const deleteKey = (keyID: string) =>
    runKeyAction(
      { kind: "removing", keyID },
      async () => {
        await serverCall(removeSSHKey({ data: [keyID] }));
        query.mutate(keys().filter((item) => item.id !== keyID));
      },
      t("settingsCore.sshKeysRemoveFailed"),
    );

  return (
    <SettingsCard
      title={t("settingsCore.sshKeysTitle")}
      description={t("settingsCore.sshKeysDescription")}
      actions={
        <Show when={!draft.adding}>
          <button
            type="button"
            class="quiet-button"
            disabled={busy()}
            onClick={() => {
              setAction({ kind: "idle" });
              patchDraft({ adding: true });
            }}
          >
            {t("settingsCore.sshKeysAddToggle")}
          </button>
        </Show>
      }
    >
      <div class="grid gap-3">
        <Show when={error()}>
          <p class="m-0 text-xs text-danger" role="alert">
            {error()}
          </p>
        </Show>

        <Show when={draft.adding}>
          <form
            class="grid gap-3 rounded-md border border-line-subtle bg-metadata/40 p-3.5"
            onSubmit={(event) => void saveKey(event)}
          >
            <label class="grid gap-1 text-xs font-medium text-ink">
              <span>{t("settingsCore.sshKeysTitleLabel")}</span>
              <Input
                type="text"
                maxlength={80}
                value={draft.title}
                placeholder={t("settingsCore.sshKeysTitlePlaceholder")}
                disabled={busy()}
                onValueChange={(title) => patchDraft({ title })}
              />
            </label>
            <label class="grid gap-1 text-xs font-medium text-ink">
              <span>{t("settingsCore.sshKeysPublicKeyLabel")}</span>
              <Textarea
                rows={3}
                required
                value={draft.publicKey}
                placeholder={t("settingsCore.sshKeysPublicKeyPlaceholder")}
                disabled={busy()}
                class="font-mono text-xs"
                onValueChange={(publicKey) => patchDraft({ publicKey })}
              />
            </label>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                class="quiet-button"
                disabled={busy()}
                onClick={() => {
                  patchDraft({ adding: false });
                  setAction({ kind: "idle" });
                }}
              >
                {t("settingsCore.sshKeysCancel")}
              </button>
              <button
                type="submit"
                class="primary-button"
                disabled={busy() || !draft.publicKey.trim()}
              >
                {busy() ? t("settingsCore.sshKeysAdding") : t("settingsCore.sshKeysAddAction")}
              </button>
            </div>
          </form>
        </Show>

        <Show
          when={keys().length > 0}
          fallback={
            <Show when={loaded()}>
              <p class="model-settings-note m-0">{t("settingsCore.sshKeysEmpty")}</p>
            </Show>
          }
        >
          <div class="grid divide-y divide-line-subtle rounded-md border border-line-subtle">
            <For each={keys()}>
              {(item) => (
                <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                  <div class="grid min-w-0 gap-0.5">
                    <div class="flex items-center gap-2">
                      <span class="truncate text-sm font-medium text-ink">{item.title}</span>
                      <span class="rounded bg-metadata px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
                        {item.keyType}
                      </span>
                    </div>
                    <code class="truncate font-mono text-xs text-ink-muted">
                      {item.fingerprint}
                    </code>
                  </div>
                  <button
                    type="button"
                    class="quiet-button text-xs"
                    disabled={busy()}
                    onClick={() => void deleteKey(item.id)}
                  >
                    {t("settingsCore.sshKeysRemoveAction")}
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </SettingsCard>
  );
}

type SecurityOverview = {
  readonly policy: ServerValue<ReturnType<typeof getSecurityPolicy>>;
  readonly canChangePassword: boolean;
};

type IdentityConfigView = ServerValue<ReturnType<typeof getIdentityConfiguration>>;

type SessionActionState = (
  | { readonly kind: "idle" | "busy" }
  | { readonly kind: "error"; readonly message: string }
) & { readonly confirmEndAll: boolean };

export function SecuritySettings(props: {
  company: boolean;
  beforeCompanySignIn?: () => void;
  profile?: UserProfileSnapshot | undefined;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const userKey = () => props.profile?.id ?? "current";
  const overviewScope = createMemo(() => (props.company ? undefined : userKey()));
  const overview = createLiveQuery<SecurityOverview, string>({
    scope: overviewScope,
    readSource: () => null,
    fetch: async (_scope, signal) => {
      const opts = signal ? { signal } : {};
      const [policy, passwordState] = await Promise.all([
        serverCall(getSecurityPolicy({ data: [], ...opts })),
        serverCall(getPasswordChangeState({ data: [], ...opts })),
      ]);
      return { policy, canChangePassword: passwordState.available };
    },
    fallbackError: t("settingsCore.securityLoadFailed"),
    staleCacheKey: (key) => `security:overview:${key}`,
  });
  const policy = () => overview.data()?.policy;
  const canChangePassword = () => overview.data()?.canChangePassword ?? false;
  const loadError = overview.error;
  const [sessionAction, setSessionAction] = createSignal<SessionActionState>({
    kind: "idle",
    confirmEndAll: false,
  });
  const [fresh, setFresh] = createSignal(true);
  const busy = () => sessionAction().kind === "busy";
  const confirm = () => sessionAction().confirmEndAll;
  const error = () => actionMessage(sessionAction());
  async function runSessionAction(operation: () => Promise<void>, fallback: string) {
    if (busy()) return;
    const confirmEndAll = sessionAction().confirmEndAll;
    setSessionAction({ kind: "busy", confirmEndAll });
    try {
      await operation();
    } catch (cause) {
      setSessionAction({ kind: "error", message: readableError(cause, fallback), confirmEndAll });
    }
  }
  const endAll = () =>
    runSessionAction(async () => {
      await serverCall(endOwnSessions({ data: [] }));
      location.reload();
    }, t("settingsCore.securityEndSessionsFailed"));
  const signOut = () =>
    runSessionAction(async () => {
      const destination = await serverCall(getSignOutDestination({ data: [] }));
      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
      if (destination.forgeLogoutURL) location.assign(destination.forgeLogoutURL);
      else location.reload();
    }, t("settingsCore.securitySignOutFailed"));
  return (
    <section
      class="access-settings model-settings-body access-settings-body grid gap-5"
      aria-label={
        props.company ? t("settingsCore.navCompanySignIn") : t("settingsCore.navProfileSecurity")
      }
    >
      <FreshAuthentication beforeCompanySignIn={props.beforeCompanySignIn} onFresh={setFresh} />
      <Show when={!props.company && props.profile}>
        {(profile) => <ProfileSettings profile={profile()} onProfileSaved={props.onProfileSaved} />}
      </Show>
      <Show when={!props.company}>
        <LanguageSettings />
      </Show>
      <Show
        when={props.company}
        fallback={
          <Show when={policy()} fallback={<SettingsCardSkeleton rows={1} />}>
            {(value) => (
              <SettingsCard
                title={t("settingsCore.securitySignInTitle")}
                description={t("settingsCore.securitySignInDescription")}
              >
                <p class="model-settings-note">
                  {t("settingsCore.securityPolicySummary", {
                    method: value().companySignIn
                      ? t("settingsCore.securityCompanySso")
                      : t("settingsCore.identityMethodLocal"),
                    days: value().sessionDays,
                  })}
                </p>
              </SettingsCard>
            )}
          </Show>
        }
      >
        <IdentitySettings beforeCompanySignIn={props.beforeCompanySignIn} />
      </Show>
      <Show when={!props.company && canChangePassword()}>
        <PasswordChange fresh={fresh()} />
      </Show>
      <Show when={!props.company}>
        <SSHKeysSettings userKey={userKey()} />
      </Show>
      <Show when={!props.company}>
        <SettingsCard
          title={t("settingsCore.securitySessionsTitle")}
          description={t("settingsCore.securitySessionsDescription")}
          footerHint={t("settingsCore.securitySessionsFooterHint")}
          footer={
            <div class="access-confirm flex flex-wrap gap-2 items-center text-sm">
              <button
                type="button"
                class="quiet-button"
                disabled={busy()}
                onClick={() => void signOut()}
              >
                {t("settingsCore.securitySignOutHere")}
              </button>
              <Show
                when={confirm()}
                fallback={
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy()}
                    onClick={() => setSessionAction((prev) => ({ ...prev, confirmEndAll: true }))}
                  >
                    {t("settingsCore.securityEndAllSessions")}
                  </button>
                }
              >
                <button
                  type="button"
                  class="quiet-button"
                  disabled={busy()}
                  onClick={() => setSessionAction((prev) => ({ ...prev, confirmEndAll: false }))}
                >
                  {t("settingsCore.securityKeepSessions")}
                </button>
                <button
                  type="button"
                  class="danger-button"
                  disabled={busy()}
                  onClick={() => void endAll()}
                >
                  {t("settingsCore.securityConfirmSignOutEverywhere")}
                </button>
              </Show>
            </div>
          }
        >
          <p class="model-settings-note">{t("settingsCore.securitySessionsBody")}</p>
        </SettingsCard>
        <Show when={loadError()}>
          <div class="model-settings-error">
            <p role="alert">{loadError()}</p>
            <button type="button" class="quiet-button" onClick={() => void overview.reload()}>
              {t("settingsCore.securityReloadButton")}
            </button>
          </div>
        </Show>
        <Show when={error()}>
          <p role="alert" class="error">
            {error()}
          </p>
        </Show>
      </Show>
    </section>
  );
}

type IdentityActionState =
  | { readonly kind: "idle" | "mutating" }
  | { readonly kind: "notice" | "error"; readonly message: string };

function IdentitySettings(props: { beforeCompanySignIn?: (() => void) | undefined }) {
  const query = createLiveQuery<IdentityConfigView, "system">({
    scope: () => "system",
    readSource: () => null,
    fetch: (_scope, signal) =>
      serverCall(getIdentityConfiguration({ data: [], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.identityUpdateFailed"),
    staleCacheKey: () => "security:identity",
  });
  const current = query.data;
  const initial = untrack(current);
  const [form, setForm] = createStore({
    mode: (initial?.mode ?? "local") as string,
    issuer: initial?.issuer ?? "",
    days: initial?.sessionDays ?? 7,
    showDirectory: false,
    formEdited: false,
  });
  const patchForm = patchStore(setForm);
  const [action, setAction] = createSignal<IdentityActionState>({ kind: "idle" });
  const busy = () => action().kind === "mutating" || query.loading();
  const notice = () => actionMessage(action(), "notice");
  const error = () => actionMessage(action()) || query.error();
  let pendingCommandID = crypto.randomUUID();
  let lastInput = "";
  let hydrated = Boolean(initial);
  const isDirty = () => {
    const saved = current();
    if (!saved) return false;
    return (
      form.formEdited ||
      form.mode !== saved.mode ||
      form.days !== saved.sessionDays ||
      form.issuer !== (saved.issuer ?? "") ||
      form.showDirectory
    );
  };
  function syncFromView(view: IdentityConfigView) {
    hydrated = true;
    patchForm({
      mode: view.mode,
      issuer: view.issuer ?? "",
      days: view.sessionDays,
      formEdited: false,
    });
  }
  createEffect(current, (view) => {
    if (!view) return;
    if (!hydrated || !untrack(isDirty)) syncFromView(view);
  });
  async function act(operation: () => Promise<string | undefined>) {
    if (busy()) return;
    setAction({ kind: "mutating" });
    try {
      const message = await operation();
      setAction(message ? { kind: "notice", message } : { kind: "idle" });
    } catch (cause) {
      setAction({
        kind: "error",
        message: readableError(cause, t("settingsCore.identityUpdateFailed")),
      });
    }
  }
  async function save(formElement: HTMLFormElement) {
    const values = new FormData(formElement);
    const configuration = identityConfiguration.parse({
      mode: form.mode,
      sessionDays: form.days,
      ...(form.mode === "oidc"
        ? {
            issuer: form.issuer,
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
    query.mutate(result);
    syncFromView(result);
    for (const field of formElement.querySelectorAll<HTMLInputElement>('input[type="password"]'))
      field.value = "";
    lastInput = "";
    return configuration.mode === "local"
      ? t("settingsCore.identitySavedLocal")
      : t("settingsCore.identitySavedOidc");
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
    return undefined;
  }
  async function activate(commandID: string) {
    const result = await serverCall(activateIdentityConfiguration({ data: [commandID] }));
    query.mutate(result);
    syncFromView(result);
    return t("settingsCore.identityActivated");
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
              onInput={() => patchForm({ formEdited: true })}
              onSubmit={(event) => {
                event.preventDefault();
                const formElement = event.currentTarget;
                void act(() => save(formElement));
              }}
            >
              <div class="control-field">
                <span class="text-sm font-medium">{t("settingsCore.identityMethodLabel")}</span>
                <ChoiceSelect
                  aria-label={t("settingsCore.identityMethodLabel")}
                  value={form.mode}
                  disabled={busy()}
                  options={[
                    { value: "local", label: t("settingsCore.identityMethodLocal") },
                    { value: "oidc", label: t("settingsCore.identityMethodOidc") },
                  ]}
                  onChange={(mode) => patchForm({ mode })}
                />
              </div>
              <Show when={form.mode === "oidc"}>
                <label class="control-field">
                  {t("settingsCore.identityIssuerLabel")}
                  <Input
                    name="issuer"
                    type="url"
                    value={form.issuer}
                    required
                    disabled={busy()}
                    placeholder="https://login.microsoftonline.com/tenant-id/v2.0"
                    onValueChange={(issuer) => patchForm({ issuer })}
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
                    checked={form.showDirectory}
                    disabled={busy()}
                    onCheckedChange={(checked) => patchForm({ showDirectory: checked === true })}
                  />
                  {t("settingsCore.identityScimToggle")}
                </label>
                <Show when={form.showDirectory}>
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
                  value={String(form.days)}
                  onValueChange={(next) => patchForm({ days: Number(next) })}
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
          onClick={() => {
            setAction({ kind: "idle" });
            void query.reload().then(() => {
              const fresh = query.data();
              if (fresh && !query.error()) syncFromView(fresh);
            });
          }}
        >
          {t("settingsCore.identityReloadButton")}
        </button>
      </Show>
    </section>
  );
}
