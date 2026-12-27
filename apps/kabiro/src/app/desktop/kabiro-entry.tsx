import { useLoaderData, useMatches, useRouter } from "@tanstack/solid-router";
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
import { defaultDesktopBackgroundKey } from "#domain/interface";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorFor } from "../../shared/command-error";
import { attachSystemLocaleListener, t } from "../i18n/client";
import { ideSearchSchema, parseProjectIDFromPath } from "../navigation/params";
import { Button } from "../ui/button";
import { signOutSession } from "../ui/client";
import { definePanel, tryChunkReload } from "../ui/feedback";
import { attachSystemThemeListener, readCachedDesktopBackground } from "../ui/theme";

const MAX_BOOT_AUTO_RETRIES = 5;
const AuthenticatedKabiro = definePanel(async () => (await import("./kabiro")).AuthenticatedKabiro);
const StandaloneIDEShell = definePanel(
  async () => (await import("../../coding/workspace/standalone-ide-shell")).StandaloneIDEShell,
);
const SignIn = definePanel(async () => (await import("../../platform/access/sign-in")).SignIn);

export function OpeningFallback(props: {
  cause?: unknown;
  retry?: () => void;
  nextDelayMS?: () => number | undefined;
}) {
  const [showSlowNotice, setShowSlowNotice] = createSignal(false);
  const [autoRetrying, setAutoRetrying] = createSignal(false);
  const [signingOut, setSigningOut] = createSignal(false);
  let localAttempts = 0;

  createChangeEffect(
    () => [props.cause, props.retry] as const,
    ([err, retry]) => {
      if (err === undefined || !retry) return void setAutoRetrying(false);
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
      const timer = setTimeout(retry, delay);
      return () => clearTimeout(timer);
    },
  );
  createChangeEffect(
    () => props.cause !== undefined,
    (hasCause) => {
      if (hasCause) return void setShowSlowNotice(false);
      const timer = setTimeout(() => setShowSlowNotice(true), 1_400);
      return () => clearTimeout(timer);
    },
  );

  return (
    <main
      class="loading relative isolate grid min-h-screen place-items-center overflow-hidden font-mono text-sm font-medium tracking-[var(--tracking-label)] uppercase"
      data-background={readCachedDesktopBackground(
        parseProjectIDFromPath(window.location.pathname),
      )}
    >
      <h1 class="sr-only">{t("common.brandName")}</h1>
      <Show
        when={props.cause !== undefined}
        fallback={
          <>
            <span class="sr-only" role="status">
              {t("common.openingKabiro")}
            </span>
            {showSlowNotice() && (
              <span class="glass-chrome relative z-10 rounded-pill px-5 py-3 text-sm font-medium text-ink animate-[glass-materialize_180ms_var(--ease-enter)] motion-reduce:animate-none">
                {t("common.openingKabiro")}
              </span>
            )}
          </>
        }
      >
        <div class="loading-error glass-chrome relative z-10 grid max-w-[min(28rem,calc(100vw-var(--space-8)))] justify-items-center gap-3 rounded-lg p-5 text-center font-sans text-md leading-[1.6] font-normal tracking-normal text-ink normal-case [&>p]:m-0">
          <p role="alert">
            {props.cause instanceof Error
              ? plainErrorFor(props.cause)
              : t("common.kabiroOpenError")}
          </p>
          {autoRetrying() && <p role="status">{t("common.reconnectingAutomatically")}</p>}
          <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
            <Button variant="primary" size="md" onClick={() => window.location.reload()}>
              {t("common.reloadPage")}
            </Button>
            <Button
              variant="quiet"
              size="md"
              disabled={signingOut()}
              onClick={() => {
                if (signingOut()) return;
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
  const [router, matches, bootstrap] = [
    useRouter(),
    useMatches(),
    useLoaderData({ from: "__root__" }),
  ];
  const [error, setError] = createSignal("");
  let [bootRetries, bootBackoff] = [0, 1_500];
  const authenticated = createMemo(() => {
    const value = bootstrap();
    return value?.session ? { ...value, session: value.session } : undefined;
  });
  const standaloneIde = createMemo(() => {
    const leaf = matches().at(-1);
    const projectID =
      (leaf?.staticData as { view?: string } | undefined)?.view === "ide"
        ? (leaf?.params as { projectId?: string } | undefined)?.projectId
        : undefined;
    if (!projectID) return undefined;
    const search = ideSearchSchema.parse(leaf?.search);
    return { projectID, workspace: search.workspace, file: search.file };
  });

  onSettled(() => {
    const stops = [attachSystemThemeListener(), attachSystemLocaleListener()];
    return () => {
      for (const stop of stops) stop();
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
            if (bootRetries >= MAX_BOOT_AUTO_RETRIES) return undefined;
            bootRetries += 1;
            const delay = bootBackoff;
            bootBackoff = Math.min(bootBackoff * 2, 10_000);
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
          <Match when={authenticated() && standaloneIde()}>
            {() => {
              const auth = () => authenticated() as NonNullable<ReturnType<typeof authenticated>>;
              const ide = () => standaloneIde() as NonNullable<ReturnType<typeof standaloneIde>>;
              return (
                <StandaloneIDEShell
                  projectID={ide().projectID}
                  project={auth().initialProjects?.projects.find((p) => p.id === ide().projectID)}
                  initialWorkspaceID={ide().workspace}
                  initialFile={ide().file}
                  allowed={
                    auth().session.systemManager ||
                    Boolean(
                      auth().initialProjects?.memberships.some(
                        (m) => m.projectId === ide().projectID && m.role === "developer",
                      ),
                    )
                  }
                />
              );
            }}
          </Match>
          <Match when={authenticated()}>{(value) => <AuthenticatedKabiro {...value()} />}</Match>
        </Switch>
      </Loading>
    </Errored>
  );
}
