import { createEffect, createSignal, For, Show } from "solid-js";
import {
  checkPasswordChange,
  passwordChangeMessage,
  passwordPolicy,
} from "#domain/identity/password-policy";
import type { UserSSHKeyView } from "#domain/workspace/ssh";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import {
  addSSHKey,
  changeOwnPassword,
  endOwnSessions,
  getPasswordChangeState,
  getSecurityPolicy,
  getSignOutDestination,
  listSSHKeys,
  removeSSHKey,
} from "../server-functions/access";
import { type ServerValue, serverCall } from "../server-functions/result";
import { Input, Textarea } from "../../app/ui/input";
import { SettingsCard, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import { FreshAuthentication } from "./fresh-authentication";
import { IdentitySettings } from "./identity-settings";
import { ProfileSettings, type UserProfileSnapshot } from "./profile-settings";

function readableError(cause: unknown, fallback: string) {
  return cause instanceof Error ? plainErrorMessage(cause.message) : fallback;
}

function PasswordChange(props: { fresh: boolean }) {
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [done, setDone] = createSignal(false);
  const reasonID = "password-change-reason";
  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const input = {
      currentPassword: String(data.get("currentPassword") ?? ""),
      newPassword: String(data.get("newPassword") ?? ""),
      confirmPassword: String(data.get("confirmPassword") ?? ""),
    };
    setError("");
    setDone(false);
    const refusal = checkPasswordChange(input);
    if (refusal) {
      setError(passwordChangeMessage(refusal));
      return;
    }
    setBusy(true);
    try {
      await serverCall(changeOwnPassword({ data: [input] }));
      form.reset();
      setDone(true);
      setOpen(false);
    } catch (cause) {
      form.querySelector<HTMLInputElement>('input[name="currentPassword"]')?.select();
      setError(readableError(cause, t("settingsCore.passwordChangeFailed")));
    } finally {
      setBusy(false);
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
                onClick={() => {
                  setError("");
                  setDone(false);
                  setOpen(true);
                }}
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
                onClick={() => setOpen(false)}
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

function SSHKeysSettings() {
  const [keys, setKeys] = createSignal<UserSSHKeyView[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [adding, setAdding] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [title, setTitle] = createSignal("");
  const [publicKey, setPublicKey] = createSignal("");
  const [error, setError] = createSignal("");

  function load() {
    setError("");
    void serverCall(listSSHKeys({ data: [] }))
      .then((rows) => {
        setKeys(rows);
        setLoading(false);
      })
      .catch((cause) => {
        setLoading(false);
        setError(readableError(cause, t("settingsCore.sshKeysLoadFailed")));
      });
  }

  createEffect(
    () => undefined,
    () => {
      load();
    },
  );

  async function saveKey(event: SubmitEvent) {
    event.preventDefault();
    const rawKey = publicKey().trim();
    if (!rawKey) return;
    setBusy(true);
    setError("");
    try {
      const saved = await serverCall(
        addSSHKey({
          data: [{ title: title().trim() || undefined, publicKey: rawKey }],
        }),
      );
      setKeys((prev) => [saved, ...prev]);
      setTitle("");
      setPublicKey("");
      setAdding(false);
    } catch (cause) {
      setError(readableError(cause, t("settingsCore.sshKeysSaveFailed")));
    } finally {
      setBusy(false);
    }
  }

  async function deleteKey(keyID: string) {
    setBusy(true);
    setError("");
    try {
      await serverCall(removeSSHKey({ data: [keyID] }));
      setKeys((prev) => prev.filter((item) => item.id !== keyID));
    } catch (cause) {
      setError(readableError(cause, t("settingsCore.sshKeysRemoveFailed")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard
      title={t("settingsCore.sshKeysTitle")}
      description={t("settingsCore.sshKeysDescription")}
      actions={
        <Show when={!adding()}>
          <button
            type="button"
            class="quiet-button"
            disabled={busy()}
            onClick={() => {
              setError("");
              setAdding(true);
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

        <Show when={adding()}>
          <form
            class="grid gap-3 rounded-md border border-line-subtle bg-metadata/40 p-3.5"
            onSubmit={(event) => void saveKey(event)}
          >
            <label class="grid gap-1 text-xs font-medium text-ink">
              <span>{t("settingsCore.sshKeysTitleLabel")}</span>
              <Input
                type="text"
                maxlength={80}
                value={title()}
                placeholder={t("settingsCore.sshKeysTitlePlaceholder")}
                disabled={busy()}
                onValueChange={setTitle}
              />
            </label>
            <label class="grid gap-1 text-xs font-medium text-ink">
              <span>{t("settingsCore.sshKeysPublicKeyLabel")}</span>
              <Textarea
                rows={3}
                required
                value={publicKey()}
                placeholder={t("settingsCore.sshKeysPublicKeyPlaceholder")}
                disabled={busy()}
                class="font-mono text-xs"
                onValueChange={setPublicKey}
              />
            </label>
            <div class="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                class="quiet-button"
                disabled={busy()}
                onClick={() => {
                  setAdding(false);
                  setError("");
                }}
              >
                {t("settingsCore.sshKeysCancel")}
              </button>
              <button type="submit" class="primary-button" disabled={busy() || !publicKey().trim()}>
                {busy() ? t("settingsCore.sshKeysAdding") : t("settingsCore.sshKeysAddAction")}
              </button>
            </div>
          </form>
        </Show>

        <Show
          when={!loading() && keys().length > 0}
          fallback={
            <Show when={!loading()}>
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

export function SecuritySettings(props: {
  company: boolean;
  beforeCompanySignIn?: () => void;
  profile?: UserProfileSnapshot | undefined;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
}) {
  const [policy, setPolicy] = createSignal<ServerValue<ReturnType<typeof getSecurityPolicy>>>();
  const [error, setError] = createSignal("");
  const [loadError, setLoadError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [confirm, setConfirm] = createSignal(false);
  const [fresh, setFresh] = createSignal(true);
  const [canChangePassword, setCanChangePassword] = createSignal(false);
  function load() {
    setLoadError("");
    void Promise.all([
      serverCall(getSecurityPolicy({ data: [] })),
      serverCall(getPasswordChangeState({ data: [] })),
    ])
      .then(([nextPolicy, passwordState]) => {
        setPolicy(nextPolicy);
        setCanChangePassword(passwordState.available);
      })
      .catch((cause) => setLoadError(readableError(cause, t("settingsCore.securityLoadFailed"))));
  }
  createEffect(
    () => undefined,
    () => {
      load();
    },
  );
  async function endAll() {
    setBusy(true);
    setError("");
    try {
      await serverCall(endOwnSessions({ data: [] }));
      location.reload();
    } catch (cause) {
      setError(readableError(cause, t("settingsCore.securityEndSessionsFailed")));
      setBusy(false);
    }
  }
  async function signOut() {
    setBusy(true);
    setError("");
    try {
      const destination = await serverCall(getSignOutDestination({ data: [] }));
      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
      if (destination.forgeLogoutURL) location.assign(destination.forgeLogoutURL);
      else location.reload();
    } catch (cause) {
      setError(readableError(cause, t("settingsCore.securitySignOutFailed")));
      setBusy(false);
    }
  }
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
        <SSHKeysSettings />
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
                    onClick={() => setConfirm(true)}
                  >
                    {t("settingsCore.securityEndAllSessions")}
                  </button>
                }
              >
                <button
                  type="button"
                  class="quiet-button"
                  disabled={busy()}
                  onClick={() => setConfirm(false)}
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
            <button type="button" class="quiet-button" onClick={load}>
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
