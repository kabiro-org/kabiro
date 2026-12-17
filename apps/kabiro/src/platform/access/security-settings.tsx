import { createMemo, createSignal, createStore, For, Show } from "solid-js";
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
import {
  createSettingsDraftStore,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsConfirmInline,
  SettingsErrorBanner,
  SettingsField,
} from "../../app/ui/settings-controls";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { createSettingsAction, readableSettingsError } from "../../shared/settings-action";
import {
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
} from "../server-functions/platform";
import { FreshAuthentication } from "./fresh-authentication";
import { ProfileSettings, type UserProfileSnapshot } from "./profile-settings";

type PasswordChangeState =
  | { readonly kind: "closed" | "done" | "open" | "submitting" }
  | { readonly kind: "error"; readonly message: string };

function PasswordChange(props: { fresh: boolean }) {
  const [state, setState] = createSignal<PasswordChangeState>({ kind: "closed" });
  const open = () => state().kind !== "closed" && state().kind !== "done";
  const busy = () => state().kind === "submitting";
  const error = () => {
    const cur = state();
    return cur.kind === "error" ? cur.message : "";
  };
  const reasonID = "password-change-reason";
  const policyVars = { min: passwordPolicy.minLength, max: passwordPolicy.maxLength };

  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const input = {
      currentPassword: String(data.get("currentPassword") ?? ""),
      newPassword: String(data.get("newPassword") ?? ""),
      confirmPassword: String(data.get("confirmPassword") ?? ""),
    };
    const refusal = checkPasswordChange(input);
    if (refusal) return setState({ kind: "error", message: passwordChangeMessage(refusal) });
    setState({ kind: "submitting" });
    try {
      await changeOwnPassword({ data: [input] });
      form.reset();
      setState({ kind: "done" });
    } catch (cause) {
      form.querySelector<HTMLInputElement>('input[name="currentPassword"]')?.select();
      setState({
        kind: "error",
        message: readableSettingsError(cause, t("settingsCore.passwordChangeFailed")),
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
            <small>{t("settingsCore.passwordChangeHint", policyVars)}</small>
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
              {t("settingsCore.passwordChangeDialogSubtitle", policyVars)}
            </p>
            <SettingsField for="password-current" label={t("settingsCore.passwordCurrentLabel")}>
              <Input
                id="password-current"
                name="currentPassword"
                type="password"
                autocomplete="current-password"
                required
                maxlength={1024}
                disabled={busy()}
              />
            </SettingsField>
            <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
              {(
                [
                  ["newPassword", "settingsCore.passwordNewLabel"],
                  ["confirmPassword", "settingsCore.passwordConfirmLabel"],
                ] as const
              ).map(([name, key]) => (
                <SettingsField for={`password-${name}`} label={t(key)}>
                  <Input
                    id={`password-${name}`}
                    name={name}
                    type="password"
                    autocomplete="new-password"
                    required
                    minlength={passwordPolicy.minLength}
                    maxlength={passwordPolicy.maxLength}
                    disabled={busy()}
                  />
                </SettingsField>
              ))}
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
                {t(
                  busy()
                    ? "settingsCore.passwordChangingButton"
                    : "settingsCore.passwordChangeTitle",
                )}
              </button>
            </div>
          </form>
        </Show>
      </div>
      <Show when={state().kind === "done"}>
        <p role="status" class="model-settings-note">
          {t("settingsCore.passwordChangeDone")}
        </p>
      </Show>
    </section>
  );
}

function SSHKeysSettings(props: { userKey: string }) {
  const query = createLiveQuery<UserSSHKeyView[], string>({
    scope: () => props.userKey,
    readSource: () => null,
    fetch: (_scope, signal) => listSSHKeys({ data: [], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.sshKeysLoadFailed"),
    staleCacheKey: (key) => `security:ssh-keys:${key}`,
  });
  const keys = () => query.data() ?? [];
  const [draft, setDraft] = createStore({ adding: false, title: "", publicKey: "" });
  const patch = (u: Partial<typeof draft>) => setDraft((s) => void Object.assign(s, u));
  const action = createSettingsAction();
  const error = () => action.error() || query.error();

  const saveKey = (event: SubmitEvent) => {
    event.preventDefault();
    const rawKey = draft.publicKey.trim();
    if (!rawKey) return;
    void action.run(
      async () => {
        const saved = await addSSHKey({
          data: [{ title: draft.title.trim() || undefined, publicKey: rawKey }],
        });
        query.mutate([saved, ...keys()]);
        patch({ title: "", publicKey: "", adding: false });
      },
      { fallbackError: t("settingsCore.sshKeysSaveFailed") },
    );
  };

  return (
    <SettingsCard
      title={t("settingsCore.sshKeysTitle")}
      description={t("settingsCore.sshKeysDescription")}
      actions={
        <Show when={!draft.adding}>
          <button
            type="button"
            class="quiet-button"
            disabled={action.busy()}
            onClick={() => {
              action.reset();
              patch({ adding: true });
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
            onSubmit={saveKey}
          >
            <SettingsField
              for="ssh-key-title"
              label={t("settingsCore.sshKeysTitleLabel")}
              class="gap-1 text-xs font-medium text-ink"
            >
              <Input
                id="ssh-key-title"
                type="text"
                maxlength={80}
                value={draft.title}
                placeholder={t("settingsCore.sshKeysTitlePlaceholder")}
                disabled={action.busy()}
                onValueChange={(title) => patch({ title })}
              />
            </SettingsField>
            <SettingsField
              for="ssh-key-public"
              label={t("settingsCore.sshKeysPublicKeyLabel")}
              class="gap-1 text-xs font-medium text-ink"
            >
              <Textarea
                id="ssh-key-public"
                rows={3}
                required
                value={draft.publicKey}
                placeholder={t("settingsCore.sshKeysPublicKeyPlaceholder")}
                disabled={action.busy()}
                class="font-mono text-xs"
                onValueChange={(publicKey) => patch({ publicKey })}
              />
            </SettingsField>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                class="quiet-button"
                disabled={action.busy()}
                onClick={() => {
                  patch({ adding: false });
                  action.reset();
                }}
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                class="primary-button"
                disabled={action.busy() || !draft.publicKey.trim()}
              >
                {t(action.busy() ? "settingsCore.sshKeysAdding" : "settingsCore.sshKeysAddAction")}
              </button>
            </div>
          </form>
        </Show>
        <Show
          when={keys().length > 0}
          fallback={
            <Show when={query.data() !== undefined}>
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
                    disabled={action.busy()}
                    onClick={() =>
                      void action.run(
                        async () => {
                          await removeSSHKey({ data: [item.id] });
                          query.mutate(keys().filter((k) => k.id !== item.id));
                        },
                        { fallbackError: t("settingsCore.sshKeysRemoveFailed") },
                      )
                    }
                  >
                    {t("common.remove")}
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
  readonly policy: Awaited<ReturnType<typeof getSecurityPolicy>>;
  readonly canChangePassword: boolean;
};
type IdentityConfigView = Awaited<ReturnType<typeof getIdentityConfiguration>>;

export function SecuritySettings(props: {
  company: boolean;
  beforeCompanySignIn?: () => void;
  profile?: UserProfileSnapshot | undefined;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const userKey = () => props.profile?.id ?? "current";
  const overview = createLiveQuery<SecurityOverview, string>({
    scope: createMemo(() => (props.company ? undefined : userKey())),
    readSource: () => null,
    fetch: async (_scope, signal) => {
      const opts = signal ? { signal } : {};
      const [policy, pw] = await Promise.all([
        getSecurityPolicy({ data: [], ...opts }),
        getPasswordChangeState({ data: [], ...opts }),
      ]);
      return { policy, canChangePassword: pw.available };
    },
    fallbackError: t("settingsCore.securityLoadFailed"),
    staleCacheKey: (key) => `security:overview:${key}`,
  });
  const sessionAction = createSettingsAction();
  const [confirm, setConfirm] = createSignal(false);
  const [fresh, setFresh] = createSignal(true);

  return (
    <section
      class="access-settings model-settings-body access-settings-body grid gap-5"
      aria-label={t(
        props.company ? "settingsCore.navCompanySignIn" : "settingsCore.navProfileSecurity",
      )}
    >
      <FreshAuthentication beforeCompanySignIn={props.beforeCompanySignIn} onFresh={setFresh} />
      <Show when={!props.company && props.profile}>
        {(profile) => <ProfileSettings profile={profile()} onProfileSaved={props.onProfileSaved} />}
      </Show>
      <Show when={!props.company}>
        <SettingsCard
          title={t("common.languageLabel")}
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
                { value: "system", label: t("common.system") },
                { value: "en", label: t("common.languageEn") },
                { value: "de", label: t("common.languageDe") },
              ]}
              onChange={(value) => {
                if (isLocalePreference(value)) void setLocalePreference(value);
              }}
            />
          </div>
        </SettingsCard>
      </Show>
      <Show
        when={props.company}
        fallback={
          <Show when={overview.data()?.policy} fallback={<SettingsCardSkeleton rows={1} />}>
            {(value) => (
              <SettingsCard
                title={t("settingsCore.securitySignInTitle")}
                description={t("settingsCore.securitySignInDescription")}
              >
                <p class="model-settings-note">
                  {t("settingsCore.securityPolicySummary", {
                    method: t(
                      value().companySignIn
                        ? "settingsCore.securityCompanySso"
                        : "settingsCore.identityMethodLocal",
                    ),
                    days: value().sessionDays,
                  })}
                </p>
              </SettingsCard>
            )}
          </Show>
        }
      >
        <IdentitySettings />
      </Show>
      <Show when={!props.company && overview.data()?.canChangePassword}>
        <PasswordChange fresh={fresh()} />
      </Show>
      <Show when={!props.company}>
        <SSHKeysSettings userKey={userKey()} />
        <SettingsCard
          title={t("settingsCore.securitySessionsTitle")}
          description={t("settingsCore.securitySessionsDescription")}
          footerHint={t("settingsCore.securitySessionsFooterHint")}
          footer={
            <div class="access-confirm flex flex-wrap gap-2 items-center text-sm">
              <button
                type="button"
                class="quiet-button"
                disabled={sessionAction.busy()}
                onClick={() =>
                  void sessionAction.run(
                    async () => {
                      const destination = await getSignOutDestination({ data: [] });
                      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", {
                        method: "POST",
                      });
                      if (destination.forgeLogoutURL) location.assign(destination.forgeLogoutURL);
                      else location.reload();
                    },
                    { fallbackError: t("settingsCore.securitySignOutFailed") },
                  )
                }
              >
                {t("settingsCore.securitySignOutHere")}
              </button>
              <Show
                when={confirm()}
                fallback={
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={sessionAction.busy()}
                    onClick={() => setConfirm(true)}
                  >
                    {t("settingsCore.securityEndAllSessions")}
                  </button>
                }
              >
                <SettingsConfirmInline
                  cancelLabel={t("settingsCore.securityKeepSessions")}
                  confirmLabel={t("settingsCore.securityConfirmSignOutEverywhere")}
                  disabled={sessionAction.busy()}
                  onCancel={() => setConfirm(false)}
                  onConfirm={() =>
                    void sessionAction.run(
                      async () => {
                        await endOwnSessions({ data: [] });
                        location.reload();
                      },
                      { fallbackError: t("settingsCore.securityEndSessionsFailed") },
                    )
                  }
                />
              </Show>
            </div>
          }
        >
          <p class="model-settings-note">{t("settingsCore.securitySessionsBody")}</p>
        </SettingsCard>
        <SettingsErrorBanner
          error={overview.error()}
          retryLabel={t("settingsCore.securityReloadButton")}
          onRetry={() => void overview.reload()}
        />
        <Show when={sessionAction.error()}>
          <p role="alert" class="error">
            {sessionAction.error()}
          </p>
        </Show>
      </Show>
    </section>
  );
}

const browserOrigin = () => (typeof location === "undefined" ? "" : location.origin);

function IdentitySettings() {
  const query = createLiveQuery<IdentityConfigView, "system">({
    scope: () => "system",
    readSource: () => null,
    fetch: (_scope, signal) =>
      getIdentityConfiguration({ data: [], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.identityUpdateFailed"),
    staleCacheKey: () => "security:identity",
  });
  const current = query.data;
  const form = createSettingsDraftStore({
    source: current,
    toDraft: (view) => ({
      mode: (view?.mode ?? "local") as string,
      issuer: view?.issuer ?? "",
      days: view?.sessionDays ?? 7,
      showDirectory: false,
      formEdited: false,
    }),
    isDirty: (draft, saved) =>
      Boolean(
        saved &&
          (draft.formEdited ||
            draft.mode !== saved.mode ||
            draft.days !== saved.sessionDays ||
            draft.issuer !== (saved.issuer ?? "") ||
            draft.showDirectory),
      ),
  });
  const action = createSettingsAction({ fallbackError: t("settingsCore.identityUpdateFailed") });
  const busy = () => action.busy() || query.loading();
  const error = () => action.error() || query.error();
  const commitView = (view: IdentityConfigView) => {
    query.mutate(view);
    form.sync(view);
  };

  async function save(formElement: HTMLFormElement) {
    const values = new FormData(formElement);
    const configuration = identityConfiguration.parse({
      mode: form.draft.mode,
      sessionDays: form.draft.days,
      ...(form.draft.mode === "oidc"
        ? {
            issuer: form.draft.issuer,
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
    const result = await saveIdentityConfiguration({
      data: [{ commandID: crypto.randomUUID(), version: current()?.version ?? 0, configuration }],
    });
    commitView(result);
    for (const field of formElement.querySelectorAll<HTMLInputElement>('input[type="password"]'))
      field.value = "";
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
              onInput={() => form.patch({ formEdited: true })}
              onSubmit={(event) => {
                event.preventDefault();
                const el = event.currentTarget;
                if (!busy()) void action.run(() => save(el), { notice: (msg) => msg });
              }}
            >
              <div class="control-field">
                <span class="text-sm font-medium">{t("settingsCore.identityMethodLabel")}</span>
                <ChoiceSelect
                  aria-label={t("settingsCore.identityMethodLabel")}
                  value={form.draft.mode}
                  disabled={busy()}
                  options={[
                    { value: "local", label: t("settingsCore.identityMethodLocal") },
                    { value: "oidc", label: t("settingsCore.identityMethodOidc") },
                  ]}
                  onChange={(mode) => form.patch({ mode })}
                />
              </div>
              <Show when={form.draft.mode === "oidc"}>
                <SettingsField
                  for="identity-issuer"
                  label={t("settingsCore.identityIssuerLabel")}
                  hint={t("settingsCore.identityIssuerHint")}
                >
                  <Input
                    id="identity-issuer"
                    name="issuer"
                    type="url"
                    value={form.draft.issuer}
                    required
                    disabled={busy()}
                    placeholder="https://login.microsoftonline.com/tenant-id/v2.0"
                    onValueChange={(issuer) => form.patch({ issuer })}
                  />
                </SettingsField>
                <SettingsField
                  for="identity-client-id"
                  label={t("settingsCore.identityClientIdLabel")}
                >
                  <Input
                    id="identity-client-id"
                    name="clientID"
                    defaultValue={value().clientID ?? ""}
                    required
                    disabled={busy()}
                    autocomplete="off"
                  />
                </SettingsField>
                <SettingsField
                  for="identity-client-secret"
                  label={t("settingsCore.identityClientSecretLabel")}
                  hint={t("settingsCore.identityClientSecretHint")}
                >
                  <Input
                    id="identity-client-secret"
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
                </SettingsField>
                <SettingsField for="identity-domain" label={t("settingsCore.identityDomainLabel")}>
                  <Input
                    id="identity-domain"
                    name="domain"
                    defaultValue={value().domain ?? ""}
                    required
                    disabled={busy()}
                    placeholder={t("settingsCore.identityDomainPlaceholder")}
                  />
                </SettingsField>
                <p class="model-settings-note">
                  {t("settingsCore.identityCallbackLabel")}{" "}
                  <code class="wrap-anywhere">{browserOrigin()}/api/auth/sso/callback/company</code>
                </p>
                <label class="control-check">
                  <Checkbox
                    checked={form.draft.showDirectory}
                    disabled={busy()}
                    onCheckedChange={(checked) => form.patch({ showDirectory: checked === true })}
                  />
                  {t("settingsCore.identityScimToggle")}
                </label>
                <Show when={form.draft.showDirectory}>
                  <div class="access-directory-fields grid gap-3 p-4 border border-line-subtle rounded-md bg-card shadow-card">
                    <SettingsField
                      for="identity-scim-token"
                      label={t("settingsCore.identityScimTokenLabel")}
                    >
                      <Input
                        id="identity-scim-token"
                        name="directoryToken"
                        type="password"
                        minlength={32}
                        disabled={busy()}
                        autocomplete="new-password"
                      />
                    </SettingsField>
                    <SettingsField
                      for="identity-scim-claim"
                      label={t("settingsCore.identityScimClaimLabel")}
                    >
                      <Input
                        id="identity-scim-claim"
                        name="directorySubjectClaim"
                        defaultValue="oid"
                        disabled={busy()}
                      />
                    </SettingsField>
                    <p class="model-settings-note">
                      {t("settingsCore.identityScimNote", { origin: browserOrigin() })}
                    </p>
                  </div>
                </Show>
              </Show>
              <SettingsField
                for="identity-session-days"
                label={t("settingsCore.identitySessionDurationLabel")}
                hint={t("settingsCore.identitySessionDurationHint")}
              >
                <Input
                  id="identity-session-days"
                  name="sessionDays"
                  type="number"
                  min={1}
                  max={30}
                  value={String(form.draft.days)}
                  onValueChange={(next) => form.patch({ days: Number(next) })}
                  disabled={busy()}
                />
              </SettingsField>
              <div class="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-line-subtle">
                <Show when={!value().storeConfigured}>
                  <p class="model-settings-note me-auto">
                    {t("settingsCore.identityStoreNotConfigured")}
                  </p>
                </Show>
                <button
                  type="submit"
                  class="primary-button"
                  disabled={busy() || !value().storeConfigured || !form.dirty()}
                >
                  {t(busy() ? "common.saving" : "settingsCore.identitySaveButton")}
                </button>
              </div>
            </form>
          </SettingsCard>
        )}
      </Show>
      <Show when={action.notice()}>
        <p role="status" class="model-settings-note">
          {action.notice()}
        </p>
      </Show>
      <SettingsErrorBanner
        error={error()}
        retryLabel={t("settingsCore.identityReloadButton")}
        disabled={busy()}
        onRetry={() => {
          action.reset();
          void query.reload().then(() => {
            const freshView = query.data();
            if (freshView && !query.error()) commitView(freshView);
          });
        }}
      />
    </section>
  );
}
