import { ClientOnly, useLoaderData, useLocation, useRouter } from "@tanstack/solid-router";
import {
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
import { attachSystemLocaleListener, t } from "../i18n/client";
import { Button } from "../ui/button";
import { definePanel } from "../ui/feedback";
import { attachSystemThemeListener } from "../ui/theme";
import { projectIDFromPathname, readCachedDesktopBackground } from "./artworks";

const MAX_BOOT_AUTO_RETRIES = 5;
const loadAuthenticatedKabiro = () => import("./kabiro");
const AuthenticatedKabiro = definePanel(
  async () => (await loadAuthenticatedKabiro()).AuthenticatedKabiro,
);
const SignIn = definePanel(async () => (await import("../../platform/access/sign-in")).SignIn);
const MCPAuthorization = lazy(async () => {
  const { MCPAuthorization: Component, mcpAuthorizationQuery } = await import(
    "../../integrations/mcp/authorization"
  );
  return {
    default: (props: { href: string; userName: string }) => (
      <Show when={mcpAuthorizationQuery(props.href)}>
        {(query) => <Component query={query()} userName={props.userName} />}
      </Show>
    ),
  };
});

const isMCPAuthorizationURL = (url: string): boolean => {
  const parsed = new URL(url, "https://kabiro.invalid");
  return (
    Boolean(parsed.searchParams.get("client_id")?.startsWith("kabiro-mcp-")) &&
    parsed.searchParams.has("sig")
  );
};

const CHUNK_RELOAD_PATTERN =
  /failed to fetch dynamically imported module|importing a module script failed|updating|new version|server function/i;

function tryChunkReload(err: unknown): boolean {
  if (typeof window === "undefined") return false;
  if (!CHUNK_RELOAD_PATTERN.test(err instanceof Error ? err.message : String(err ?? "")))
    return false;
  try {
    const key = "kabiro:chunk-reload";
    if (Date.now() - Number(window.sessionStorage.getItem(key) ?? "0") > 15_000) {
      window.sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
      return true;
    }
  } catch {
    /* Fall back to timed retry if sessionStorage is unavailable. */
  }
  return false;
}

function BootRetryScheduler(props: {
  err: unknown;
  retry: () => void;
  nextDelay: () => number | undefined;
  onAutoRetrying: (active: boolean) => void;
}) {
  onSettled(() => {
    if (typeof window === "undefined") return;
    console.error("[kabiro] Unhandled UI error:", props.err);
    if (tryChunkReload(props.err)) return;
    const delay = props.nextDelay();
    if (delay === undefined) return void props.onAutoRetrying(false);
    props.onAutoRetrying(true);
    const timer = setTimeout(props.retry, delay);
    return () => clearTimeout(timer);
  });
  return null;
}

export function OpeningFallback(props: {
  cause?: unknown;
  retry?: () => void;
  nextDelayMS?: () => number | undefined;
}) {
  const [showSlowNotice, setShowSlowNotice] = createSignal(false);
  const [autoRetrying, setAutoRetrying] = createSignal(false);
  const [signingOut, setSigningOut] = createSignal(false);
  const [cachedBackground, setCachedBackground] = createSignal(defaultDesktopBackgroundKey);
  let localAttempts = 0;

  onSettled(() => {
    if (typeof window === "undefined") return;
    const stored = readCachedDesktopBackground(projectIDFromPathname(window.location.pathname));
    if (stored) setCachedBackground(stored);
    if (props.cause !== undefined) return;
    const slowTimer = setTimeout(() => setShowSlowNotice(true), 1_400);
    return () => clearTimeout(slowTimer);
  });

  const nextFallbackDelay = (): number | undefined => {
    if (props.nextDelayMS) return props.nextDelayMS();
    if (localAttempts >= MAX_BOOT_AUTO_RETRIES) return undefined;
    localAttempts += 1;
    return 1_500;
  };
  const message = () => {
    const err = props.cause;
    return err instanceof Error ? plainErrorFor(err) : t("common.kabiroOpenError");
  };

  async function handleSignOut() {
    if (typeof window === "undefined" || signingOut()) return;
    setSigningOut(true);
    try {
      await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
    } catch {
      /* Reload even if sign-out fails. */
    }
    window.location.reload();
  }

  return (
    <main
      class="loading relative isolate grid min-h-screen place-items-center overflow-hidden font-mono text-sm font-medium tracking-[var(--tracking-label)] uppercase"
      data-background={cachedBackground()}
    >
      <Show
        when={
          props.cause !== undefined && props.retry
            ? { err: props.cause, retry: props.retry }
            : undefined
        }
        keyed
      >
        {(item) => (
          <BootRetryScheduler
            err={item.err}
            retry={item.retry}
            nextDelay={nextFallbackDelay}
            onAutoRetrying={setAutoRetrying}
          />
        )}
      </Show>
      <h1 class="sr-only">{t("common.brandName")}</h1>
      <Show
        when={props.cause !== undefined}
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
          <p role="alert">{message()}</p>
          <Show when={autoRetrying()}>
            <p role="status">{t("common.reconnectingAutomatically")}</p>
          </Show>
          <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
            <Button
              variant="primary"
              size="md"
              onClick={() => typeof window !== "undefined" && window.location.reload()}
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
  const [error, setError] = createSignal("");
  let bootRetryAttempts = 0;
  let bootBackoffMS = 1_500;
  let preloadedDesktop = false;
  const authenticated = createMemo(() => {
    const value = bootstrap();
    return value?.session ? { ...value, session: value.session } : undefined;
  });

  onSettled(() => {
    const stopTheme = attachSystemThemeListener();
    const stopLocale = attachSystemLocaleListener();
    if (authenticated() && !preloadedDesktop && !authorizationHref()) {
      preloadedDesktop = true;
      void loadAuthenticatedKabiro();
    }
    return () => {
      stopTheme();
      stopLocale();
    };
  });

  return (
    <Errored
      fallback={(cause, retry) => (
        <OpeningFallback
          cause={cause()}
          retry={() => {
            retry();
            void router.invalidate();
          }}
          nextDelayMS={() => {
            if (bootRetryAttempts >= MAX_BOOT_AUTO_RETRIES) return undefined;
            bootRetryAttempts += 1;
            const delay = bootBackoffMS;
            bootBackoffMS = Math.min(bootBackoffMS * 2, 10_000);
            return delay;
          }}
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
