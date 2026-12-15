import { ClientOnly, useLoaderData, useLocation, useRouter } from "@tanstack/solid-router";
import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  Loading,
  lazy,
  Match,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import { defaultDesktopBackgroundKey } from "#domain/interface";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { plainErrorFor } from "../../shared/command-error";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { resolvedTheme } from "../ui/theme";
import { projectIDFromPathname, readCachedDesktopBackground } from "./artworks";

const MAX_BOOT_AUTO_RETRIES = 5;

const loadAuthenticatedKabiro = () => import("./kabiro");

const AuthenticatedKabiro = lazy(async () => ({
  default: (await loadAuthenticatedKabiro()).AuthenticatedKabiro,
}));

const SignIn = lazy(async () => ({
  default: (await import("../../platform/access/sign-in")).SignIn,
}));

const MCPAuthorization = lazy(async () => {
  const { MCPAuthorization: Component, mcpAuthorizationQuery } = await import(
    "../../integrations/mcp/authorization"
  );
  return {
    default: (props: { href: string; userName: string }) => {
      const query = mcpAuthorizationQuery(props.href);
      return query ? <Component query={query} userName={props.userName} /> : null;
    },
  };
});

function isMCPAuthorizationURL(url: string): boolean {
  const parsed = new URL(url, "https://kabiro.invalid");
  return (
    Boolean(parsed.searchParams.get("client_id")?.startsWith("kabiro-mcp-")) &&
    parsed.searchParams.has("sig")
  );
}

const CHUNK_RELOAD_PATTERN =
  /failed to fetch dynamically imported module|importing a module script failed|updating|new version|server function/i;

function tryChunkReload(err: unknown): boolean {
  if (typeof window === "undefined") return false;
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (!CHUNK_RELOAD_PATTERN.test(text)) return false;
  try {
    const key = "kabiro:chunk-reload";
    const last = Number(window.sessionStorage.getItem(key) ?? "0");
    if (Date.now() - last > 15_000) {
      window.sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
      return true;
    }
  } catch {
    // Fall back to timed retry if sessionStorage is unavailable.
  }
  return false;
}

export function OpeningFallback(props: {
  cause?: () => unknown;
  retry?: () => void;
  nextDelayMS?: () => number | undefined;
}) {
  const [showSlowNotice, setShowSlowNotice] = createSignal(false);
  const [autoRetrying, setAutoRetrying] = createSignal(false);
  const [signingOut, setSigningOut] = createSignal(false);
  if (!props.cause) {
    onSettled(() => {
      if (typeof window === "undefined") return;
      const slowTimer = setTimeout(() => setShowSlowNotice(true), 1_400);
      return () => clearTimeout(slowTimer);
    });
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
    let localAttempts = 0;
    const nextFallbackDelay = (): number | undefined => {
      if (props.nextDelayMS) return props.nextDelayMS();
      if (localAttempts >= MAX_BOOT_AUTO_RETRIES) return undefined;
      localAttempts += 1;
      return 1_500;
    };
    createEffect(cause, (err) => {
      if (typeof window === "undefined") return;
      console.error("[kabiro] Unhandled UI error:", err);
      if (tryChunkReload(err)) return;
      const delay = nextFallbackDelay();
      if (delay === undefined) {
        setAutoRetrying(false);
        return;
      }
      setAutoRetrying(true);
      const timer = setTimeout(retry, delay);
      return () => clearTimeout(timer);
    });
  }
  async function handleSignOut() {
    if (typeof window === "undefined" || signingOut()) return;
    setSigningOut(true);
    try {
      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
    } catch {
      // Reload even if sign-out fails so the user is not trapped on the error screen.
    }
    window.location.reload();
  }
  const [cachedBackground, setCachedBackground] = createSignal(defaultDesktopBackgroundKey);
  onSettled(() => {
    if (typeof window === "undefined") return;
    const stored = readCachedDesktopBackground(projectIDFromPathname(window.location.pathname));
    if (stored) setCachedBackground(stored);
  });
  return (
    <main
      class="loading relative isolate grid min-h-screen place-items-center overflow-hidden font-mono text-sm font-medium tracking-[var(--tracking-label)] uppercase"
      data-background={cachedBackground()}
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
          <Show when={autoRetrying()}>
            <p role="status">{t("common.reconnectingAutomatically")}</p>
          </Show>
          <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
            <Button
              variant="primary"
              size="md"
              onClick={() => {
                if (typeof window !== "undefined") window.location.reload();
              }}
            >
              {t("common.reloadPage")}
            </Button>
            <Button
              variant="quiet"
              size="md"
              disabled={signingOut()}
              onClick={() => void handleSignOut()}
            >
              {t("common.signOut")}
            </Button>
          </div>
        </div>
      </Show>
    </main>
  );
}

export function Kabiro() {
  const router = useRouter();
  const location = useLocation();
  const bootstrap = useLoaderData({ from: "__root__" });
  const authorizationHref = createMemo(() => {
    const href = location().href;
    return isMCPAuthorizationURL(href) ? href : undefined;
  });

  onSettled(() => {
    if (typeof window === "undefined") return;
    resolvedTheme();
  });

  const [error, setError] = createSignal("");
  let bootRetryAttempts = 0;
  let bootBackoffMS = 1_500;
  const nextBootDelay = (): number | undefined => {
    if (bootRetryAttempts >= MAX_BOOT_AUTO_RETRIES) return undefined;
    bootRetryAttempts += 1;
    const delay = bootBackoffMS;
    bootBackoffMS = Math.min(bootBackoffMS * 2, 10_000);
    return delay;
  };
  let preloadedDesktop = false;
  const authenticated = createMemo(() => {
    const value = bootstrap();
    if (!value?.session) return undefined;
    if (typeof window !== "undefined" && !preloadedDesktop && !authorizationHref()) {
      preloadedDesktop = true;
      void loadAuthenticatedKabiro();
    }
    return { ...value, session: value.session };
  });
  return (
    <Errored
      fallback={(cause, retry) => (
        <OpeningFallback
          cause={cause}
          retry={() => {
            retry();
            void router.invalidate();
          }}
          nextDelayMS={nextBootDelay}
        />
      )}
    >
      <Loading fallback={<OpeningFallback />}>
        <Switch>
          <Match when={!bootstrap()?.session}>
            <SignIn
              companySignIn={bootstrap()?.identity.companySignIn ?? false}
              error={error()}
              setError={setError}
              background={defaultDesktopBackgroundKey}
            />
          </Match>
          <Match when={authenticated()}>
            {(value) => (
              <Show
                when={authorizationHref()}
                fallback={
                  <ClientOnly fallback={<OpeningFallback />}>
                    <AuthenticatedKabiro
                      session={value().session}
                      identity={value().identity}
                      forgeOrigins={value().forgeOrigins}
                      modelRelayConfigured={value().modelRelayConfigured}
                      attachmentLimits={value().attachmentLimits}
                      initialProjects={value().initialProjects}
                      initialBoard={value().initialBoard}
                    />
                  </ClientOnly>
                }
              >
                {(href) => <MCPAuthorization href={href()} userName={value().session.user.name} />}
              </Show>
            )}
          </Match>
        </Switch>
      </Loading>
    </Errored>
  );
}
