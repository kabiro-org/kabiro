import { createEffect, createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Input } from "../../app/ui/input";
import { kabiroIdentityClient } from "../../shared/auth-client";
import { plainErrorMessage } from "../../shared/command-error";
import { getAuthenticationState } from "../server-functions/access";
import { type ServerValue, serverCall } from "../server-functions/result";

export function FreshAuthentication(props: {
  active?: boolean | undefined;
  beforeCompanySignIn?: (() => void) | undefined;
  onFresh?: ((fresh: boolean) => void) | undefined;
}) {
  const [state, setState] = createSignal<ServerValue<ReturnType<typeof getAuthenticationState>>>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  createEffect(
    () => props.active !== false,
    (active) => {
      if (!active) return;
      let disposed = false;
      let pending = false;
      let refreshAgain = false;
      async function refresh() {
        if (disposed) return;
        if (pending) {
          refreshAgain = true;
          return;
        }
        pending = true;
        try {
          const current = await serverCall(getAuthenticationState({ data: [] }));
          if (!disposed) {
            setState(current);
            props.onFresh?.(current.fresh);
          }
        } catch {
          if (!disposed) setError(t("settingsCore.reauthUnavailable"));
        } finally {
          pending = false;
          if (refreshAgain && !disposed) {
            refreshAgain = false;
            void refresh();
          }
        }
      }
      void refresh();
      const timer = setInterval(() => {
        if (!document.hidden) void refresh();
      }, 30_000);
      window.addEventListener("focus", refresh);
      return () => {
        disposed = true;
        clearInterval(timer);
        window.removeEventListener("focus", refresh);
      };
    },
  );
  async function signIn(password?: string) {
    const current = state();
    if (!current || busy()) return;
    setBusy(true);
    setError("");
    try {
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
      if (current.companySignIn && result.data?.url) location.assign(result.data.url);
      else {
        const current = await serverCall(getAuthenticationState({ data: [] }));
        setState(current);
        props.onFresh?.(current.fresh);
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsCore.reauthSignInFailed"),
      );
    } finally {
      setBusy(false);
    }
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
                const password = String(new FormData(form).get("password"));
                void signIn(password).finally(() => form.reset());
              }}
            >
              <label class="control-field">
                {t("settingsCore.reauthPasswordLabel")}
                <Input
                  name="password"
                  type="password"
                  autocomplete="current-password"
                  required
                  disabled={busy()}
                />
              </label>
              <button type="submit" class="quiet-button justify-self-end" disabled={busy()}>
                {t("settingsCore.reauthConfirmButton")}
              </button>
            </form>
          }
        >
          <button
            type="button"
            class="quiet-button in-[.access-settings]:mt-2"
            disabled={busy()}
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
