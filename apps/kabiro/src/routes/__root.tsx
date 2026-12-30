import {
  createRootRoute,
  type ErrorComponentProps,
  useMatches,
  useRouter,
} from "@tanstack/solid-router";
import "@fontsource-variable/inter/wght.css";
import "@fontsource/sansita/latin-400-italic.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import { Kabiro, OpeningFallback } from "../app/desktop/kabiro-entry";
import { isUuid, rootSearchSchema } from "../app/navigation/params";
import { ticketReference } from "../planning/projects/contracts";
import { rpc } from "../platform/rpc/client";
import { createChangeEffect } from "../shared/change-effect";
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
    if (bootstrap.session) void import("../app/desktop/kabiro").catch(() => {});
    return bootstrap;
  },
  staleTime: Number.POSITIVE_INFINITY,
  component: RootShell,
  pendingComponent: () => <OpeningFallback />,
  errorComponent: RootErrorComponent,
});
