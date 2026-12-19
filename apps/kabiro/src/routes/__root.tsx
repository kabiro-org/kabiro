import type { JSX } from "@solidjs/web";
import {
  createRootRouteWithContext,
  type ErrorComponentProps,
  HeadContent,
  Outlet,
  Scripts,
  useRouter,
} from "@tanstack/solid-router";
import { Loading } from "solid-js";
import "@fontsource-variable/inter/wght.css";
import "@fontsource/sansita/latin-400-italic.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import { Kabiro, OpeningFallback } from "../app/desktop/kabiro-entry";
import { PREPAINT_LOCALE_SCRIPT } from "../app/i18n/client";
import { seedBootstrapPlanningCache } from "../app/realtime/planning-queries";
import type { LiveQueryCache } from "../app/realtime/cache";
import { PREPAINT_THEME_SCRIPT } from "../app/ui/theme";
import { getBootstrap } from "../platform/server-functions/platform";
import "../app/styles/tokens.css";
import "../app/styles/style.css";

export interface KabiroRouterContext {
  readonly queryCache: LiveQueryCache;
  sessionUserId: string | undefined;
}

function RootComponent() {
  return (
    <>
      <Kabiro />
      <Outlet />
    </>
  );
}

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

export const Route = createRootRouteWithContext<KabiroRouterContext>()({
  loader: async ({ context, location }) => {
    const bootstrap = await getBootstrap({ data: { pathname: location.pathname } });
    context.sessionUserId = bootstrap.session?.user.id;
    if (bootstrap.session) {
      seedBootstrapPlanningCache(
        context.queryCache,
        bootstrap.session.user.id,
        bootstrap.initialProjects,
        bootstrap.initialBoard,
      );
    }
    return bootstrap;
  },
  staleTime: 30_000,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1.0, viewport-fit=cover" },
      { title: "Kabiro" },
      { name: "theme-color", content: "#f7f5ef" },
    ],
    links: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
  }),
  component: RootComponent,
  pendingComponent: () => <OpeningFallback />,
  errorComponent: RootErrorComponent,
  shellComponent: Document,
});

const PREPAINT_BACKGROUND_SCRIPT = `(function(){try{var p=/^\\/projects\\/([^/]+)/.exec(location.pathname);var id=p&&p[1]?decodeURIComponent(p[1]):"";var k=(id&&localStorage.getItem("kabiro:bg:project:"+id))||localStorage.getItem("kabiro:bg:last");if(k&&/^[a-z-]+$/.test(k))document.documentElement.dataset.background=k;}catch(e){}})();`;

function Document(props: { children: JSX.Element }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
        <script innerHTML={PREPAINT_LOCALE_SCRIPT} />
        <script innerHTML={PREPAINT_BACKGROUND_SCRIPT} />
        <script innerHTML={PREPAINT_THEME_SCRIPT} />
      </head>
      <body>
        <Loading fallback={<OpeningFallback />}>{props.children}</Loading>
        <Scripts />
      </body>
    </html>
  );
}
