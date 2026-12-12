import type { JSX } from "@solidjs/web";
import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/solid-router";
import "@fontsource-variable/inter/wght.css";
import "@fontsource/sansita/latin-400-italic.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import { Kabiro } from "../app/desktop/kabiro-entry";
import { PREPAINT_LOCALE_SCRIPT } from "../app/i18n/client";
import { KabiroNavigationProvider } from "../app/navigation/router";
import { PREPAINT_THEME_SCRIPT } from "../app/ui/theme";
import "../app/styles/tokens.css";
import "../app/styles/style.css";

export const Route = createRootRoute({
  ssr: false,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1.0, viewport-fit=cover" },
      { title: "Kabiro" },
      { name: "theme-color", content: "#f7f5ef" },
    ],
    links: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
  }),
  component: () => (
    <>
      <KabiroNavigationProvider>
        <Kabiro />
      </KabiroNavigationProvider>
      <Outlet />
    </>
  ),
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
        {props.children}
        <Scripts />
      </body>
    </html>
  );
}
