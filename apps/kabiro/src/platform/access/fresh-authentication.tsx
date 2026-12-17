import { onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { kabiroIdentityClient } from "../../shared/auth-client";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import { getAuthenticationState } from "../server-functions/platform";

export function FreshAuthentication(props: {
  active?: boolean | undefined;
  beforeCompanySignIn?: (() => void) | undefined;
  onFresh?: ((fresh: boolean) => void) | undefined;
}) {
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearExpiryTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };
  const scheduleExpiry = (current: { fresh: boolean; freshUntilMs?: number | null }) => {
    clearExpiryTimer();
    props.onFresh?.(current.fresh);
    if (props.active !== false && current.fresh && current.freshUntilMs != null) {
      expiryTimer = setTimeout(
        () => {
          if (props.active !== false && !document.hidden) void authQuery.reload();
        },
        Math.max(250, current.freshUntilMs - Date.now() + 250),
      );
    }
  };

  const authQuery = createLiveQuery<Awaited<ReturnType<typeof getAuthenticationState>>, string>({
    scope: () => (props.active !== false ? "active" : undefined),
    readSource: () => null,
    // Auth freshness must always read live from the server, never stale cache.
    staleCacheKey: () => undefined,
    fetch: (_scope, signal) => getAuthenticationState({ data: [], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.reauthUnavailable"),
    formatError: () => t("settingsCore.reauthUnavailable"),
    onSuccess: scheduleExpiry,
  });

  onSettled(() => {
    const onFocus = () => {
      if (props.active !== false && !document.hidden) void authQuery.reload();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      clearExpiryTimer();
      window.removeEventListener("focus", onFocus);
    };
  });

  const state = authQuery.data;
  const signInAction = createSettingsAction({
    fallbackError: t("settingsCore.reauthSignInFailed"),
  });
  const error = () => signInAction.error() || authQuery.error();

  function signIn(password?: string) {
    const current = state();
    if (!current) return Promise.resolve();
    return signInAction.run(async () => {
      authQuery.reset();
      if (current.companySignIn) props.beforeCompanySignIn?.();
      const result = current.companySignIn
        ? await kabiroIdentityClient.signIn.sso({
            providerId: "company",
            callbackURL: location.href,
          })
        : await kabiroIdentityClient.signIn.email({
            email: current.email,
            password: password ?? "",
          });
      if (result.error)
        throw new Error(
          plainErrorMessage(result.error.message ?? t("settingsCore.reauthSignInFailed")),
        );
      if (current.companySignIn && result.data?.url) return location.assign(result.data.url);
      const refreshed = await getAuthenticationState({ data: [] });
      if (signInAction.disposed()) return;
      authQuery.mutate(refreshed);
      scheduleExpiry(refreshed);
    });
  }

  return (
    <Show when={state() && !state()?.fresh}>
      <section class="access-reauth grid gap-3 min-w-0" aria-label={t("settingsCore.reauthTitle")}>
        <h3 class="m-0 text-md font-medium">{t("settingsCore.reauthTitle")}</h3>
        <p class="model-settings-note">{t("settingsCore.reauthDescription")}</p>
        <Show
          when={state()?.companySignIn}
          fallback={
            <form
              class="grid gap-3 min-w-0 in-[.access-settings]:mt-3"
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                void signIn(String(new FormData(form).get("password"))).finally(() => form.reset());
              }}
            >
              <label class="control-field">
                {t("common.password")}
                <Input
                  name="password"
                  type="password"
                  autocomplete="current-password"
                  required
                  disabled={signInAction.busy()}
                />
              </label>
              <button
                type="submit"
                class="quiet-button justify-self-end"
                disabled={signInAction.busy()}
              >
                {t("settingsCore.reauthConfirmButton")}
              </button>
            </form>
          }
        >
          <button
            type="button"
            class="quiet-button in-[.access-settings]:mt-2"
            disabled={signInAction.busy()}
            onClick={() => void signIn()}
          >
            {t("settingsCore.reauthCompanyButton")}
          </button>
        </Show>
        <Show when={error()}>
          <p role="alert" class="error m-0 text-danger text-sm">
            {error()}
          </p>
        </Show>
      </section>
    </Show>
  );
}
