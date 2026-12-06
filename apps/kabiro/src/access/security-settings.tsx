import { createEffect, createSignal, Show } from "solid-js";
import { emptyResponseSchema, protocolRequest } from "../api-client";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import {
  endOwnSessions,
  getPasswordChangeState,
  getSecurityPolicy,
  getSignOutDestination,
} from "../server-functions/access";
import { type ServerValue, serverCall } from "../server-functions/result";
import { SettingsCard, SettingsCardSkeleton } from "../ui/settings-controls";
import { FreshAuthentication } from "./fresh-authentication";
import { IdentitySettings } from "./identity-settings";
import { PasswordChange } from "./password-change";
import { ProfileSettings, type UserProfileSnapshot } from "./profile-settings";
import { SSHKeysSettings } from "./ssh-keys-settings";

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
      .catch((cause) =>
        setLoadError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.securityLoadFailed"),
        ),
      );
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
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.securityEndSessionsFailed"),
      );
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
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.securitySignOutFailed"),
      );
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
