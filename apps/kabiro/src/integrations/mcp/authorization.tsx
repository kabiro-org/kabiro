import { useServerFn } from "@tanstack/solid-start";
import { createSignal, Errored, Loading, Show } from "solid-js";
import { defaultDesktopBackgroundKey } from "#domain/interface";
import { t, tRich } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { getMCPAuthorization } from "../../platform/server-functions/platform";
import { kabiroIdentityClient } from "../../shared/auth-client";
import { plainErrorFor } from "../../shared/command-error";

export function mcpAuthorizationQuery(url: string) {
  const parsed = new URL(url, "https://kabiro.invalid");
  return parsed.searchParams.get("client_id")?.startsWith("kabiro-mcp-") &&
    parsed.searchParams.has("sig")
    ? parsed.search.slice(1)
    : undefined;
}

export function MCPAuthorization(props: { query: string; userName: string }) {
  const fetchAuthorization = useServerFn(getMCPAuthorization);
  const detailsRead = createAsyncRead({
    fetch: (signal) => fetchAuthorization({ signal, data: { query: props.query } }),
  });
  const details = detailsRead.value;
  const [work, setWork] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  async function decide(accept: boolean) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      const result = await kabiroIdentityClient().oauth2.consent({
        accept,
        scope: details()
          ?.scopes.filter((scope) => work() || scope !== "kabiro:work")
          .join(" "),
        oauth_query: props.query,
      });
      if (result.error) throw new Error(t("settingsOps.mcpAuthConfirmError"));
      const data = result.data;
      if (!data || !("url" in data) || typeof data.url !== "string")
        throw new Error(t("settingsOps.mcpAuthMissingRedirect"));
      window.location.assign(data.url);
    } catch (cause) {
      setError(cause ? plainErrorFor(cause) : t("settingsOps.mcpAuthGenericError"));
      setBusy(false);
    }
  }
  return (
    <main
      class="signin relative isolate grid min-h-screen grid-cols-[minmax(0,1fr)_minmax(320px,440px)] items-end gap-[var(--auth-layout-gap)] overflow-hidden p-[var(--auth-layout-padding)] max-[760px]:grid-cols-1 max-[760px]:items-center max-[760px]:gap-6 max-[760px]:overflow-auto"
      data-background={defaultDesktopBackgroundKey}
      aria-labelledby="mcp-authorization-title"
    >
      <section class="signin-brand flex min-h-[70vh] flex-col justify-end pb-4 max-[760px]:min-h-[42vh]">
        <p class="brand-mark absolute top-[clamp(28px,5vw,72px)] left-[clamp(28px,5vw,72px)] m-0 font-display text-xl font-normal italic">
          Kabiro
        </p>
        <h1
          id="mcp-authorization-title"
          class="m-0 mb-6 max-w-[11ch] font-display text-[length:var(--text-display)] leading-[0.95] font-normal tracking-[var(--tracking-tight)] italic max-[760px]:text-[length:var(--text-title-mobile)]"
        >
          {t("settingsOps.mcpAuthHeroTitle")}
        </h1>
        <p class="m-0 max-w-[36rem] text-lg leading-[1.6] text-ink">
          {t("settingsOps.mcpAuthHeroDesc")}
        </p>
      </section>
      <section class="signin-form glass-window flex min-h-0 flex-col justify-center rounded-xl border-glass-border-strong [background-image:var(--glass-sheen)] p-8">
        <form
          class="grid w-full gap-3 [&_p]:m-0"
          onSubmit={(event) => {
            event.preventDefault();
            void decide(true);
          }}
        >
          <h2 class="mt-1 mb-0 font-display text-[length:var(--text-title)] leading-[1.05] font-normal italic">
            {t("settingsOps.mcpAuthFormTitle")}
          </h2>
          <p class="text-sm text-ink-muted">
            {t("settingsOps.mcpAuthSignedInAs", { user: props.userName })}
          </p>
          <Errored
            fallback={(cause, reset) => (
              <div class="grid gap-3">
                <p role="alert" class="text-sm text-danger">
                  {plainErrorFor(cause())}
                </p>
                <div class="control-actions">
                  <button
                    type="button"
                    class="quiet-button"
                    onClick={() => {
                      detailsRead.reload();
                      reset();
                    }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              </div>
            )}
          >
            <Loading fallback={<p role="status">{t("settingsOps.mcpAuthLoading")}</p>}>
              <Show when={details()}>
                {(request) => (
                  <>
                    <p class="text-sm leading-[var(--leading-body)] text-ink">
                      {tRich("settingsOps.mcpAuthRequesting", {
                        name: <strong>{request().name}</strong>,
                      })}
                    </p>
                    <p class="text-sm leading-[var(--leading-body)] text-ink-muted">
                      {t("settingsOps.mcpAuthReadAccessDesc")}
                    </p>
                    <Show when={request().scopes.includes("kabiro:work")}>
                      <label class="control-check text-sm leading-[var(--leading-body)]">
                        <Checkbox
                          checked={work()}
                          disabled={busy()}
                          onCheckedChange={(checked) => setWork(checked === true)}
                        />
                        {t("settingsOps.mcpAuthAllowDevTools")}
                      </label>
                    </Show>
                    <p class="text-xs leading-[var(--leading-body)] text-ink-muted">
                      {t("settingsOps.mcpAuthNoSessionTransfer")}
                    </p>
                    <Show when={error()}>
                      <p role="alert" class="text-sm text-danger">
                        {error()}
                      </p>
                    </Show>
                    <div class="control-actions">
                      <button
                        type="button"
                        class="quiet-button"
                        disabled={busy()}
                        onClick={() => void decide(false)}
                      >
                        {t("common.cancel")}
                      </button>
                      <button type="submit" class="primary-button" disabled={busy()}>
                        {busy() ? t("common.connecting") : t("settingsOps.mcpAuthConnectBtn")}
                      </button>
                    </div>
                  </>
                )}
              </Show>
            </Loading>
          </Errored>
        </form>
      </section>
    </main>
  );
}
