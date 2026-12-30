import { ssoClient } from "@better-auth/sso/client";
import { createAuthClient } from "better-auth/client";
import { createSignal, Show } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Input } from "../../app/ui/input";
import { plainErrorMessage } from "../../shared/command-error";

const makeAuthClient = () => createAuthClient({ plugins: [ssoClient()] });
let cachedClient: ReturnType<typeof makeAuthClient> | undefined;
const kabiroIdentityClient = () => {
  cachedClient ??= makeAuthClient();
  return cachedClient;
};

export function SignIn(props: {
  error: string;
  setError(value: string): void;
  background: DesktopBackgroundKey;
  companySignIn?: boolean;
}) {
  const [pending, setPending] = createSignal(false);
  const [emergency, setEmergency] = createSignal(false);

  async function runSignIn(
    work: () => Promise<{
      data?: { url?: string | null | undefined } | null | undefined;
      error?: { message?: string | null | undefined } | null | undefined;
    }>,
    fallback: string,
    reloadOnEmpty = false,
  ) {
    if (pending()) return;
    setPending(true);
    props.setError("");
    try {
      const res = await work();
      if (res.error) {
        const raw = res.error.message ?? fallback;
        throw new Error(
          /invalid email or password/i.test(raw)
            ? t("common.signInInvalidCredentials")
            : plainErrorMessage(raw),
        );
      }
      if (res.data?.url) return location.assign(res.data.url);
      if (reloadOnEmpty) return location.reload();
      setPending(false);
    } catch (cause) {
      props.setError(cause instanceof Error ? plainErrorMessage(cause.message) : fallback);
      setPending(false);
    }
  }

  return (
    <main
      class="signin relative isolate grid min-h-screen grid-cols-[minmax(0,1fr)_minmax(320px,440px)] items-end gap-[var(--auth-layout-gap)] overflow-hidden p-[var(--auth-layout-padding)] max-[760px]:grid-cols-1 max-[760px]:items-center max-[760px]:gap-6 max-[760px]:overflow-auto"
      data-background={props.background}
    >
      <section class="signin-brand flex min-h-[70vh] flex-col justify-end pb-4 max-[760px]:min-h-0 max-[760px]:gap-3 max-[760px]:pt-2">
        <p class="brand-mark absolute top-[var(--auth-layout-padding)] left-[var(--auth-layout-padding)] m-0 font-display text-xl font-normal italic max-[760px]:static">
          {t("common.brandName")}
        </p>
        <h1 class="m-0 mb-6 max-w-[16ch] font-display text-[length:var(--text-display)] leading-[0.98] font-normal tracking-[var(--tracking-tight)] italic max-[760px]:text-[length:var(--text-title-mobile)]">
          {t("common.signInHeroTitle")}
        </h1>
        <p class="max-w-[36rem] text-lg leading-[var(--leading-body)] text-ink">
          {t("common.signInHeroSubtitle")}
        </p>
      </section>
      <section class="signin-form glass-window flex min-h-0 flex-col justify-center rounded-xl border-glass-border-strong [background-image:var(--glass-sheen)] p-8">
        <form
          class="grid w-full gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            void runSignIn(
              () =>
                kabiroIdentityClient().signIn.email({
                  email: String(form.get("email")),
                  password: String(form.get("password")),
                }),
              t("common.signInFailed"),
              true,
            );
          }}
        >
          <p class="eyebrow">{t("common.signInEyebrow")}</p>
          <h2 class="mt-1 mb-0 font-display text-[length:var(--text-title)] leading-[1.05] font-normal italic">
            {t("common.signIn")}
          </h2>
          <p class="signin-copy m-0 mb-4 leading-[var(--leading-body)] text-ink-muted">
            {t("common.signInCopy")}
          </p>
          <Show when={props.companySignIn && !emergency()}>
            <Button
              variant="primary"
              size="md"
              class="mt-3"
              disabled={pending()}
              onClick={() =>
                void runSignIn(
                  () =>
                    kabiroIdentityClient().signIn.sso({
                      providerId: "company",
                      callbackURL: location.href,
                    }),
                  t("common.signInCompanyFailed"),
                )
              }
            >
              {t(pending() ? "common.signInCompanyOpening" : "common.signInCompanyContinue")}
            </Button>
            <Button
              variant="quiet"
              size="md"
              disabled={pending()}
              onClick={() => setEmergency(true)}
            >
              {t("common.signInEmergencyAdmin")}
            </Button>
          </Show>
          <div hidden={props.companySignIn && !emergency()} class="grid gap-2">
            <label for="email">{t("common.email")}</label>
            <Input id="email" name="email" type="email" autocomplete="email" required />
            <label for="password">{t("common.password")}</label>
            <Input
              id="password"
              name="password"
              type="password"
              autocomplete="current-password"
              required
            />
            <Button type="submit" variant="primary" size="md" class="mt-3" disabled={pending()}>
              {t(pending() ? "common.signingIn" : "common.signIn")}
            </Button>
            <Show when={props.companySignIn && emergency()}>
              <Button
                variant="quiet"
                size="md"
                class="mt-1"
                disabled={pending()}
                onClick={() => {
                  props.setError("");
                  setEmergency(false);
                }}
              >
                {t("common.signInCompanyContinue")}
              </Button>
            </Show>
          </div>
          <Show keyed when={props.error}>
            {(error) => (
              <p
                class="error"
                role="alert"
                ref={(el) =>
                  queueMicrotask(() => {
                    if (el.isConnected) el.scrollIntoView?.({ block: "nearest" });
                  })
                }
              >
                {error}
              </p>
            )}
          </Show>
          <p class="managed-access mt-4 mb-0 border-t border-line-subtle pt-4 text-xs leading-[var(--leading-body)] text-ink-muted">
            {props.companySignIn
              ? t("common.signInManagedEmergencyNotice")
              : t("common.signInManagedAdminNotice")}
          </p>
        </form>
      </section>
    </main>
  );
}
