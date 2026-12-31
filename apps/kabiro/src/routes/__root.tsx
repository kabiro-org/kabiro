import {
  createRootRoute,
  type ErrorComponentProps,
  useMatches,
  useRouter,
} from "@tanstack/solid-router";
import { onSettled } from "solid-js";
import "@fontsource-variable/inter/wght.css";
import "@fontsource/sansita/latin-400-italic.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import { Kabiro, OpeningFallback } from "../app/desktop/kabiro-entry";
import { t } from "../app/i18n/client";
import { isUuid, rootSearchSchema, ticketReference } from "../app/navigation/params";
import { initPwaRuntime, resolveKabiroProtocolPath } from "../app/ui/pwa";
import { notify } from "../app/ui/toast";
import { rpc } from "../platform/rpc/client";
import { createChangeEffect } from "../shared/change-effect";
import { setPreviewDomain } from "../shared/runtime-origins";
import "../app/styles/tokens.css";
import "../app/styles/style.css";

const VIEW_TITLES: Record<string, string> = {
  knowledge: "Wiki",
  system: "System",
  ide: "IDE",
  settings: "Settings",
  trash: "Trash",
};

function RootErrorComponent(props: ErrorComponentProps) {
  const router = useRouter();
  return (
    <OpeningFallback
      cause={props.error}
      retry={() => {
        props.reset?.();
        void router.invalidate();
      }}
    />
  );
}

function RootShell() {
  const matches = useMatches();
  const router = useRouter();
  onSettled(() => {
    const rawOpen = new URLSearchParams(window.location.search).get("open");
    if (rawOpen) {
      const target = resolveKabiroProtocolPath(rawOpen);
      if (target) void router.navigate({ href: target, replace: true });
    }
    return initPwaRuntime({
      onNavigate: (path) => {
        void router.navigate({ href: path });
      },
      onUpdateAvailable: (applyUpdate) => {
        notify.info(t("desktop.pwaUpdateTitle"), {
          id: "kabiro:pwa:update",
          description: t("desktop.pwaUpdateBody"),
          duration: 0,
          dismissible: true,
          action: {
            label: t("desktop.pwaUpdateAction"),
            onAction: applyUpdate,
          },
          meta: { icon: "refresh", role: "status" },
        });
      },
    });
  });
  createChangeEffect(
    () => {
      for (let i = matches().length - 1; i >= 0; i--) {
        const m = matches()[i];
        const view = (m?.staticData as { view?: string } | undefined)?.view;
        if (view === "ticket") {
          const tid = (m?.params as { ticketId?: string } | undefined)?.ticketId;
          return `${isUuid(tid) ? ticketReference(tid) : "Ticket"} · Kabiro`;
        }
        if (view && VIEW_TITLES[view]) return `${VIEW_TITLES[view]} · Kabiro`;
      }
      return "Kabiro";
    },
    (title) => {
      document.title = title;
    },
  );
  return <Kabiro />;
}

export const Route = createRootRoute({
  validateSearch: (search) => rootSearchSchema.parse(search),
  loader: async ({ location }) => {
    const bootstrap = await rpc.getBootstrap({ pathname: location.pathname });
    setPreviewDomain(bootstrap.previewDomain);
    if (bootstrap.session && !/^\/projects\/[^/]+\/(?:ide|preview)(?:\/|$)/.test(location.pathname))
      void import("../app/desktop/kabiro").catch(() => {});
    return bootstrap;
  },
  staleTime: Number.POSITIVE_INFINITY,
  component: RootShell,
  pendingComponent: () => <OpeningFallback />,
  errorComponent: RootErrorComponent,
});
