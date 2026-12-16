# Starter App Conventions (Solid 2.0 + TanStack Solid Start)

## Solid 2.0 Reactivity & UI

- Import DOM/SSR helpers (`hydrate`, `isServer`, `markSafeError`, `Portal`, `dynamic`) from `@solidjs/web` and core/store APIs from `solid-js`. Never import removed 1.x subpaths (`solid-js/{web,store,h,html,universal}`) or removed exports (`onMount`, `Suspense`, `ErrorBoundary`, `Index`, `mergeProps`, `splitProps`).
- Props are reactive values, never accessors: call accessors at the JSX boundary (`<View user={user()} />`) and read `props.user` in children. Never destructure `props` or read reactive values at the top of a component body.
- Use `<Loading>` (not `Suspense`), `<Errored fallback={(err, retry) => ...}>` reading `err()` as an accessor (not `ErrorBoundary`), `<Repeat>` or keyed `<For>` (not `Index`), `onSettled` with a returned cleanup (not `onMount`), two-arg `createEffect(compute, apply)`, and default-less `createContext<T>()` for mandatory contexts.
- Never write signals inside owned scopes (component bodies, memos, effect computes). Use event handlers, `onSettled`, or `action()` paired with `createOptimistic()` for mutations; guard synchronous re-entry before batched writes flush.
- Keep server reads in route `loader`s or async `createMemo`s; reconcile writes with `refresh(memo)` or `router.invalidate()` so retrying a failed read never repeats a write.

## TanStack Solid Start & Server Functions

- Import `createServerFn`, `createMiddleware`, `createStart`, and `useServerFn` from `@tanstack/solid-start` (never `@tanstack/solid-router`). Register global request/function middleware and typed request context in `src/start.ts` (`export const startInstance = createStart(...)`).
- Compose reusable function middleware in `src/server-functions/middleware.ts` (`sessionMiddleware`, `requireAuthMiddleware`). Keep database and auth singletons in `src/services.server.ts`.
- Define application RPCs with `createServerFn` in `src/server-functions/`: attach middleware first, validate every input with Zod (`.validator(schema)`), then authorize inside `.handler(...)`.
- Throw `safeError("...")` (branded with `markSafeError`) for intentional user-facing errors so production sanitization does not flatten them to `"Internal Server Error"`.
- Load initial route data in `beforeLoad` / `loader` (so `defaultPreload: "intent"` works) and read it via `Route.useLoaderData()`. Use `useServerFn(fn)` for imperative/reactive client calls, `<ClientOnly>` for browser-only subtrees, and `createClientOnlyFn(...)` for browser-only singletons.
- Never edit `src/routeTree.gen.ts` manually; Start regenerates it on dev/build.

## Runtime, Proxy & Verification

- Preserve Kabiro proxy compatibility: scope client asset/auth URLs with `applicationBase()` / `scopedAsset()` and keep dynamic responses `cache-control: no-store, no-transform` + `x-accel-buffering: no`.
- Follow Substrate's image & snapshot model: `.kabiro/images/work/Dockerfile` pre-installs locked dependencies into `/opt/kabiro-starter-deps/node_modules` (linked on boot when `package-lock.json` matches) rather than downloading via `npm ci` on cold Actor boot; keep Vite's `cacheDir` in `/tmp` (never in `durableDir`), serve `GET /health` directly in `src/dev.ts` without pre-warming an unused root Vite server, and use read-only Substrate `image` volumes (`volumes[].image.reference`) for any extra shared toolchains.
- Better Auth owns `/api/auth/*`; PostgreSQL migrations live in `src/db/schema.ts` and `drizzle/`.
- Run `npm run check` (hygiene guardrails + build + tests + `tsc --noEmit`) before claiming completion. Add project-specific AST and architecture guardrails in `scripts/hygiene.ts`.
