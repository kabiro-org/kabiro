import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  Loading,
  lazy,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { defaultDesktopBackgroundKey } from "#domain/interface/background";
import { SignIn } from "../../platform/access/sign-in";
import { loadBootstrap } from "../bootstrap/client";
import { plainErrorFor } from "../../shared/command-error";
import { projectIDFromPathname, readCachedDesktopBackground } from "./background-cache";
import { t } from "../i18n/client";
import { MCPAuthorization, mcpAuthorizationQuery } from "../../integrations/mcp/authorization";
import { resolvedTheme } from "../ui/theme";
import { installGlassMotion } from "../ui/glass-motion";

const AuthenticatedKabiro = lazy(async () => ({
  default: (await import("./kabiro")).AuthenticatedKabiro,
}));

function OpeningFallback(props: {
  cause?: () => unknown;
  retry?: () => void;
  nextDelayMS?: () => number;
}) {
  const [showSlowNotice, setShowSlowNotice] = createSignal(false);
  if (!props.cause) {
    const slowTimer = setTimeout(() => setShowSlowNotice(true), 1_400);
    onCleanup(() => clearTimeout(slowTimer));
  }
  const message = props.cause
    ? () => {
        const err = props.cause?.();
        return err instanceof Error ? plainErrorFor(err) : t("common.kabiroOpenError");
      }
    : undefined;
  if (props.cause && props.retry) {
    const cause = props.cause;
    const retry = props.retry;
    createEffect(
      () => cause(),
      (err) => {
        console.error("[kabiro] Unhandled UI error:", err);
        const text = err instanceof Error ? err.message : String(err ?? "");
        if (
          /failed to fetch dynamically imported module|importing a module script failed|updating|new version|server function/i.test(
            text,
          )
        ) {
          try {
            const key = "kabiro:chunk-reload";
            const last = Number(window.sessionStorage.getItem(key) ?? "0");
            if (Date.now() - last > 15_000) {
              window.sessionStorage.setItem(key, String(Date.now()));
              window.location.reload();
              return;
            }
          } catch {
            // Fall back to timed retry if sessionStorage is unavailable.
          }
        }
        const delay = props.nextDelayMS ? props.nextDelayMS() : 1_500;
        const timer = setTimeout(retry, delay);
        return () => clearTimeout(timer);
      },
    );
  }
  const cachedBackground =
    readCachedDesktopBackground(projectIDFromPathname(window.location.pathname)) ??
    defaultDesktopBackgroundKey;
  return (
    <main
      class="loading relative isolate grid min-h-screen place-items-center overflow-hidden font-mono text-sm font-medium tracking-[var(--tracking-label)] uppercase"
      data-background={cachedBackground}
    >
      <h1 class="sr-only">{t("common.brandName")}</h1>
      <Show
        when={message}
        fallback={
          <>
            <span class="sr-only" role="status">
              {t("common.openingKabiro")}
            </span>
            <Show when={showSlowNotice()}>
              <span class="glass-chrome relative z-10 rounded-pill px-5 py-3 text-sm font-medium text-ink animate-[glass-materialize_180ms_var(--ease-enter)]">
                {t("common.openingKabiro")}
              </span>
            </Show>
          </>
        }
      >
        <div class="loading-error glass-chrome relative z-10 grid max-w-[min(28rem,calc(100vw-var(--space-8)))] justify-items-center gap-3 rounded-lg p-5 text-center font-sans text-md leading-[1.6] font-normal tracking-normal text-ink normal-case [&>p]:m-0">
          <p role="alert">{message?.()}</p>
          <p role="status">{t("common.reconnectingAutomatically")}</p>
        </div>
      </Show>
    </main>
  );
}

export function Kabiro() {
  resolvedTheme();
  onCleanup(installGlassMotion());
  const authorization = mcpAuthorizationQuery(window.location.href);
  const bootstrap = createMemo(() => loadBootstrap());
  const [error, setError] = createSignal("");
  let bootBackoffMS = 1_500;
  const nextBootDelay = () => {
    const delay = bootBackoffMS;
    bootBackoffMS = Math.min(bootBackoffMS * 2, 10_000);
    return delay;
  };
  const authenticated = () => {
    const value = bootstrap();
    return value?.session ? { ...value, session: value.session } : undefined;
  };
  return (
    <Errored
      fallback={(cause, retry) => (
        <OpeningFallback cause={cause} retry={retry} nextDelayMS={nextBootDelay} />
      )}
    >
      <Loading fallback={<OpeningFallback />}>
        <Switch>
          <Match when={!bootstrap()?.session}>
            <SignIn
              companySignIn={bootstrap()?.identity.companySignIn ?? false}
              error={error()}
              setError={setError}
              background={
                bootstrap()?.uiPreference.desktopBackgroundKey ?? defaultDesktopBackgroundKey
              }
            />
          </Match>
          <Match when={authenticated()}>
            {(value) =>
              authorization ? (
                <MCPAuthorization query={authorization} userName={value().session.user.name} />
              ) : (
                <AuthenticatedKabiro {...value()} />
              )
            }
          </Match>
        </Switch>
      </Loading>
    </Errored>
  );
}
