import { createEffect, createSignal, Show } from "solid-js";
import type { DesktopBackgroundKey } from "#interface-domain/background";
import { factoryIdentityClient } from "./auth-client";
import { plainErrorMessage } from "./command-error";
import { t } from "./i18n/client";

export function SignIn(props: {
  error: string;
  setError(value: string): void;
  background: DesktopBackgroundKey;
  companySignIn?: boolean;
}) {
  const [pending, setPending] = createSignal(false);
  const [emergency, setEmergency] = createSignal(false);
  let errorElement: HTMLParagraphElement | undefined;
  // On a phone the form sits below the brand text, so a failure can land under the fold.
  createEffect(
    () => props.error,
    (error) => {
      if (error) errorElement?.scrollIntoView({ block: "nearest" });
    },
  );
  async function company() {
    setPending(true);
    props.setError("");
    try {
      const response = await factoryIdentityClient.signIn.sso({
        providerId: "company",
        callbackURL: location.href,
      });
      if (response.error)
        throw new Error(
          plainErrorMessage(response.error.message ?? t("common.signInCompanyFailed")),
        );
      if (response.data?.url) location.assign(response.data.url);
    } catch (cause) {
      props.setError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("common.signInCompanyFailed"),
      );
      setPending(false);
    }
  }

  async function signIn(event: SubmitEvent) {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    setPending(true);
    props.setError("");
    try {
      const response = await factoryIdentityClient.signIn.email({
        email: String(form.get("email")),
        password: String(form.get("password")),
      });
      if (response.error)
        throw new Error(plainErrorMessage(response.error.message ?? t("common.signInFailed")));
      if (response.data?.url) {
        location.assign(response.data.url);
        return;
      }
      location.reload();
    } catch (cause) {
      props.setError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("common.signInFailed"),
      );
      setPending(false);
    }
  }

  return (
    <main
      class="signin relative isolate grid min-h-screen grid-cols-[minmax(0,1fr)_minmax(320px,440px)] items-end gap-[var(--auth-layout-gap)] overflow-hidden p-[var(--auth-layout-padding)] max-[760px]:grid-cols-1 max-[760px]:items-center max-[760px]:gap-6 max-[760px]:overflow-auto"
      data-background={props.background}
    >
      <section class="signin-brand flex min-h-[70vh] flex-col justify-end pb-4 max-[760px]:min-h-[42vh]">
        <p class="brand-mark absolute top-[clamp(28px,5vw,72px)] left-[clamp(28px,5vw,72px)] m-0 font-display text-xl font-normal italic">
          {t("common.brandName")}
        </p>
        <h1 class="m-0 mb-6 max-w-[9ch] font-display text-[length:var(--text-display)] leading-[0.95] font-normal tracking-[var(--tracking-tight)] italic max-[760px]:text-[length:var(--text-title-mobile)]">
          {t("common.signInHeroTitle")}
        </h1>
        <p class="max-w-[36rem] text-lg leading-[1.6] text-ink">{t("common.signInHeroSubtitle")}</p>
        <div
          class="runtime-diagram mt-10 flex items-center gap-3 font-mono text-xs font-medium tracking-[var(--tracking-label)] text-ink uppercase max-[760px]:gap-2 [&>i]:h-px [&>i]:w-8 [&>i]:bg-line-strong max-[760px]:[&>i]:w-auto max-[760px]:[&>i]:min-w-2 max-[760px]:[&>i]:flex-1"
          aria-hidden="true"
        >
          <span>{t("common.signInStepClarify")}</span>
          <i />
          <span>{t("common.signInStepBuild")}</span>
          <i />
          <span>{t("common.signInStepReview")}</span>
          <i />
          <span>{t("common.signInStepMerge")}</span>
        </div>
      </section>
      <section class="signin-form glass-window flex min-h-0 flex-col justify-center rounded-xl border-glass-border-strong [background-image:var(--glass-sheen)] p-8">
        <form onSubmit={signIn} class="grid w-full gap-3">
          <p class="eyebrow">{t("common.signInEyebrow")}</p>
          <h2 class="mt-1 mb-0 font-display text-[length:var(--text-title)] leading-[1.05] font-normal italic">
            {t("common.signIn")}
          </h2>
          <p class="signin-copy m-0 mb-4 leading-[1.6] text-ink-muted">{t("common.signInCopy")}</p>
          <Show when={props.companySignIn && !emergency()}>
            <button
              type="button"
              class="primary-button mt-3"
              disabled={pending()}
              onClick={() => void company()}
            >
              {pending() ? t("common.signInCompanyOpening") : t("common.signInCompanyContinue")}
            </button>
            <button
              type="button"
              class="quiet-button mt-3"
              disabled={pending()}
              onClick={() => setEmergency(true)}
            >
              {t("common.signInEmergencyAdmin")}
            </button>
          </Show>
          <div hidden={props.companySignIn && !emergency()} class="grid gap-2">
            <label for="email">{t("common.email")}</label>
            <input id="email" name="email" type="email" autocomplete="email" required />
            <label for="password">{t("common.password")}</label>
            <input
              id="password"
              name="password"
              type="password"
              autocomplete="current-password"
              minlength="12"
              required
            />
            <button type="submit" class="primary-button mt-3" disabled={pending()}>
              {pending() ? t("common.signingIn") : t("common.signIn")}
            </button>
          </div>
          <Show when={props.error}>
            <p class="error" role="alert" ref={errorElement}>
              {props.error}
            </p>
          </Show>
          <p class="managed-access mt-4 mb-0 border-t border-line-subtle pt-4 text-xs leading-[1.6] text-ink-muted">
            {props.companySignIn
              ? t("common.signInManagedEmergencyNotice")
              : t("common.signInManagedAdminNotice")}
          </p>
        </form>
      </section>
    </main>
  );
}
