import { ClientOnly, useLoaderData, useRouter } from "@tanstack/solid-router";
import {
  createMemo,
  createSignal,
  Errored,
  Loading,
  Match,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import { type DesktopBackgroundKey, defaultDesktopBackgroundKey } from "#domain/interface";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorFor } from "../../shared/command-error";
import type { Bootstrap } from "../bootstrap/contracts";
import { attachSystemLocaleListener, t } from "../i18n/client";
import { Button } from "../ui/button";
import { signOutSession } from "../ui/client";
import { definePanel, tryChunkReload } from "../ui/feedback";
import { attachGlassMotionListener, attachSystemThemeListener } from "../ui/theme";
import { projectIDFromPathname, readCachedDesktopBackground } from "./artworks";

const MAX_BOOT_AUTO_RETRIES = 5;
const loadAuthenticatedKabiro = () => import("./kabiro");
const AuthenticatedKabiro = definePanel(
  async () => (await loadAuthenticatedKabiro()).AuthenticatedKabiro,
);
const SignIn = definePanel(async () => (await import("../../platform/access/sign-in")).SignIn);

function resolveInitialBackground(
  bootstrap: Bootstrap | undefined,
): DesktopBackgroundKey | undefined {
  const projects = bootstrap?.initialProjects?.projects;
  if (!projects?.length) return undefined;
  const targetId = bootstrap?.initialBoard?.projectId;
  return (targetId ? projects.find((p) => p.id === targetId) : projects[0])?.desktopBackgroundKey;
}

export function OpeningFallback(props: {
  background?: DesktopBackgroundKey | undefined;
  cause?: unknown;
  retry?: () => void;
  nextDelayMS?: () => number | undefined;
}) {
  const [showSlowNotice, setShowSlowNotice] = createSignal(false);
  const [autoRetrying, setAutoRetrying] = createSignal(false);
  const [signingOut, setSigningOut] = createSignal(false);
  const [cachedBackground, setCachedBackground] = createSignal<DesktopBackgroundKey | undefined>(
    () => props.background,
  );
  let localAttempts = 0;

  createChangeEffect(
    () => [props.cause, props.retry] as const,
    ([err, retry]) => {
      if (typeof window === "undefined" || err === undefined || !retry) {
        setAutoRetrying(false);
        return;
      }
      console.error("[kabiro] Unhandled UI error:", err);
      if (tryChunkReload(err)) return;
      let delay: number | undefined;
      if (props.nextDelayMS) delay = props.nextDelayMS();
      else if (localAttempts < MAX_BOOT_AUTO_RETRIES) {
        localAttempts += 1;
        delay = 1_500;
      }
      if (delay === undefined) return void setAutoRetrying(false);
      setAutoRetrying(true);
      const retryTimer = setTimeout(retry, delay);
      return () => clearTimeout(retryTimer);
    },
  );

  onSettled(() => {
    if (typeof window === "undefined") return;
    if (!props.background) {
      const stored = readCachedDesktopBackground(projectIDFromPathname(window.location.pathname));
      if (stored) setCachedBackground(stored);
    }
    if (props.cause !== undefined) return;
    const slowTimer = setTimeout(() => setShowSlowNotice(true), 1_400);
    return () => clearTimeout(slowTimer);
  });

  return (
    <main
      class="loading relative isolate grid min-h-screen place-items-center overflow-hidden font-mono text-sm font-medium tracking-[var(--tracking-label)] uppercase"
      data-background={cachedBackground()}
    >
      <h1 class="sr-only">{t("common.brandName")}</h1>
      <Show
        when={props.cause !== undefined}
        fallback={
          <>
            <span class="sr-only" role="status">
              {t("common.openingKabiro")}
            </span>
            <Show when={showSlowNotice()}>
              <span class="glass-chrome relative z-10 rounded-pill px-5 py-3 text-sm font-medium text-ink animate-[glass-materialize_180ms_var(--ease-enter)] motion-reduce:animate-none">
                {t("common.openingKabiro")}
              </span>
            </Show>
          </>
        }
      >
        <div class="loading-error glass-chrome relative z-10 grid max-w-[min(28rem,calc(100vw-var(--space-8)))] justify-items-center gap-3 rounded-lg p-5 text-center font-sans text-md leading-[1.6] font-normal tracking-normal text-ink normal-case [&>p]:m-0">
          <p role="alert">
            {props.cause instanceof Error
              ? plainErrorFor(props.cause)
              : t("common.kabiroOpenError")}
          </p>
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
              onClick={() => {
                if (typeof window === "undefined" || signingOut()) return;
                setSigningOut(true);
                void signOutSession({ reloadOnError: true });
              }}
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
  const bootstrap = useLoaderData({ from: "__root__" });
  const [error, setError] = createSignal("");
  let [bootRetryAttempts, bootBackoffMS, preloadedDesktop] = [0, 1_500, false];
  const authenticated = createMemo(() => {
    const value = bootstrap();
    return value?.session ? { ...value, session: value.session } : undefined;
  });

  onSettled(() => {
    const [stopTheme, stopLocale, stopGlass] = [
      attachSystemThemeListener(),
      attachSystemLocaleListener(),
      attachGlassMotionListener(),
    ];
    if (authenticated() && !preloadedDesktop) {
      preloadedDesktop = true;
      void loadAuthenticatedKabiro();
    }
    return () => {
      stopTheme();
      stopLocale();
      stopGlass();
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
              <ClientOnly
                fallback={<OpeningFallback background={resolveInitialBackground(value())} />}
              >
                <AuthenticatedKabiro {...value()} />
              </ClientOnly>
            )}
          </Match>
        </Switch>
      </Loading>
    </Errored>
  );
}
