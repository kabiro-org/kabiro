import type { JSX } from "@solidjs/web";
import {
  createRootRoute,
  type ErrorComponentProps,
  HeadContent,
  Link,
  Scripts,
  useRouter,
} from "@tanstack/solid-router";
import { Loading } from "solid-js";
import { applicationBase } from "../base.ts";
import { SessionErrorView } from "../web.tsx";
import "../web.css";

export function RouteError(
  props: ErrorComponentProps & { title?: string; message?: string | null },
) {
  const router = useRouter();
  return (
    <main>
      <SessionErrorView
        error={props.error}
        title={props.title}
        message={props.message}
        onRetry={() => {
          props.reset();
          void router.invalidate();
        }}
      />
    </main>
  );
}

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Kabiro Starter" },
    ],
  }),
  shellComponent: (props: { children: JSX.Element }) => (
    <html lang="en">
      <head>
        <base href={`${applicationBase()}/`} />
        <HeadContent />
      </head>
      <body>
        <Loading fallback={<p role="status">Loading…</p>}>{props.children}</Loading>
        <Scripts />
      </body>
    </html>
  ),
  notFoundComponent: () => (
    <main>
      <section>
        <h1>Page not found</h1>
        <Link to="/">Go home</Link>
      </section>
    </main>
  ),
  errorComponent: (props: ErrorComponentProps) => (
    <RouteError {...props} title="Could not load this page" message={null} />
  ),
});
